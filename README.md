# Appium Grid Plugin

Registers Appium 4 as a Selenium Grid 4.39+ node. Use 0.3.x with Appium 2 and 3.

```shell
appium plugin install --source npm @dlenroc/appium-grid-plugin
```

## Parameters

| `--plugin-grid-…`     | Default                 | Description                                                 |
| --------------------- | ----------------------- | ----------------------------------------------------------- |
| `hub`                 | `127.0.0.1`             | Hub URL, or host for `http://<host>:4444`                   |
| `stereotype`          |                         | Capabilities Selenium Grid matches requests against         |
| `slots`               |                         | Instead of `stereotype`: `[{ stereotype, capabilities }]`   |
| `registration-secret` |                         | Hub's `--registration-secret`                               |
| `external-url`        | Appium host's IP        | URL Selenium Grid reaches Appium at                         |
| `event-bus`           | `tcp://<hub host>:4443` | Hub's `--subscribe-events`                                  |
| `url`                 | `hub`, if set           | Selenium Grid URL for BiDi `webSocketUrl`                   |
| `session-timeout`     | `300`                   | Seconds (up to 86400) Grid waits for the node; health limit |
| `health`              |                         | [Health](#health) module file                               |
| `health-options`      |                         | Health module options                                       |

On the command line, objects are JSON or a JSON file path, and `slots` is a JSON file path.

## Usage

```shell
appium \
  --use-plugins grid \
  --plugin-grid-stereotype '{ "platformName": "roku", "appium:automationName": "roku" }' \
  --default-capabilities '{ "appium:automationName": "roku", "appium:ip": "<ip>", "appium:password": "<password>" }'
```

A session gets the request's capabilities, then the slot's `capabilities`, then the
stereotype's `platformName`, then `--default-capabilities`. Object capabilities, such as
`goog:chromeOptions`, merge with the slot's, and their `args` and `extensions` join.

Selenium Grid matches an unknown `platformName`, such as `roku`, to any platform: add
a capability such as `appium:automationName` to the stereotype, and ask for it in tests, to
tell such devices apart. Neither Selenium Grid nor the node looks inside
`appium:options`, so tests can't pick a slot with them, and Appium uses them over the slot's.

Slots are tried in order; a node runs one session at a time. A slot without a
capability, other than `browserName`, matches any value of it. Selenium Grid itself sends a
request with `appium:platformVersion` only to a slot with the same value, so add it to the
stereotype if tests ask for it:

```yaml
server:
  use-plugins: [grid]
  default-capabilities:
    appium:automationName: UiAutomator2
    appium:udid: <udid>
  plugin:
    grid:
      slots:
        - stereotype: { platformName: android }
        - stereotype: { platformName: android, browserName: chrome }
          capabilities:
            goog:chromeOptions: { args: [--disable-fre] }
```

Appium, not `session-timeout`, ends idle sessions: after `appium:newCommandTimeout` (60 s).

Stopping Appium (SIGINT, SIGTERM) ends the running test. To let it finish, drain the node
through Selenium Grid: the node stops Appium once the test ends.

## Health

A health module keeps a broken device out of Selenium Grid:

```ts
import type { HealthSetup } from "@dlenroc/appium-grid-plugin/health";

export default ((node) => {
  node.check(({ withSession }) => withSession({}, () => {}));
}) satisfies HealthSetup;
```

| API                                | Use                                         |
| ---------------------------------- | ------------------------------------------- |
| `node.check(fn, { every })`        | Device check; throws if broken; `every` ms  |
| `node.fail(name, reason, repair?)` | Takes the node out; no check runs meanwhile |
| `node.pass(name)`                  | Closes the problem, then the check runs     |
| `node.beforeTest(hook)`            | Runs before each Selenium Grid test         |
| `node.afterTest(hook)`             | Runs after it, with its `outcome`           |
| `withSession(caps, fn)`            | Runs `fn` on a session Grid doesn't see     |

Call `node.pass` from the repair or your own code, not from the check. A failed check
runs again after 30 s. The module gets `health-options` as its second argument. Appium's
`/status` shows the node's state under `health`.
