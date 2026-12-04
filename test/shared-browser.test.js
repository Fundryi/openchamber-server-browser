import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { adoptChrome, browserHasSwitches } from '../src/persistent-chrome.js';
import { createSharedBrowser, matchRestoredTabs } from '../src/shared-browser.js';

const tab = (sessionId, url, extra = {}) => ({ targetId: `old-${sessionId}-${url}`, owner: { directory: '/repo', sessionId }, agentOpened: false, url, lastUsed: 1, ...extra });

const tempDir = (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return directory;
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
  const shared = createSharedBrowser({ dataDir, launch: async () => { throw new Error('Chrome is broken'); } });

  // When the start fails after the service took the profile, then the saved tabs are still on disk.
  await assert.rejects(shared.ensure(), /Chrome is broken/);
  await shared.close();
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.ok(Number.isInteger(saved.proxyPort));
  assert.deepEqual(saved.tabs, tabs);
});
