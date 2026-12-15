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
| `--plugin-grid-session-timeout`     | `300`                   | Session timeout (seconds)                                     |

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
