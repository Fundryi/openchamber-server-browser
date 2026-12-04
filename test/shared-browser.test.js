import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { adoptChrome, browserHasSwitches } from '../src/persistent-chrome.js';
import { createSharedBrowser, matchRestoredTabs } from '../src/shared-browser.js';
import { createUpgradeProbes, createUpgradeWatcher } from '../src/chrome-upgrade.js';

const tab = (sessionId, url, extra = {}) => ({ targetId: `old-${sessionId}-${url}`, owner: { directory: '/repo', sessionId }, agentOpened: false, url, lastUsed: 1, ...extra });

const tempDir = (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return directory;
};

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const waitFor = async (predicate, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await pause(10);
  }
};

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

test('gives restored tabs their chat by opener first, by a unique URL otherwise, and reopens only tabs nothing restored', () => {
  // Given saved tabs of two chats: two on the same URL, a chat B page and its popup, and one Chrome did not bring back.
  const previous = [
    tab('ses_a', 'https://a.test/', { agentOpened: true }),
    tab('ses_a', 'https://shared.test/'),
    tab('ses_b', 'https://shared.test/'),
    tab('ses_b', 'https://b.test/'),
    tab('ses_b', 'https://popup.test/'),
    tab('ses_b', 'https://gone.test/'),
  ];

  // When Chrome restores the rest, the popup with its opener.
  const pages = [
    { targetId: 'p1', url: 'https://a.test/' },
    { targetId: 'p2', url: 'https://shared.test/' },
    { targetId: 'p3', url: 'https://b.test/' },
    { targetId: 'p4', url: 'https://popup.test/', openerId: 'p3' },
    { targetId: 'p5', url: 'https://unknown.test/' },
  ];
  const { matched, missing, unassigned } = matchRestoredTabs(pages, previous);

  // Then unique URLs match with agentOpened kept, the popup follows its opener and uses up chat B's saved copy,
  // the ambiguous tab stays unassigned and is not reopened, and only the tab nothing restored is missing.
  assert.deepEqual([...matched].map(([id, prior]) => [id, prior.owner.sessionId, prior.agentOpened]), [
    ['p1', 'ses_a', true],
    ['p3', 'ses_b', false],
    ['p4', 'ses_b', false],
  ]);
  assert.deepEqual(unassigned.map((entry) => [entry.owner.sessionId, entry.url]), [['ses_a', 'https://shared.test/'], ['ses_b', 'https://shared.test/']]);
  assert.deepEqual(missing.map((entry) => [entry.owner.sessionId, entry.url]), [['ses_b', 'https://gone.test/']]);
});

test('adopts only a browser process whose every profile and proxy switch is ours, in any command-line form', () => {
  const own = { 'user-data-dir': '/data/chrome profile', 'proxy-server': 'http://127.0.0.1:4100' };
  const argv = ['/opt/chrome', '--headless=new', '--user-data-dir=/data/chrome profile', '--proxy-server=http://127.0.0.1:4100'];

  // An intact argv matches; a second profile or proxy in another spelling, a helper process, or a wrong port does not.
  assert.equal(browserHasSwitches(argv, own), true);
  assert.equal(browserHasSwitches([...argv, '-user-data-dir=/elsewhere'], own), false);
  assert.equal(browserHasSwitches([...argv, '/PROXY-SERVER=http://127.0.0.1:9'], own), false);
  assert.equal(browserHasSwitches([...argv, '--type=renderer'], own), false);
  assert.equal(browserHasSwitches([...argv.slice(0, 3), '--proxy-server=http://127.0.0.1:41000'], own), false);
  assert.equal(browserHasSwitches([...argv, '--', '--user-data-dir=/elsewhere'], own), true);

  // Linux puts the whole command line in one argument once Chrome renames its process.
  assert.equal(browserHasSwitches([argv.join(' ')], own), true);
  assert.equal(browserHasSwitches([`${argv.join(' ')} --user-data-dir=/elsewhere`], own), false);
  assert.equal(browserHasSwitches([`${argv.slice(0, 3).join(' ')} --proxy-server=http://127.0.0.1:41000`], own), false);
  assert.equal(browserHasSwitches([`${argv.join(' ')} --type=gpu-process`], own), false);
});

test('never touches a DevTools endpoint whose browser id does not match the profile\'s', async (context) => {
  // Given a profile whose DevToolsActivePort names a port now held by something with another browser id.
  const profileDir = tempDir(context);
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/other` }));
  });
  server.on('upgrade', (request, socket) => {
    requests.push(`upgrade ${request.url}`);
    socket.destroy();
  });
  const port = await listen(server);
  context.after(() => server.close());
  fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/ours\n`);

  // When the service tries to adopt it, then it only reads the version and leaves the endpoint alone.
  assert.equal(await adoptChrome({ profileDir, proxyServer: 'http://127.0.0.1:1' }), null);
  assert.deepEqual(requests, ['/json/version']);
});

test('stops without touching anything when the saved port\'s holder does not answer', async (context) => {
  // Given a saved state whose proxy port is held by something that drops every connection.
  const dataDir = tempDir(context);
  const holder = net.createServer((socket) => socket.destroy());
  const port = await listen(holder);
  context.after(() => holder.close());
  const statePath = path.join(dataDir, 'browser-state.json');
  const state = JSON.stringify({ version: 1, proxyPort: port, token: 'saved-token', browser: null, handbacks: {}, closing: [], tabs: [] });
  fs.writeFileSync(statePath, state);
  let launched = false;
  const shared = createSharedBrowser({ dataDir, lockRetryMs: 100, launch: async () => { launched = true; throw new Error('no launch expected'); } });

  // When it starts, then it reports the unknown holder, launches nothing, and leaves the state file as it was.
  await assert.rejects(shared.ensure(), /does not answer/);
  await shared.close();
  assert.equal(launched, false);
  assert.equal(fs.readFileSync(statePath, 'utf8'), state);
});

test('keeps saved tab ownership on disk when Chrome fails to start', async (context) => {
  // Given a saved state with a chat's tabs and a Chrome that cannot start.
  const dataDir = tempDir(context);
  const statePath = path.join(dataDir, 'browser-state.json');
  const tabs = [tab('ses_a', 'https://a.test/', { agentOpened: true }), tab('ses_b', 'https://b.test/')];
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, proxyPort: null, token: null, browser: '/devtools/browser/old', handbacks: {}, closing: [], tabs }));
  const unlocking = [];
  const shared = createSharedBrowser({
    dataDir,
    launch: async () => { throw new Error('Chrome is broken'); },
    beforeUnlock: async ({ failure }) => {
      const port = JSON.parse(fs.readFileSync(statePath, 'utf8')).proxyPort;
      const held = await new Promise((resolve) => {
        const probe = net.createServer().once('error', () => resolve(true)).listen(port, '127.0.0.1', () => probe.close(() => resolve(false)));
      });
      unlocking.push({ held, failure });
    },
  });

  // When the start fails after the service took the profile, then the saved tabs are still on disk.
  await assert.rejects(shared.ensure(), /Chrome is broken/);
  await shared.close();
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.ok(Number.isInteger(saved.proxyPort));
  assert.deepEqual(saved.tabs, tabs);
  assert.deepEqual(unlocking, [{ held: true, failure: null }]);
});

test('keeps starting Chrome in the background: every few seconds while it is missing, with growing pauses after failed launches, until the service stops', async (context) => {
  const dataDir = tempDir(context);
  const attempts = [];
  const lines = [];
  let failure = new Error('Chrome or Chromium was not found. Set chromePath in config.json.');
  const shared = createSharedBrowser({
    dataDir,
    retryMissingMs: 30,
    retryFirstMs: 40,
    retryMaxMs: 160,
    log: (line) => lines.push(line),
    launch: async () => {
      attempts.push(Date.now());
      throw failure;
    },
  });
  context.after(() => shared.close());

  await assert.rejects(shared.ensure(), /not found/);
  await waitFor(() => attempts.length >= 4);
  assert.equal(shared.chromeStatus().state, 'missing');
  assert.match(shared.chromeStatus().lastLaunchError.message, /not found/);
  assert.equal(shared.chromeStatus().previousExitType, null);
  assert.ok(lines.includes('chrome: previous exit null'));

  fs.mkdirSync(path.join(dataDir, 'chrome-profile', 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'chrome-profile', 'Default', 'Preferences'), JSON.stringify({ profile: { exit_type: 'Crashed' } }));
  await waitFor(() => shared.chromeStatus().previousExitType === 'Crashed');
  assert.ok(lines.includes('chrome: previous exit Crashed'));

  failure = new Error('Chrome exited during startup (code 1, signal none)');
  await waitFor(() => shared.chromeStatus().state === 'failed');
  const from = attempts.length;
  await waitFor(() => attempts.length >= from + 4, 10_000);
  const gaps = attempts.slice(from - 1).map((at, index, all) => (index ? at - all[index - 1] : 0)).slice(1);
  assert.ok(gaps[2] >= 140 && gaps[3] >= 140, `pauses ${gaps.join(', ')}`);
  assert.equal(lines.filter((line) => /^Chrome did not start/.test(line)).length, 2);

  await shared.close();
  const stopped = attempts.length;
  await pause(250);
  assert.equal(attempts.length, stopped);
});

test('restarts Chrome once after its binary changed on disk, only after the update settled, never while the package manager runs or the binary is missing, and keeps it pending until a new Chrome runs', async () => {
  let clock = 0;
  const probe = { deleted: false, stamp: 'a', disk: '158.0.1.2', busy: false };
  const info = { pid: 10, binary: '/opt/chrome', version: '158.0.1.2' };
  const restarts = [];
  let restartWorks = true;
  const watcher = createUpgradeWatcher({
    now: () => clock,
    current: () => info,
    restart: async (change) => {
      restarts.push(change);
      if (!restartWorks) return null;
      info.pid += 1;
      return info.pid;
    },
    settleMs: 30_000,
    maxWaitMs: 600_000,
    probes: {
      exeDeleted: async () => probe.deleted,
      stamp: async () => probe.stamp,
      diskVersion: async () => probe.disk,
      packageManagerBusy: async () => probe.busy,
    },
  });

  await watcher.check();
  probe.stamp = 'b';
  await watcher.check();
  assert.equal(watcher.state, null);

  Object.assign(probe, { deleted: true, stamp: 'c', disk: '159.0.0.1', busy: true });
  await watcher.check();
  assert.deepEqual({ ...watcher.state, detectedAt: null }, { detectedAt: null, restartedAt: null, from: '158.0.1.2', to: '159.0.0.1' });
  clock += 40_000;
  await watcher.check();
  probe.busy = false;
  probe.stamp = 'd';
  await watcher.check();
  assert.equal(restarts.length, 0);
  clock += 30_000;
  await watcher.check();
  assert.deepEqual(restarts, [{ from: '158.0.1.2', to: '159.0.0.1' }]);
  assert.ok(watcher.state.restartedAt);

  Object.assign(info, { pid: 11, version: '159.0.0.1' });
  Object.assign(probe, { deleted: false, disk: '159.0.0.1' });
  await watcher.check();
  probe.stamp = 'e';
  probe.disk = '160.0.0.1';
  await watcher.check();
  assert.equal(watcher.state.from, '159.0.0.1');
  probe.busy = true;
  clock += 601_000;
  await watcher.check();
  assert.equal(restarts.length, 1);
  probe.busy = false;
  probe.stamp = null;
  clock += 1_000;
  await watcher.check();
  assert.equal(restarts.length, 1);

  probe.stamp = 'f';
  restartWorks = false;
  await watcher.check();
  assert.equal(restarts.length, 2);
  assert.equal(watcher.pending, true);
  assert.equal(watcher.state.restartedAt, null);
  clock += 1_000;
  await watcher.check();
  assert.equal(restarts.length, 2);
  restartWorks = true;
  clock += 60_000;
  await watcher.check();
  assert.equal(restarts.length, 3);
  assert.equal(watcher.pending, false);
  assert.ok(watcher.state.restartedAt);
});

test('counts dpkg, apt and a running unattended-upgrade as busy, but not the idle unattended-upgrades shutdown helper', async () => {
  const processes = {};
  const files = {
    readdir: async () => ['self', ...Object.keys(processes)],
    readFile: async (file) => {
      const [, pid, kind] = /^\/proc\/(\d+)\/(comm|cmdline)$/.exec(file) ?? [];
      if (!processes[pid]) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return kind === 'comm' ? `${processes[pid][0]}\n` : processes[pid][1];
    },
  };
  const { packageManagerBusy } = createUpgradeProbes({ platform: 'linux', files });
  processes[1] = ['systemd', '/sbin/init'];
  processes[258] = ['unattended-upgr', '/usr/bin/python3\0/usr/share/unattended-upgrades/unattended-upgrade-shutdown\0--wait-for-signal\0'];
  assert.equal(await packageManagerBusy(), false);
  processes[900] = ['unattended-upgr', '/usr/bin/python3\0/usr/bin/unattended-upgrade\0'];
  assert.equal(await packageManagerBusy(), true);
  delete processes[900];
  processes[901] = ['dpkg', '/usr/bin/dpkg\0--unpack\0'];
  assert.equal(await packageManagerBusy(), true);
  assert.equal(await createUpgradeProbes({ platform: 'win32', files }).packageManagerBusy(), false);
});
