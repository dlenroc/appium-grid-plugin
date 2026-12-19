import { Buffer } from 'node:buffer';
import net from 'node:net';

type Logger = {
  info(message: string): void;
  warn(message: string): void;
};

const FLAG_MORE = 0x01;
const FLAG_LONG = 0x02;
const FLAG_COMMAND = 0x04;
const GREETING_SIZE = 64;
const RECONNECT_DELAY_MS = 1_000;
/** As ZeroMQ's ZMQ_HANDSHAKE_IVL: a peer that doesn't answer the greeting by then is left. */
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Messages waiting to be sent before new ones are dropped: ZeroMQ's default ZMQ_SNDHWM. */
const HIGH_WATER_MARK = 1_000;

/** Minimal ZeroMQ PUB socket (ZMTP 3.1, NULL mechanism) for Selenium Grid's event bus. */
export class EventPublisher {
  readonly #host: string;
  readonly #port: number;
  #socket: net.Socket | undefined;
  #ready = false;
  #closed = false;
  #failing = false;
  #subscribed = false;
  /** Messages the current connection has not sent yet. */
  #queue = { size: 0 };
  /**
   * Messages published while reconnecting, sent once the connection is back: as ZeroMQ's PUB
   * socket, whose pipe to a connected peer outlives a reconnect and keeps queued messages.
   */
  #pending: string[][] = [];
  #everReady = false;
  #dropping = false;
  #readyTimer: NodeJS.Timeout | undefined;
  #retryTimer: NodeJS.Timeout | undefined;
  #silenceTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly address: string,
    private readonly log: Logger,
    private readonly onReady: () => void
  ) {
    const url = new URL(address);
    if (url.protocol !== 'tcp:' || !url.port) {
      throw new Error(`Unsupported event bus address: ${address}`);
    }

    this.#host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    this.#port = Number(url.port);
  }

  get ready(): boolean {
    return this.#ready;
  }

  connect(): void {
    const socket = net.connect({
      host: this.#host,
      port: this.#port,
      noDelay: true,
      keepAlive: true,
      keepAliveInitialDelay: 10_000,
    });
    this.#socket = socket;
    this.#queue = { size: 0 };

    let buffer = Buffer.alloc(0);
    let greeted = false;

    // E.g. the hub's HTTP port, which waits for an HTTP request.
    socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => {
      this.#warnOnce(`${this.address} did not answer as the hub's --subscribe-events. Retrying`);
      socket.destroy();
    });
    socket.write(greeting());
    socket.on('data', (chunk) => {
      if (this.#closed) {
        return;
      }

      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;

      if (!greeted) {
        if (buffer.length < GREETING_SIZE) {
          return;
        }

        if (buffer[0] !== 0xff || buffer[9] !== 0x7f || buffer[10]! < 3) {
          this.#warnOnce(`${this.address} is not a ZMTP 3 endpoint`);
          socket.destroy();
          return;
        }

        greeted = true;
        buffer = buffer.subarray(GREETING_SIZE);
        socket.write(command('READY', property('Socket-Type', 'PUB')));
      }

      while (buffer.length >= 2) {
        const flags = buffer[0]!;
        const headerSize = flags & FLAG_LONG ? 9 : 2;
        if (buffer.length < headerSize) {
          return;
        }

        const size = flags & FLAG_LONG ? Number(buffer.readBigUInt64BE(1)) : buffer[1]!;
        if (buffer.length < headerSize + size) {
          return;
        }

        const body = buffer.subarray(headerSize, headerSize + size);
        buffer = buffer.subarray(headerSize + size);

        if (flags & FLAG_COMMAND) {
          this.#onCommand(socket, body);
        } else if (body[0] === 1) {
          // ZMTP 3.0 subscription
          this.#onSubscribed();
        }
      }
    });
    socket.on('error', (error) => {
      // Once ready, 'close' reports the loss.
      if (!this.#ready) {
        this.#warnOnce(`Cannot reach the event bus at ${this.address}: ${error.message}. Retrying`);
      }
    });
    socket.on('close', () => {
      clearTimeout(this.#readyTimer);
      clearTimeout(this.#silenceTimer);
      this.#subscribed = false;
      const wasReady = this.#ready;
      this.#ready = false;
      this.#socket = undefined;

      if (!this.#closed) {
        if (wasReady) {
          this.log.warn(`Lost connection to ${this.address}, reconnecting`);
        } else {
          // E.g. the hub's --publish-events: ZeroMQ closes a PUB-XPUB pair after the handshake.
          this.#warnOnce(
            `${this.address} closed the connection before the node joined; check that it is ` +
              `the hub's --subscribe-events. Retrying`
          );
        }

        this.#retryTimer = setTimeout(() => this.connect(), RECONNECT_DELAY_MS);
      }
    });
  }

  publish(frames: string[]): boolean {
    const socket = this.#socket;
    if (!this.#ready || !socket) {
      // Before the first subscriber ZeroMQ drops messages; after it, it keeps them.
      if (!this.#everReady || this.#closed || this.#pending.length >= HIGH_WATER_MARK) {
        return false;
      }

      this.#pending.push(frames);
      return true;
    }

    // As a ZeroMQ PUB socket does when the subscriber doesn't read, e.g. a stopped hub.
    const queue = this.#queue;
    if (queue.size >= HIGH_WATER_MARK) {
      if (!this.#dropping) {
        this.#dropping = true;
        this.log.warn(`${this.address} is not reading events, dropping them until it does`);
      }
      return false;
    }

    if (queue.size === 0) {
      this.#dropping = false;
    }

    queue.size++;
    socket.cork();
    frames.forEach((frame, index) => {
      const last = index === frames.length - 1;
      socket.write(
        encodeFrame(Buffer.from(frame, 'utf8'), last ? 0 : FLAG_MORE),
        last ? () => queue.size-- : undefined
      );
    });
    socket.uncork();
    return true;
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#readyTimer);

    const socket = this.#socket;
    if (!socket) {
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        socket.destroy();
        resolve();
      }, 2_000);

      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.end();
    });
  }

  /** Warns once until the node joins, not on every retry. */
  #warnOnce(message: string): void {
    if (!this.#failing) {
      this.#failing = true;
      this.log.warn(message);
    }
  }

  #markReady(): void {
    clearTimeout(this.#readyTimer);
    if (!this.#ready) {
      this.#failing = false;
      this.#ready = true;
      this.#everReady = true;
      const pending = this.#pending;
      this.#pending = [];
      pending.forEach((frames) => this.publish(frames));
      this.onReady();
    }
  }

  #onSubscribed(): void {
    if (this.#subscribed) {
      return;
    }

    this.#subscribed = true;
    if (this.#ready) {
      this.onReady();
    } else {
      this.#markReady();
    }
  }

  #onCommand(socket: net.Socket, body: Buffer): void {
    const nameSize = body[0] ?? 0;
    const name = body.subarray(1, 1 + nameSize).toString('ascii');
    const data = body.subarray(1 + nameSize);

    switch (name) {
      case 'READY':
        socket.setTimeout(0);
        // Messages sent before the first subscription are dropped.
        this.#readyTimer = setTimeout(() => this.#markReady(), 2_000);
        break;
      case 'SUBSCRIBE':
        this.#onSubscribed();
        break;
      case 'PING': {
        // TTL in tenths of a second, then a context that PONG echoes back. As ZeroMQ does,
        // drop a hub that stays silent past the TTL, e.g. behind a network split.
        const ttl = data.readUInt16BE(0) * 100;
        clearTimeout(this.#silenceTimer);
        this.#silenceTimer = ttl ? setTimeout(() => socket.destroy(), ttl) : undefined;
        socket.write(command('PONG', data.subarray(2)));
        break;
      }
      case 'ERROR':
        this.#warnOnce(`Event bus rejected the connection: ${data.subarray(1).toString()}`);
        socket.destroy();
        break;
    }
  }
}

function greeting(): Buffer {
  const buffer = Buffer.alloc(GREETING_SIZE);
  buffer[0] = 0xff;
  buffer[9] = 0x7f;
  buffer[10] = 3; // major
  buffer[11] = 1; // minor
  buffer.write('NULL', 12, 'ascii');
  return buffer;
}

function property(name: string, value: string): Buffer {
  const nameBuffer = Buffer.from(name, 'ascii');
  const valueBuffer = Buffer.from(value, 'utf8');
  const valueSize = Buffer.alloc(4);
  valueSize.writeUInt32BE(valueBuffer.length);
  return Buffer.concat([Buffer.from([nameBuffer.length]), nameBuffer, valueSize, valueBuffer]);
}

function command(name: string, data: Buffer): Buffer {
  const nameBuffer = Buffer.from(name, 'ascii');
  return encodeFrame(
    Buffer.concat([Buffer.from([nameBuffer.length]), nameBuffer, data]),
    FLAG_COMMAND
  );
}

function encodeFrame(body: Buffer, flags: number): Buffer {
  if (body.length > 255) {
    const header = Buffer.alloc(9);
    header[0] = flags | FLAG_LONG;
    header.writeBigUInt64BE(BigInt(body.length), 1);
    return Buffer.concat([header, body]);
  }

  return Buffer.concat([Buffer.from([flags, body.length]), body]);
}
