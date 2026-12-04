import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, networkGrants, originGrants, parseConfig } from '../src/config.js';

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
});

test('defaults to no private origin grants', () => {
  const config = parseConfig({});

  assert.deepEqual(config, { chromePath: null, allowedOrigins: [], allowedNetworks: [], discoverDevServers: false, profile: 'persistent', maxTabs: 20, maxUploadBytes: 50 * 1024 * 1024, downloadsMaxAgeDays: 7, downloadsMaxBytes: 2 * 1024 ** 3, permissions: {} });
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
  for (const maxTabs of [0, 1.5, '5', 501]) assert.throws(() => parseConfig({ maxTabs }), /config\.maxTabs must be/);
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
