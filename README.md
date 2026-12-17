# Appium Grid Plugin · [![NPM Version](https://img.shields.io/npm/v/@dlenroc/appium-grid-plugin?cacheSeconds=86400)](https://www.npmjs.com/package/@dlenroc/appium-grid-plugin) ![Node.js Version](https://img.shields.io/node/v/@dlenroc/appium-grid-plugin)

Registers Appium as a node in Selenium Grid 4.

Requires Appium 4 and Selenium Grid 4.39 or later. Use 0.3.x with Appium 2 and 3.

## Installation

```shell
appium plugin install --source npm @dlenroc/appium-grid-plugin
```

## Parameters

| Parameter                           | Default                 | Description                                                   |
| ----------------------------------- | ----------------------- | ------------------------------------------------------------- |
| `--plugin-grid-hub`                 | `127.0.0.1`             | Hub URL, or host for `http://<host>:4444`                     |
| `--plugin-grid-stereotype`          |                         | Capabilities Selenium Grid matches requests against           |
| `--plugin-grid-slots`               |                         | Instead of a stereotype: list of `{stereotype, capabilities}` |
| `--plugin-grid-registration-secret` |                         | Hub registration secret                                       |
| `--plugin-grid-external-url`        | Appium's address        | URL Selenium Grid uses to reach Appium                        |
| `--plugin-grid-event-bus`           | `tcp://<hub host>:4443` | Hub's `--subscribe-events` address                            |
| `--plugin-grid-url`                 | hub URL, if set         | Selenium Grid URL for BiDi `webSocketUrl`                     |
| `--plugin-grid-session-timeout`     | `300`                   | Session timeout; also limits the health check and hooks (s)   |
| `--plugin-grid-health`              |                         | Health module, see [Health](#health)                          |
| `--plugin-grid-health-options`      |                         | Options for the health module, as JSON or a JSON file path    |

## Usage

Start the Selenium Grid hub

```shell
java -jar selenium-server-<version>.jar hub
```

Start one Appium server per device

```shell
appium \
  --use-plugins grid \
  --plugin-grid-hub 127.0.0.1 \
  --plugin-grid-stereotype '{ "platformName": "roku", "appium:automationName": "roku" }' \
  --default-capabilities '{
    "appium:automationName": "roku",
    "appium:ip": "<device-ip>",
    "appium:password": "<devmode-password>"
  }'
```

The node must reach the hub on ports 4444 and 4443, and the hub must reach
Appium. If the hub has not contacted Appium within 30 seconds, the plugin logs
a warning.

Appium ends a session after `appium:newCommandTimeout` seconds without a
command (60 by default). With `0`, a session whose client disappears keeps the
device until somebody deletes it.

Selenium Grid uses the stereotype only to pick a node. A session gets the
requested capabilities, then the slot's `capabilities`, then
`--default-capabilities`. If the request has no `platformName`, the
stereotype's is used.

Selenium Grid treats a platform name it doesn't know, such as `roku`, as any
platform. To tell such devices apart, add a capability like
`appium:automationName` to the stereotype and to the request.

To request one device in several ways, use slots. They are tried in order,
and a node runs one session at a time:

```yaml
server:
  use-plugins: [grid]
  default-capabilities:
    appium:automationName: UiAutomator2
    appium:udid: <device-udid>
  plugin:
    grid:
      hub: 127.0.0.1
      slots:
        - stereotype: { platformName: android }
        - stereotype: { platformName: android, browserName: chrome }
          capabilities:
            appium:chromedriverExecutable: /path/to/chromedriver
            goog:chromeOptions: { args: [--disable-fre] }
```

A slot that leaves out a capability, other than `browserName`, matches any
value of it, so give every slot a value for the capability that tells them
apart.

Put browser options such as `goog:chromeOptions` in a slot's `capabilities`:
they are merged with the request's, while `--default-capabilities` are
replaced by them.

On the command line, `--plugin-grid-slots` takes the path of a JSON file with
that list.

## Health

A health module keeps a broken device out of Selenium Grid. Load it with
`--plugin-grid-health ./health.ts`:

```ts
import type { Node } from '@dlenroc/appium-grid-plugin/health';

export default function (node: Node) {
  node.check(({ withSession }) => withSession({}, () => {}));
}
```

The check throws when the device can't take a test. It runs before the node
joins Selenium Grid, after a test fails to start, and every 30 s while it
fails. When a test fails to start and the check passes, the client gets the
error. When the check fails, the node goes DOWN and Selenium Grid sends the test
to another node. So don't repair the device inside the check.

| API                         | Description                                                                 |
| --------------------------- | --------------------------------------------------------------------------- |
| `node.check(fn, { every })` | Sets the device check; `every` (ms) also runs it when free                  |
| `node.fail(name, reason)`   | Takes the node out; resolves once no test runs, with `withSession`          |
| `node.pass(name)`           | Closes the problem; the node rejoins once the check passes                  |
| `node.beforeTest(hook)`     | Runs before each test; a throw fails the start                              |
| `node.afterTest(hook)`      | Runs after each test, with its `outcome`                                    |
| `withSession(caps, fn)`     | Starts a session as a test with `caps` would, runs `fn`, then deletes it    |

The function's second argument is `--plugin-grid-health-options`. The check
and the hooks never run during a test and stop after
`--plugin-grid-session-timeout`. Appium's `/status` shows the node's state
under `health`.

`afterTest` runs once for each test whose start began, also when the start
failed (`outcome: 'not-created'`). No hook runs for a request that the node
refuses before the start: the node is busy or out, no slot matches, or Appium
refuses the capabilities. When Appium stops during a test, `afterTest` doesn't
run and `node.signal` aborts. Sessions created on Appium directly run no hook
and no check.
