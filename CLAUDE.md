# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Homebridge dynamic platform plugin (`platform: "ElkM1"`) that exposes an Elk M1 alarm panel to HomeKit via an M1XEP Ethernet interface. All panel communication goes through the `elkmon2` library (plain TCP or TLS when `secure: true`). TypeScript sources in `src/` compile to `dist/` (`main: dist/index.js`).

## Commands

- `npm run build` — clean `dist/` and compile with `tsc`
- `npm run lint` — ESLint with `--fix` and `--max-warnings=0` (any warning fails; note it rewrites files)
- `npm run watch` — build, `npm link`, then nodemon rebuilds on `src/**/*.ts` changes and runs `homebridge -U ~/.homebridge-elk-dev -D` (path set in `nodemon.json`). That directory lives outside the repo and holds a full Homebridge `config.json` (bridge block + ElkM1 platform; see `sample-config.json`) with real panel credentials — never copy it into the repo. Don't install the published `homebridge-elkm1` globally alongside the linked copy.
- `prepublishOnly` runs lint + build.

There is no automated test suite; verification is done by running against a real M1 panel via `npm run watch`.

ESLint uses the flat config `eslint.config.js` (the legacy `.eslintrc` is unused). Style enforced: single quotes, 2-space indent with `case` not indented inside `switch`, semicolons, trailing commas on multiline, `curly: all`, `eqeqeq: smart`.

## Architecture

**`src/platform.ts` (`ElkM1Platform`)** is the hub; nearly all orchestration lives here:

1. Constructor normalizes config: legacy single `area`/`keypadCode` becomes `areaConfigs`; `zoneTypes` must be an array (the pre-2.0 object form is rejected with an error); `garageDoors` keyed by `stateZone`. It creates one shared `Elk` instance and wires its events.
2. On Homebridge `didFinishLaunching` → `connect()`. The `connecting`/`connected` flags guard against concurrent connects (recent releases fixed bugs here — be careful changing this). On `error`, flags reset and reconnect is retried with exponential backoff capped at `maxRetryDelay` (30s).
3. On `connected` → `discoverDevices()`: requests zone status report and text descriptions (areas, zones = type 0, outputs = 4, tasks = 5), then creates accessories for each configured area (`ElkPanel`), each zone listed in `zoneTypes` (via `addZone`), and each `includedTasks`/`includedOutputs` entry. If any temperature zone exists it polls `requestTemperature()` on an interval. Any failure disconnects and reconnects.
4. Event routing: the platform listens for `ZC` (zone change) and dispatches to `zoneAccessories[id].setStatusFromMessage()` and to garage doors matching `stateZone`/`obstructionZone`. Other accessories subscribe to the shared `Elk` themselves (`ElkPanel` → `AS` arming status, `ElkOutput` → `CC` output change, `ElkGarageDoor` → `ZC`).

**Accessory lifecycle** follows the standard Homebridge dynamic-platform pattern: cached accessories are collected in `configureAccessory()`; each `add*` method generates a UUID from a stable prefix + id (`ElkPanel${area}`, `Output${id}`, `Task${id}`, `Temperature${id}`, `garageDoor${id}`, `${INPUT_TYPE}${id}` for input zones), reuses the cached accessory if found, otherwise registers a new one. The `elk` instance and item metadata are passed via `accessory.context.device`. Changing a UUID prefix or a class's `INPUT_TYPE` orphans users' existing HomeKit accessories.

**`src/accessories/`**:
- `ElkInput` is the abstract base for binary zone sensors (`ElkContact`, `ElkMotion`, `ElkSmoke`, `ElkCO`, `ElkCO2`, `ElkLeak`). It handles accessory info, tamper logic (`tamperType` none/nc/no mapped from the zone's physical status `Short`/`Open`), and state from `ZoneChangeUpdate` (`logicalState !== 'Normal'` = triggered). Subclasses only supply the service, characteristic, model/default name, and `updateContactState`.
- `ElkPanel` (SecuritySystem, one per area, arms/disarms with that area's keypad code), `ElkOutput` (switch → output on/off), `ElkTask` (momentary switch that resets after 1s), `ElkGarageDoor` (state zone + optional obstruction zone, pulses open/close outputs), `ElkTemperature` (M1ZTS zone sensor) are standalone.
- `accessories/index.ts` re-exports these, but `ElkLeak` is imported directly in `platform.ts`.

**Adding a zone type** touches: `ElkZoneType` enum in `src/types/types.ts`, a new `ElkInput` subclass, the `switch` in `ElkM1Platform.addZone`, `config.schema.json` (drives the Homebridge UI form), and the README zone-type table.

`src/@types/homebridge-lib.d.ts` is a local type shim. Release notes go in `changelog.md`; `PLATFORM_NAME`/`PLUGIN_NAME` live in `src/settings.ts` and must match `package.json` and user configs.
