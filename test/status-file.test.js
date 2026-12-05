import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDenialLog, createServiceLog } from '../src/service-log.js';
import { collectStatus, createStatusFile, packageVersion } from '../src/status-file.js';

const tempDir = (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return directory;
};

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('writes service.log only once opened, one line per event, and keeps one rotated file', (context) => {
  const dataDir = tempDir(context);
  const serviceLog = createServiceLog({ dataDir, maxBytes: 200, now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  serviceLog.log('Service starting');
  assert.equal(fs.existsSync(serviceLog.filePath), false);

  serviceLog.open();
  serviceLog.log('first line\nwith a break');
  assert.equal(fs.readFileSync(serviceLog.filePath, 'utf8'), '2026-01-02T03:04:05.000Z Service starting\n2026-01-02T03:04:05.000Z first line with a break\n');

  for (let index = 0; index < 20; index += 1) serviceLog.log(`event ${index}`);
  const current = fs.readFileSync(serviceLog.filePath, 'utf8');
  const rotated = fs.readFileSync(`${serviceLog.filePath}.1`, 'utf8');
  assert.ok(current.length <= 200 && rotated.length <= 200);
  assert.match(current, /event 19\n$/);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['service.log', 'service.log.1']);

  serviceLog.close();
  serviceLog.log('after the profile was released');
  assert.equal(fs.readFileSync(serviceLog.filePath, 'utf8'), current);
});

test('logs at most ten denial lines a minute, each with its address and when the config was loaded', () => {
  let clock = 0;
  const lines = [];
  const denials = createDenialLog({ log: (line) => lines.push(line), now: () => clock, configLoadedAt: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  const deny = (origin) => denials.record({ origin, reason: 'private address', address: '192.0.2.9' });

  deny('http://192.0.2.1');
  assert.deepEqual(lines, ['proxy: denied http://192.0.2.1 (private address, 192.0.2.9; config loaded 2026-01-02T03:04:05.000Z)']);

  for (let index = 2; index <= 14; index += 1) deny(`http://192.0.2.${index}`);
  assert.equal(lines.length, 10);

  clock += 60_000;
  deny('http://192.0.2.1');
  assert.equal(lines[10], '4 more denials suppressed');
  assert.match(lines[11], /^proxy: denied http:\/\/192\.0\.2\.1 /);
});

test('status.json says whether Chrome runs, with which config, and why its last launch failed', async (context) => {
  const dataDir = tempDir(context);
  const shared = {
    maxTabs: 20,
    chromeStatus: () => ({
      pid: 4321,
      cdpUrl: 'http://127.0.0.1:9222',
      version: '158.0.8127.107',
      binary: '/opt/google/chrome/chrome',
      startedAt: '2026-01-02T03:00:00.000Z',
      previousExitType: 'Crashed',
      state: 'running',
      lastLaunchError: { at: '2026-01-02T02:59:00.000Z', message: 'Chrome or Chromium was not found.' },
      upgrade: null,
    }),
    owners: () => ({ owners: [{ directory: '/repo', sessionId: 'ses_a', tabs: 2, frozen: 1, sleeping: 3 }], unassigned: 1 }),
  };
  let collected = 0;
  const statusFile = createStatusFile({
    dataDir,
    debounceMs: 20,
    collect: async () => {
      collected += 1;
      return collectStatus({
        shared,
        version: packageVersion(),
        service: { pid: 99, startedAt: '2026-01-02T02:58:00.000Z' },
        readMemory: async (roots) => new Map(roots.map((pid) => [pid, 123_456])),
        now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
        sources: {
          config: () => ({ path: '~/data/config.json', valid: true, allowedOrigins: ['https://app.example'] }),
          denials: () => { throw new Error('not ready'); },
          viewer: () => ({ attached: true, lastInputAt: '2026-01-02T03:04:00.000Z' }),
        },
      });
    },
  });
  statusFile.changed();
  await pause(60);
  assert.equal(fs.existsSync(statusFile.filePath), false);

  statusFile.open();
  await statusFile.close();
  const status = JSON.parse(fs.readFileSync(statusFile.filePath, 'utf8'));
  assert.equal(status.version, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.deepEqual({ ...status, version: null }, {
    version: null,
    updatedAt: '2026-01-02T03:04:05.000Z',
    service: { pid: 99, startedAt: '2026-01-02T02:58:00.000Z' },
    chrome: { pid: 4321, cdpUrl: 'http://127.0.0.1:9222', version: '158.0.8127.107', binary: '/opt/google/chrome/chrome', startedAt: '2026-01-02T03:00:00.000Z', previousExitType: 'Crashed', state: 'running' },
    lastLaunchError: { at: '2026-01-02T02:59:00.000Z', message: 'Chrome or Chromium was not found.' },
    config: { path: '~/data/config.json', valid: true, allowedOrigins: ['https://app.example'] },
    recentDenials: [],
    viewer: { attached: true, lastInputAt: '2026-01-02T03:04:00.000Z' },
    tabs: { total: 3, maxTabs: 20, byChat: [{ directory: '/repo', sessionId: 'ses_a', tabs: 2, frozen: 1, sleeping: 3 }], unassigned: 1 },
    memory: { pssBytes: 123_456 },
    upgrade: null,
  });
  assert.deepEqual(fs.readdirSync(dataDir), ['status.json']);
  const writes = collected;
  statusFile.changed();
  await pause(60);
  assert.equal(collected, writes);
});
