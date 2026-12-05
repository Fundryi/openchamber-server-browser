import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { addAllowedOrigin, loadConfig, networkGrants, originGrants, parseConfig } from '../src/config.js';
import { createConfigWatcher, createLivePolicy } from '../src/config-watch.js';
import { agentInstructions } from '../src/agent-instructions.js';

test('reads config.json from the data folder before the extension folder, and names the data folder for a new file', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const extension = path.join(root, 'extension');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(extension, 'service'), { recursive: true });
  fs.mkdirSync(dataDir);
  const entryUrl = pathToFileURL(path.join(extension, 'service', 'main.js')).href;
  const extensionPath = path.join(extension, 'config.json');
  const dataPath = path.join(dataDir, 'config.json');

  assert.equal(loadConfig({ entryUrl }).configPath, extensionPath);
  assert.equal(loadConfig({ entryUrl, dataDir }).configPath, dataPath);

  fs.writeFileSync(extensionPath, JSON.stringify({ maxTabs: 3 }));
  assert.equal(loadConfig({ entryUrl, dataDir }).maxTabs, 3);
  assert.equal(loadConfig({ entryUrl, dataDir }).configPath, extensionPath);

  fs.writeFileSync(dataPath, JSON.stringify({ maxTabs: 4 }));
  assert.equal(loadConfig({ entryUrl, dataDir }).maxTabs, 4);
  assert.equal(loadConfig({ entryUrl, dataDir }).configPath, dataPath);
  assert.equal(loadConfig({ entryUrl }).maxTabs, 3);

  fs.writeFileSync(dataPath, JSON.stringify({ maxTabs: 4, allowedOrigins: ['https://a.test'], downloadsMaxAgeDays: 3 }));
  addAllowedOrigin(dataPath, 'https://127.0.0.1:8443');
  addAllowedOrigin(dataPath, 'https://127.0.0.1:8443');
  assert.deepEqual(JSON.parse(fs.readFileSync(dataPath, 'utf8')), { maxTabs: 4, allowedOrigins: ['https://a.test', 'https://127.0.0.1:8443'], downloadsMaxAgeDays: 3 });
  assert.match(fs.readFileSync(dataPath, 'utf8'), /^\{\n {2}"maxTabs": 4,/);
  fs.writeFileSync(dataPath, '{"maxTabs": ');
  assert.throws(() => addAllowedOrigin(dataPath, 'https://192.0.2.1'), /not valid.*nothing was changed/);
  assert.equal(fs.readFileSync(dataPath, 'utf8'), '{"maxTabs": ');
  const fresh = path.join(root, 'fresh', 'config.json');
  addAllowedOrigin(fresh, 'https://192.0.2.1');
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh, 'utf8')), { allowedOrigins: ['https://192.0.2.1'] });
});

test('defaults to no private origin grants', () => {
  const config = parseConfig({});

  assert.deepEqual(config, { chromePath: null, allowedOrigins: [], allowedNetworks: [], discoverDevServers: false, profile: 'persistent', profileDir: null, maxTabs: null, idleFreezeMinutes: 60, idleCloseHours: 24, maxUploadBytes: 50 * 1024 * 1024, downloadsMaxAgeDays: 7, downloadsMaxBytes: 2 * 1024 ** 3, permissions: {} });
  assert.deepEqual(originGrants(config.allowedOrigins), []);
  assert.equal(parseConfig({ maxUploadBytes: 1_000 }).maxUploadBytes, 1_000);
  assert.throws(() => parseConfig({ maxUploadBytes: 0 }), /maxUploadBytes/);
  assert.equal(parseConfig({ downloadsMaxAgeDays: 0.5 }).downloadsMaxAgeDays, 0.5);
  assert.throws(() => parseConfig({ downloadsMaxAgeDays: 0 }), /downloadsMaxAgeDays/);
  assert.throws(() => parseConfig({ downloadsMaxBytes: 1.5 }), /downloadsMaxBytes/);
});

test('takes a temporary or persistent profile and a bounded tab limit', () => {
  assert.equal(parseConfig({ profile: 'temporary' }).profile, 'temporary');
  assert.equal(parseConfig({ maxTabs: 5 }).maxTabs, 5);
  assert.throws(() => parseConfig({ profile: 'shared' }), /config\.profile must be/);
  assert.equal(parseConfig({ profileDir: '~/browser-profile' }).profileDir, path.join(os.homedir(), 'browser-profile'));
  assert.equal(parseConfig({ profileDir: path.join(os.tmpdir(), 'p', '..', 'profile') }).profileDir, path.join(os.tmpdir(), 'profile'));
  assert.throws(() => parseConfig({ profileDir: 'relative/profile' }), /config\.profileDir must be an absolute path/);
  assert.throws(() => parseConfig({ profileDir: '' }), /config\.profileDir must be a non-empty path/);
  for (const maxTabs of [0, 1.5, '5', 501]) assert.throws(() => parseConfig({ maxTabs }), /config\.maxTabs must be/);
  assert.deepEqual(parseConfig({ idleFreezeMinutes: 0, idleCloseHours: 0.5 }), { ...parseConfig({}), idleFreezeMinutes: 0, idleCloseHours: 0.5 });
  for (const idleFreezeMinutes of [-1, '60', 10_081, Infinity]) assert.throws(() => parseConfig({ idleFreezeMinutes }), /config\.idleFreezeMinutes must be/);
  for (const idleCloseHours of [-1, null, 8_761]) assert.throws(() => parseConfig({ idleCloseHours }), /config\.idleCloseHours must be/);
});

test('normalizes explicit origins into exact host and port grants', () => {
  const config = parseConfig({
    chromePath: '/opt/chrome',
    allowedOrigins: ['http://localhost:3000', 'https://device.example'],
  });

  assert.equal(config.chromePath, '/opt/chrome');
  assert.deepEqual(originGrants(config.allowedOrigins), [
    { host: 'localhost', port: 3000, protocol: 'http:' },
    { host: 'device.example', port: 443, protocol: 'https:' },
  ]);
});

test('rejects allowlist entries that are not exact http origins', () => {
  assert.throws(
    () => parseConfig({ allowedOrigins: ['http://localhost:3000/private'] }),
    /must be an http\(s\) origin/,
  );
  assert.throws(
    () => parseConfig({ allowedOrigins: ['file:///tmp/page.html'] }),
    /must be an http\(s\) origin/,
  );
});

test('parses private network blocks with explicit ports and ranges', () => {
  const config = parseConfig({ allowedNetworks: [{ cidr: '192.168.1.0/24', ports: [3000, '5173-5199', '8080'] }] });
  const [grant] = networkGrants(config.allowedNetworks);

  assert.deepEqual(config.allowedNetworks[0].ports, [[3000, 3000], [5173, 5199], [8080, 8080]]);
  assert.equal(grant.block.check('192.168.1.20', 'ipv4'), true);
  assert.equal(grant.block.check('192.168.2.20', 'ipv4'), false);
});

test('rejects network blocks that are public, too broad, or missing explicit ports', () => {
  for (const network of [
    { cidr: '8.8.8.0/24', ports: [3000] },
    { cidr: '10.0.0.0/7', ports: [3000] },
    { cidr: '192.168.1.0/24' },
    { cidr: '192.168.1.0/24', ports: ['*'] },
    { cidr: '192.168.1.0/24', ports: ['3000-2000'] },
  ]) {
    assert.throws(() => parseConfig({ allowedNetworks: [network] }), /config\.allowedNetworks\[0\]/);
  }
});


test('turns development-server discovery on only with an explicit boolean', () => {
  assert.equal(parseConfig({ discoverDevServers: true }).discoverDevServers, true);
  assert.throws(() => parseConfig({ discoverDevServers: 'yes' }), /discoverDevServers must be true or false/);
});
test('takes default site permissions per normalized origin and rejects unknown names or origins', () => {
  assert.deepEqual(parseConfig({ permissions: { 'https://Intranet.test:443/': ['clipboard', 'notifications'] } }).permissions, { 'https://intranet.test': ['clipboard', 'notifications'] });
  assert.throws(() => parseConfig({ permissions: { 'https://intranet.test': ['midi'] } }), /must list permissions/);
  assert.throws(() => parseConfig({ permissions: { 'file:///srv': ['clipboard'] } }), /http\(s\) origin/);
  assert.throws(() => parseConfig({ permissions: ['https://intranet.test'] }), /must be an object/);
});

test('applies config.json changes live, keeps the last good config when the file breaks, and lets a new data-folder file take over', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-config-'));
  const extension = path.join(root, 'extension');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(extension, 'service'), { recursive: true });
  fs.mkdirSync(dataDir);
  const entryUrl = pathToFileURL(path.join(extension, 'service', 'main.js')).href;
  const extensionPath = path.join(extension, 'config.json');
  const dataPath = path.join(dataDir, 'config.json');
  const replace = (filePath, text) => {
    fs.writeFileSync(`${filePath}.tmp`, text);
    fs.renameSync(`${filePath}.tmp`, filePath);
  };
  fs.writeFileSync(extensionPath, JSON.stringify({ allowedOrigins: ['http://one.test'] }));
  const lines = [];
  const watcher = createConfigWatcher({ entryUrl, dataDir, pollMs: 50, debounceMs: 20, log: (line) => lines.push(line) });
  t.after(() => {
    watcher.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const live = createLivePolicy({ createScanner: () => ({ grants: async () => [] }) });
  live.apply(watcher.config);
  watcher.subscribe((next) => live.apply(next));
  const next = (subscribe) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no config event within 3 s')), 3_000);
    const stop = subscribe((value) => {
      clearTimeout(timer);
      stop();
      resolve(value);
    });
  });

  assert.deepEqual(live.policy.grants, [{ host: 'one.test', port: 80, protocol: 'http:' }]);
  assert.equal(watcher.state().path, extensionPath);

  let change = next((listener) => watcher.subscribe(listener));
  replace(extensionPath, JSON.stringify({ allowedOrigins: ['https://two.test:8443'], discoverDevServers: true }));
  assert.deepEqual((await change).allowedOrigins, ['https://two.test:8443']);
  assert.deepEqual(live.policy.grants, [{ host: 'two.test', port: 8443, protocol: 'https:' }]);
  assert.equal(typeof live.policy.devServerGrants, 'function');

  const failure = next((listener) => watcher.onError(listener));
  fs.writeFileSync(extensionPath, '{ "allowedOrigins": [');
  assert.match((await failure).message, /^Invalid JSON in /);
  assert.deepEqual(watcher.config.allowedOrigins, ['https://two.test:8443']);
  assert.equal(watcher.state().valid, false);
  assert.deepEqual(watcher.state().allowedOrigins, ['https://two.test:8443']);

  const cleared = next((listener) => watcher.onError(listener));
  change = next((listener) => watcher.subscribe(listener));
  replace(dataPath, JSON.stringify({ allowedNetworks: [{ cidr: '10.0.0.0/8', ports: [443] }], profile: 'temporary', profileDir: '~/browser-profile' }));
  assert.equal(await cleared, null);
  assert.equal((await change).configPath, dataPath);
  assert.equal(live.policy.devServerGrants, null);
  assert.equal(live.policy.configPath, dataPath);
  const state = watcher.state();
  assert.equal(state.path, dataPath);
  assert.equal(state.valid, true);
  assert.equal(state.error, null);
  assert.deepEqual(state.restartNeeded, ['profile', 'profileDir']);
  assert.deepEqual(state.allowedOrigins, []);
  assert.deepEqual(state.allowedNetworks, [{ cidr: '10.0.0.0/8', ports: [[443, 443]] }]);
  assert.equal(state.discoverDevServers, false);
  assert.equal(typeof state.loadedAt, 'number');
  assert.deepEqual(lines.map((line) => line.split(' ').slice(0, 2).join(' ')), ['config: loaded', 'config: reloaded', 'config: refused', 'config: reloaded']);
});

test('starts with the built-in defaults when config.json is broken from the start', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-config-'));
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ maxTabs: 0 }));
  const watcher = createConfigWatcher({ configPath });
  t.after(() => {
    watcher.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(watcher.state().valid, false);
  assert.match(watcher.state().error, /config\.maxTabs/);
  assert.deepEqual(watcher.config, { ...parseConfig({}), configPath });
});

test('tells agents that their tabs share the saved logins and how a blocked site fails', () => {
  const text = agentInstructions('persistent');
  assert.ok(text.length < 1_200);
  assert.match(text, /Tabs you open use these shared logins too/);
  assert.match(text, /reopened from its address/);
  assert.doesNotMatch(agentInstructions('temporary'), /reopened from its address/);
  assert.match(text, /fails with an error starting "blocked:" that names the allowedOrigins entry to add/);
});
