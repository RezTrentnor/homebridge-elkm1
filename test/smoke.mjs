// Smoke test for connection handling: runs the compiled plugin (dist/) against a fake M1XEP on localhost and
// simulates connection failures, checking that the plugin recovers each time without a restart.
//
// Usage: npm run smoke (builds first). Takes about 90 seconds. No Homebridge instance or real panel is needed.
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { setTimeout, setInterval, clearInterval } from 'node:timers';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repo, 'package.json'));
const importFromRepo = (file) => import(pathToFileURL(path.join(repo, file)).href);
const hap = await importFromRepo('node_modules/@homebridge/hap-nodejs/dist/index.js');
const { PlatformAccessory } = await importFromRepo('node_modules/homebridge/dist/platformAccessory.js');
const { ElkM1Platform } = require('./dist/platform.js');

// ---------- Elk message framing ----------

function frame(typeAndBody) {
  const content = (typeAndBody.length + 2).toString(16).toUpperCase().padStart(2, '0') + typeAndBody;
  let sum = 0;
  for (const c of content) {
    sum += c.charCodeAt(0);
  }
  return content + ((((sum & 0xff) ^ 0xff) + 1) & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

const textDescription = (type, id, text) =>
  frame(`SD${String(type).padStart(2, '0')}${String(id).padStart(3, '0')}${text.padEnd(16, ' ')}00`);

// ---------- Fake M1XEP (plain TCP) ----------

const panel = {
  sockets: new Set(),
  connections: 0,
  ignoreZoneStatusRequests: 0, // when > 0, the next zone status requests go unanswered
  silent: false, // when true, the panel sends nothing at all
  server: null,
  port: 0,
};

function handleRequest(socket, line) {
  const type = line.substring(2, 4);
  const body = line.substring(4, line.length - 2);
  const send = (message) => socket.write(`${message}\r\n`);
  switch (type) {
  case 'zs':
    if (panel.ignoreZoneStatusRequests > 0) {
      panel.ignoreZoneStatusRequests--;
      return;
    }
    send(frame(`ZS${'0'.repeat(208)}00`));
    return;
  case 'sd': {
    const descriptionType = parseInt(body.substring(0, 2), 10);
    const id = parseInt(body.substring(2, 5), 10);
    if (descriptionType === 1) {
      send(textDescription(1, 1, 'House'));
    } else if (descriptionType === 4 && id <= 1) {
      send(textDescription(4, 1, 'Porch light'));
    } else {
      send(textDescription(descriptionType, 0, '')); // no more names of this type
    }
    return;
  }
  case 'as':
    send(frame(`AS${'0'.repeat(8)}${'1'.repeat(8)}${'0'.repeat(8)}00`));
    return;
  }
}

function startPanel(port = 0) {
  return new Promise((resolve) => {
    panel.server = net.createServer((socket) => {
      panel.connections++;
      panel.sockets.add(socket);
      socket.setEncoding('ascii');
      let buffer = '';
      socket.on('data', (data) => {
        buffer += data;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
          const line = buffer.substring(0, end).trim();
          buffer = buffer.substring(end + 1);
          if (line && !panel.silent) {
            handleRequest(socket, line);
          }
        }
      });
      // The real M1XEP sends an XK heartbeat every 30s; send one every second here.
      const heartbeat = setInterval(() => {
        if (!panel.silent) {
          socket.write(`${frame('XK2636115020605110000')}\r\n`);
        }
      }, 1000);
      socket.on('close', () => {
        clearInterval(heartbeat);
        panel.sockets.delete(socket);
      });
      socket.on('error', () => {});
    });
    panel.server.listen(port, '127.0.0.1', () => {
      panel.port = panel.server.address().port;
      resolve();
    });
  });
}

const stopPanel = () => new Promise((resolve) => {
  for (const socket of panel.sockets) {
    socket.destroy();
  }
  panel.server.close(() => resolve());
});

const firstSocket = () => [...panel.sockets][0];

// ---------- Fake Homebridge API ----------

const logs = [];
const startTime = Date.now();
const logAt = (level) => (...args) => {
  const text = args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ');
  logs.push({ level, text });
  if (level !== 'debug') {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1).padStart(5);
    console.log(`${elapsed}s ${level.padEnd(5)} ${text}`);
  }
};
const log = Object.assign(logAt('info'), {
  info: logAt('info'),
  warn: logAt('warn'),
  error: logAt('error'),
  debug: logAt('debug'),
  success: logAt('info'),
});
const apiListeners = {};
let registeredAccessories = 0;
const api = {
  hap,
  platformAccessory: PlatformAccessory,
  on: (event, callback) => {
    apiListeners[event] = callback;
  },
  registerPlatformAccessories: (_plugin, _platform, accessories) => {
    registeredAccessories += accessories.length;
  },
};

// ---------- Helpers ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (pattern) => logs.filter((entry) => pattern.test(entry.text)).length;

async function waitFor(pattern, occurrences, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (count(pattern) >= occurrences) {
      return true;
    }
    await sleep(50);
  }
  return false;
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ` (${detail})` : ''}`);
}

// ---------- Run ----------

await startPanel();
const platform = new ElkM1Platform(log, {
  platform: 'ElkM1',
  name: 'ElkM1',
  elkAddress: '127.0.0.1',
  elkPort: panel.port,
  secure: false,
  areas: [{ area: 1, keypadCode: '1234' }],
  includedOutputs: [1],
}, api);
const elk = platform.elk;
elk.options.idleTimeout = 3000; // shortened from 90s for the test

// An accessory restored from Homebridge's cache (output 1), holding a stale value.
const cached = new PlatformAccessory('Porch light', hap.uuid.generate('Output1'));
cached.addService(hap.Service.Switch).getCharacteristic(hap.Characteristic.On).updateValue(true);
platform.configureAccessory(cached);

const startup = /Startup complete/;
const lostConnection = /Lost connection to Elk M1/;
const noResponse = hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;

// Reads every accessory value the way HomeKit would. Returns 'ok', or the HAP status of the first failed read.
async function readAll() {
  for (const accessory of platform.accessories) {
    for (const service of accessory.services) {
      if (service.UUID === hap.Service.AccessoryInformation.UUID) {
        continue;
      }
      for (const characteristic of service.characteristics) {
        if (characteristic.UUID === hap.Characteristic.Name.UUID) {
          continue;
        }
        try {
          await characteristic.handleGetRequest();
        } catch (status) {
          return status;
        }
      }
    }
  }
  return 'ok';
}

check('No Response before first connection', (await readAll()) === noResponse);
apiListeners.didFinishLaunching();

check('initial startup', await waitFor(startup, 1, 5000));
const baseline = { as: elk.listenerCount('AS'), cc: elk.listenerCount('CC'), registered: registeredAccessories };
check('accessories readable after startup', (await readAll()) === 'ok');

// 1. Panel closes the connection cleanly.
firstSocket().end();
check('recovers after clean close', await waitFor(startup, 2, 10000));

// 2. Connection reset.
firstSocket().resetAndDestroy();
check('recovers after connection reset', await waitFor(startup, 3, 15000));

// 3. Panel goes silent (dead connection).
panel.silent = true;
check('detects silent connection', await waitFor(/No data received/, 1, 6000));
panel.silent = false;
check('recovers after silent connection', await waitFor(startup, 4, 20000));

// 4. A startup request goes unanswered (M1XEP reachable, panel not responding yet).
panel.ignoreZoneStatusRequests = 1;
firstSocket().end();
check('startup failure is reported', await waitFor(/Error retrieving data from M1 panel/, 1, 15000));
check('recovers after startup failure', await waitFor(startup, 5, 30000));

// 5. Panel unreachable for a while, then back.
const port = panel.port;
const lostBefore = count(lostConnection);
await stopPanel();
await waitFor(lostConnection, lostBefore + 1, 5000);
check('No Response during outage', (await readAll()) === noResponse);
await sleep(8000);
await startPanel(port);
check('recovers after panel outage', await waitFor(startup, 6, 40000));
check('accessories readable after recovery', (await readAll()) === 'ok');

// Invariants after all of the above.
await sleep(500);
check('no duplicate AS listeners', elk.listenerCount('AS') === baseline.as, `${elk.listenerCount('AS')} vs ${baseline.as}`);
check('no duplicate CC listeners', elk.listenerCount('CC') === baseline.cc, `${elk.listenerCount('CC')} vs ${baseline.cc}`);
check('accessories registered once', registeredAccessories === baseline.registered, `${registeredAccessories}`);
check('one open connection', panel.sockets.size === 1, `${panel.sockets.size}`);
check('no "already connecting" stalls', count(/already connecting or connected/) === 0);

const passed = results.filter((result) => result.ok).length;
console.log(`\n${passed}/${results.length} checks passed, ${panel.connections} connections made`);
elk.disconnect();
await stopPanel();
process.exit(passed === results.length ? 0 : 1);
