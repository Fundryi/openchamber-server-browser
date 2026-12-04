import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyPermission, applyStoredPermissions, createPermissionStore } from '../src/permissions.js';

const tempDir = (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-permissions-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};

const origin = 'https://intranet.test';

const chromeStub = (refuse = () => false) => {
  const sent = [];
  return {
    sent,
    async send(method, params) {
      sent.push(`${params.permission.name}=${params.setting}`);
      if (refuse(params, sent.length)) throw new Error('refused');
    },
  };
};

const connect = (store, cdp) => store.onApply(async (decision) => {
  await applyPermission(cdp, decision);
  return true;
});

test('stores nothing Chrome refused and puts the whole clipboard unit back', async (context) => {
  const filePath = path.join(tempDir(context), 'permissions.json');
  const store = createPermissionStore({ filePath });
  const cdp = chromeStub((params, count) => params.permission.name === 'clipboard-write' && count === 2);
  connect(store, cdp);

  await assert.rejects(store.set(origin, 'clipboard', 'allow'), (error) => error.code === 'CHROME_REFUSED' && /nothing was saved: refused$/.test(error.message));

  assert.deepEqual(cdp.sent, ['clipboard-read=granted', 'clipboard-write=granted', 'clipboard-read=prompt', 'clipboard-write=granted']);
  assert.equal(store.setting(origin, 'clipboard'), 'ask');
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(await store.set(origin, 'clipboard', 'allow'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).origins, { [origin]: { clipboard: 'allow' } });
});

test('puts Chrome back when the decision cannot be saved, and says when that fails too', async (context) => {
  const directory = tempDir(context);
  fs.writeFileSync(path.join(directory, 'file-in-the-way'), '');
  const store = createPermissionStore({ filePath: path.join(directory, 'file-in-the-way', 'permissions.json') });
  const cdp = chromeStub((params, count) => count === 4);
  connect(store, cdp);

  await assert.rejects(store.set(origin, 'camera', 'allow'), (error) => error.code === 'SAVE_FAILED' && /so Chrome was put back$/.test(error.message));
  assert.deepEqual(cdp.sent, ['camera=granted', 'camera=prompt']);
  await assert.rejects(store.set(origin, 'camera', 'block'), (error) => error.code === 'SAVE_FAILED' && /putting Chrome back failed: refused$/.test(error.message));
  assert.equal(store.setting(origin, 'camera'), 'ask');
  assert.equal(store.view(origin).items.find(({ name }) => name === 'camera').applied, false);
});

test('keeps a decision for replay when Chrome is not connected, and replays after queued updates', async (context) => {
  const filePath = path.join(tempDir(context), 'permissions.json');
  const store = createPermissionStore({ filePath, defaults: { [origin]: ['clipboard'] } });
  const disconnect = store.onApply(async () => false);

  assert.equal(await store.set(origin, 'geolocation', 'block'), false);
  assert.deepEqual(store.view(origin).items.map(({ name, setting, applied }) => `${name}:${setting}:${applied}`), [
    'notifications:ask:true', 'geolocation:block:false', 'camera:ask:true', 'microphone:ask:true', 'clipboard:allow:true',
  ]);
  disconnect();

  const cdp = chromeStub();
  const order = [];
  store.onApply(async (decision) => {
    order.push(`set ${decision.name}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return true;
  });
  await Promise.all([
    store.set(origin, 'notifications', 'allow'),
    applyStoredPermissions(cdp, store).then(() => order.push('replay')),
  ]);
  assert.deepEqual(order, ['set notifications', 'replay']);
  assert.deepEqual(cdp.sent.sort(), ['clipboard-read=granted', 'clipboard-write=granted', 'geolocation=denied', 'notifications=granted']);
  assert.equal(store.view(origin).items.every(({ applied }) => applied), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).origins, { [origin]: { geolocation: 'block', notifications: 'allow' } });
});

test('a deferred store reads its file only once opened, and a check queued behind another change can stop a change before Chrome sees it', async (context) => {
  const filePath = path.join(tempDir(context), 'permissions.json');
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, origins: { [origin]: { camera: 'block' } } }));
  const store = createPermissionStore({ filePath, deferred: true });
  const cdp = chromeStub();
  let release = null;
  store.onApply(async (decision) => {
    if (decision.name === 'microphone') await new Promise((resolve) => { release = resolve; });
    await applyPermission(cdp, decision);
    return true;
  });

  assert.throws(() => store.view(origin), (error) => error.code === 'NOT_READY');
  assert.throws(() => store.set(origin, 'camera', 'allow'), (error) => error.code === 'NOT_READY');
  assert.deepEqual(store.decisions(), []);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, origins: { [origin]: { camera: 'allow' } } }));
  store.open();
  assert.equal(store.setting(origin, 'camera'), 'allow');

  let otherViewerHasControl = false;
  const first = store.set(origin, 'microphone', 'allow');
  const second = store.set(origin, 'notifications', 'allow', () => {
    if (otherViewerHasControl) throw new Error('Another viewer controls the browser');
  });
  await new Promise((resolve) => setImmediate(resolve));
  otherViewerHasControl = true;
  release();
  assert.equal(await first, true);
  await assert.rejects(second, /Another viewer controls the browser/);
  assert.deepEqual(cdp.sent, ['microphone=granted']);
  assert.equal(store.setting(origin, 'notifications'), 'ask');
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).origins, { [origin]: { camera: 'allow', microphone: 'allow' } });
});
