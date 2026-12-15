export type Capabilities = Record<string, unknown>;

export type Availability = 'UP' | 'DRAINING' | 'DOWN';

export type SessionClosedReason = 'QUIT_COMMAND' | 'TIMEOUT' | 'NODE_REMOVED';

export type Session = {
  capabilities: Capabilities;
  sessionId: string;
  start: string;
  stereotype: Capabilities;
  uri: string;
};

export type Slot = {
  id: { hostId: string; id: string };
  lastStarted: string;
  session: Session | null;
  stereotype: Capabilities;
};

export type NodeStatus = {
  nodeId: string;
  externalUri: string;
  maxSessions: number;
  slots: Slot[];
  availability: Availability;
  heartbeatPeriod: number;
  sessionTimeout: number;
  version: string;
  osInfo: {
    arch: string;
    name: string;
    version: string;
  };
};
