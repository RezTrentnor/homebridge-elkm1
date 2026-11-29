# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Homebridge dynamic platform plugin (`platform: "ElkM1"`) that exposes an Elk M1 alarm panel to HomeKit via an M1XEP Ethernet interface. All panel communication goes through the `elkmon2` library (plain TCP or TLS when `secure: true`). TypeScript sources in `src/` compile to `dist/` (`main: dist/index.js`).

## Commands

- `npm run build` — clean `dist/` and compile with `tsc`
- `npm run lint` — ESLint with `--fix` and `--max-warnings=0` (any warning fails; note it rewrites files)
- `npm run watch` — build, `npm link`, then nodemon rebuilds on `src/**/*.ts` changes and runs `hb-service run -U ~/.homebridge-elk-dev --stdout` (set in `nodemon.json`), which starts Homebridge plus the Homebridge UI at http://localhost:8581 (homebridge-config-ui-x 5.x only serves the UI under hb-service). Debug logging comes from `.uix-hb-service-homebridge-startup.json` (`debugMode`) in that directory, not a `-D` flag; the UI's own log viewer is empty because logs go to stdout. That directory lives outside the repo and holds a full Homebridge `config.json` (bridge block + ElkM1 platform; see `sample-config.json`) with real panel credentials — never copy it into the repo. Don't install the published `homebridge-elkm1` globally alongside the linked copy.
- `prepublishOnly` runs lint + build.

`npm run smoke` builds and runs `test/smoke.mjs` (~90s): it loads the compiled platform with a minimal fake Homebridge API against a fake M1XEP on localhost, simulates connection failures (clean close, reset, silent connection, unanswered startup request, outage), and checks recovery, No Response handling, and that listeners, accessories, and connections aren't duplicated. Run it after changing connection or accessory lifecycle code. There are no unit tests; other behavior is verified against a real M1 panel via `npm run watch`.

ESLint uses the flat config `eslint.config.js` (the legacy `.eslintrc` is unused). Style enforced: single quotes, 2-space indent with `case` not indented inside `switch`, semicolons, trailing commas on multiline, `curly: all`, `eqeqeq: smart`.

## Architecture

**`src/platform.ts` (`ElkM1Platform`)** is the hub; nearly all orchestration lives here:

1. Constructor normalizes config: legacy single `area`/`keypadCode` becomes `areaConfigs`; `zoneTypes` must be an array (the pre-2.0 object form is rejected with an error); `garageDoors` keyed by `stateZone`. It creates one shared `Elk` instance and wires its events.
2. On Homebridge `didFinishLaunching` → `connect()`. Every failure path — elkmon2 `error` or `end` events, a discovery failure, `connect()` throwing — must go through `handleDisconnect()`, which closes the connection, clears `connecting`/`connected`, and schedules exactly one retry (`retryTimer`) with exponential backoff capped at 30s. Don't call `connect()` directly from error paths. Backoff resets only after discovery completes. The plugin relies on elkmon2 2.x `connectTimeout` (30s) and `idleTimeout` (90s; the M1XEP sends `XK` every 30s) so stalled logins and silently dead connections surface as `error`.
3. On `connected` → `discoverDevices()`, which runs again on every reconnect: requests zone status report and text descriptions (areas, zones = type 0, outputs = 4, tasks = 5), then calls `addPanel`/`addZone`/`addTask`/`addOutput` and refreshes zone and garage door state. If any temperature zone exists it polls `requestTemperature()` on a single interval. Promise-returning elkmon2 requests that aren't awaited need a `.catch` (they reject immediately when disconnected).
4. Event routing: the platform listens for `ZC` (zone change) and dispatches to `zoneAccessories[id].setStatusFromMessage()` and to garage doors matching `stateZone`/`obstructionZone`. Other accessories subscribe to the shared `Elk` themselves (`ElkPanel` → `AS` arming status, `ElkOutput` → `CC` output change, `ElkGarageDoor` → `ZC`).

**Accessory lifecycle** follows the standard Homebridge dynamic-platform pattern: cached accessories are collected in `configureAccessory()`; each `add*` method generates a UUID from a stable prefix + id (`ElkPanel${area}`, `Output${id}`, `Task${id}`, `Temperature${id}`, `garageDoor${id}`, `${INPUT_TYPE}${id}` for input zones) and calls `getOrCreateHandler()`, which restores or registers the accessory and constructs its handler only once per UUID (handlers subscribe to elkmon2 events, so constructing them again on reconnect duplicates every update). The `elk` instance and item metadata are passed via `accessory.context.device`. Changing a UUID prefix or a class's `INPUT_TYPE` orphans users' existing HomeKit accessories.

**Availability:** the platform's `available` flag is true only from a completed discovery until `handleDisconnect()`. Every `onGet`/`onSet` handler must call `this.platform.assertAvailable()` first, which throws HAP `SERVICE_COMMUNICATION_FAILURE` so the Home app shows "No Response" instead of stale state. `configureAccessory()` marks restored accessories' characteristics with that status until their handlers exist. Recovery relies on discovery pushing fresh values with `updateCharacteristic`.

**elkmon2** is the user's fork (`~/Documents/Projects/Sources/elkmon2`, `github:RezTrentnor/elkmon2`), which has its own mocha test suite. The plugin depends on a tagged release of the fork (`github:RezTrentnor/elkmon2#vX.Y.Z`) and lists it in `bundleDependencies`, so `npm pack` output installs without git or GitHub access. To work on library changes, `npm link ../elkmon2` (rebuild there with `npm run build`); then tag a new elkmon2 release and update the dependency, since a plain `npm install` replaces the link.

**`src/accessories/`**:
- `ElkInput` is the abstract base for binary zone sensors (`ElkContact`, `ElkMotion`, `ElkSmoke`, `ElkCO`, `ElkCO2`, `ElkLeak`). It handles accessory info, tamper logic (`tamperType` none/nc/no mapped from the zone's physical status `Short`/`Open`), and state from `ZoneChangeUpdate` (`logicalState !== 'Normal'` = triggered). Subclasses only supply the service, characteristic, model/default name, and `updateContactState`.
- `ElkPanel` (SecuritySystem, one per area, arms/disarms with that area's keypad code), `ElkOutput` (switch → output on/off), `ElkTask` (momentary switch that resets after 1s), `ElkGarageDoor` (state zone + optional obstruction zone, pulses open/close outputs), `ElkTemperature` (M1ZTS zone sensor) are standalone.
- `accessories/index.ts` re-exports these, but `ElkLeak` is imported directly in `platform.ts`.

**Adding a zone type** touches: `ElkZoneType` enum in `src/types/types.ts`, a new `ElkInput` subclass, the `switch` in `ElkM1Platform.addZone`, `config.schema.json` (drives the Homebridge UI form), and the README zone-type table.

`src/@types/homebridge-lib.d.ts` is a local type shim. Release notes go in `changelog.md`; `PLATFORM_NAME`/`PLUGIN_NAME` live in `src/settings.ts` and must match `package.json` and user configs.
