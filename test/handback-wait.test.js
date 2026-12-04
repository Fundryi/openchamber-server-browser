import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserManager } from '../src/browser-manager.js';
import { checkHandbackWait, startHandbackWait } from '../src/handback-wait.js';

const createRuntime = () => ({
  async perform() { return {}; },
  surfaceControl() {},
  async surfaceInput() {},
  async close() {},
  onDead() {},
  onTabsChanged() {},
});

const session = { id: 'ses_one', directory: '/repo' };
const start = (manager) => startHandbackWait(manager, { type: 'handback', session });
const check = (manager, state) => checkHandbackWait(manager, { id: 'wait-1', state });

test('wakes the chat once the user hands its browser back, not while they still hold it', async () => {
  // Given a chat whose browser the user takes while the agent waits.
  const manager = createBrowserManager({ createRuntime });
  await manager.perform('browser.open', { url: 'https://login.test' }, undefined, { directory: '/repo', sessionId: 'ses_one' });
  const started = start(manager);
  assert.equal(started.ok, true);
  await manager.surfaceInput([{ type: 'text', text: 'me@example.test' }], { viewer: 'viewer-1' });
  await manager.surfaceControl('user', 'viewer-1');

  // When the host checks while they hold it, then the wait keeps waiting.
  assert.deepEqual(check(manager, started.state), { id: 'wait-1', fired: false });

  // When they hand it back, then the wait fires.
  await manager.surfaceControl('none');
  assert.deepEqual(check(manager, started.state), { id: 'wait-1', fired: true, summary: 'The user handed the server browser back.' });
  await manager.close();
});

test('refuses a chat without a browser and wakes a chat whose browser closed or whose service restarted', async () => {
  // Given a chat with a browser and one without.
  const manager = createBrowserManager({ createRuntime });
  await manager.perform('browser.open', { url: 'https://login.test' }, undefined, { directory: '/repo', sessionId: 'ses_one' });

  // When waits start, then only the chat with a browser and the declared type are taken.
  assert.equal(startHandbackWait(manager, { type: 'handback', session: { id: 'ses_two', directory: '/repo' } }).ok, false);
  assert.equal(startHandbackWait(manager, { type: 'timer', session }).ok, false);
  const started = start(manager);

  // When the state comes from another process, or the browser closes, then the wait fires.
  const closed = { id: 'wait-1', fired: true, summary: 'The server browser of this chat closed before the user handed it back.' };
  assert.deepEqual(check(manager, { ...started.state, process: 'earlier' }), closed);
  await manager.closeScope(started.state.scope);
  assert.deepEqual(check(manager, started.state), closed);
  await manager.close();
});

test('with a saved browser, keeps waiting across a service restart and wakes on the hand-back after it', async () => {
  // Given a saved browser whose hand-back counts live in its state file, shared by two service processes in turn.
  const counts = {};
  const savedShared = (owned) => ({
    identity: 'profile-token',
    ready: true,
    owners: () => ({ owners: owned ? [{ directory: '/repo', sessionId: 'ses_one', tabs: 1 }] : [], unassigned: 0 }),
    owns: () => owned,
    ensure: async () => ({}),
    status: () => ({ pid: 1, tabs: 1, maxTabs: 20, profileBytes: null, error: null }),
    subscribe: () => () => {},
    protect: () => () => {},
    handbacks: (key) => counts[key] ?? 0,
    async addHandback(key) { counts[key] = (counts[key] ?? 0) + 1; },
    async close() {},
  });
  const first = createBrowserManager({ createRuntime, shared: savedShared(true) });
  await first.perform('browser.open', { url: 'https://login.test' }, undefined, { directory: '/repo', sessionId: 'ses_one' });
  const started = start(first);
  await first.close();

  // When a new service process starts on the same profile, then the wait keeps waiting.
  const second = createBrowserManager({ createRuntime, shared: savedShared(true) });
  await second.start();
  assert.deepEqual(check(second, started.state), { id: 'wait-1', fired: false });

  // When the user hands the chat's browser back, then the wait fires.
  await second.surfaceInput([{ type: 'text', text: 'x' }], { viewer: 'viewer-1' });
  await second.surfaceControl('none');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(check(second, started.state).fired, true);
  assert.match(check(second, started.state).summary, /handed the server browser back/);

  // When the chat's tabs are gone from the saved browser, then the wait reports it closed.
  const third = createBrowserManager({ createRuntime, shared: savedShared(false) });
  assert.match(check(third, started.state).summary, /closed before the user handed it back/);
  await second.close();
  await third.close();
});
