import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDownloads, downloadOwnerKey } from '../src/downloads.js';
import { createUploads, safeFileName, sweepUploads } from '../src/uploads.js';

const tempDir = (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-uploads-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};

const key = (chooserId, tabId = 'tab-1') => ({ owner: 'owner-1', tabId, chooserId });

const settled = async (predicate) => {
  for (let attempt = 0; !predicate(); attempt += 1) {
    if (attempt > 200) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('reduces file names to a safe base name within 200 UTF-8 bytes', () => {
  assert.equal(safeFileName('../../notes report.bin'), 'notes report.bin');
  assert.equal(safeFileName('C:\\Users\\a\\b:c?.txt. . '), 'b_c_.txt');
  assert.equal(safeFileName('con.txt'), '_con.txt');
  assert.equal(safeFileName('LPT¹'), '_LPT¹');
  assert.equal(safeFileName('com³.log'), '_com³.log');
  assert.equal(safeFileName('com0.log'), 'com0.log');
  assert.equal(safeFileName('...'), 'file');
  assert.equal(safeFileName('a/'), 'file');
  const long = safeFileName('😀'.repeat(60));
  assert.equal(long, '😀'.repeat(50));
  assert.equal(Buffer.byteLength(safeFileName(`${'é'.repeat(99)}xé.txt`)), 199);
  assert.equal(safeFileName(`${'a'.repeat(199)}.b`), 'a'.repeat(199));
  assert.ok(Buffer.byteLength(safeFileName(`con.${'a'.repeat(300)}`)) <= 200);
});

test('caps waiting uploads across starts and frees the quota on cancel', async (context) => {
  const uploads = createUploads({ dataDir: tempDir(context), maxBytes: 100 });
  context.after(() => uploads.close());

  const results = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => uploads.start(key(`chooser-${n}`), [{ name: 'a.bin', size: 100 }])));

  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
  assert.match(results[4].reason.message, /finish or cancel them first/);
  assert.equal(uploads.stagedBytes, 400);
  await uploads.discardUnfinished({ owner: 'owner-1', chooserId: 'chooser-1' });
  assert.equal(uploads.stagedBytes, 300);
  assert.ok(await uploads.start(key('chooser-5'), [{ name: 'a.bin', size: 100 }]));
  await assert.rejects(uploads.start(key('chooser-6'), [{ name: 'a.bin', size: 101 }]), /at most/);
});

test('keeps one unfinished upload per chooser', async (context) => {
  const uploads = createUploads({ dataDir: tempDir(context), maxBytes: 100 });
  context.after(() => uploads.close());

  const first = await uploads.start(key('chooser-1'), [{ name: 'a.bin', size: 60 }]);
  const second = await uploads.start(key('chooser-1'), [{ name: 'b.bin', size: 60 }]);

  assert.equal(uploads.get(first), null);
  assert.notEqual(uploads.get(second), null);
  await settled(() => uploads.stagedBytes === 60);
  await assert.rejects(uploads.chunk(first, 0, 0, Buffer.alloc(60)), /no longer open/);
});

test('leaves nothing behind when cancelled or shut down while it starts', async (context) => {
  const dataDir = tempDir(context);
  const uploads = createUploads({ dataDir, maxBytes: 100 });
  const files = Array.from({ length: 20 }, (_, index) => ({ name: `f${index}.bin`, size: 1 }));

  const cancelled = uploads.start(key('chooser-1'), files);
  const cancelling = uploads.discardUnfinished({ owner: 'owner-1', chooserId: 'chooser-1' });
  await assert.rejects(cancelled, /no longer open/);
  await cancelling;
  const closing = uploads.start(key('chooser-2'), files);
  const closed = uploads.close();
  await assert.rejects(closing, /no longer open/);
  await closed;

  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'uploads')), []);
  assert.equal(uploads.stagedBytes, 0);
  await assert.rejects(uploads.start(key('chooser-3'), files), /closing/);
});

test('removes staging folders an earlier service left, but not linked folders', async (context) => {
  const dataDir = tempDir(context);
  const outside = tempDir(context);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const root = path.join(dataDir, 'uploads');
  fs.mkdirSync(path.join(root, 'old', '0'), { recursive: true });
  fs.writeFileSync(path.join(root, 'old', '0', 'a.bin'), 'a');
  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');

  await sweepUploads(dataDir);

  assert.deepEqual(fs.readdirSync(root), ['linked']);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
});

test('cancelling by upload id never deletes files already handed to the page', async (context) => {
  const uploads = createUploads({ dataDir: tempDir(context), maxBytes: 100 });
  context.after(() => uploads.close());
  const id = await uploads.start(key('chooser-1'), [{ name: 'a.txt', size: 2 }]);
  await uploads.chunk(id, 0, 0, Buffer.from('hi'));
  const [filePath] = await uploads.finish(id);

  await assert.rejects(uploads.cancel(id), /already finished/);

  assert.equal(fs.readFileSync(filePath, 'utf8'), 'hi');
  assert.equal(uploads.stagedBytes, 2);
  await assert.rejects(uploads.cancel('unknown'), /no longer open/);
});

test('holds an upload\'s quota until its writes settle and its folder is deleted, retrying busy folders', async (context) => {
  const failures = new Map();
  const rm = async (target, options) => {
    const left = failures.get(target) ?? 0;
    if (left > 0) {
      failures.set(target, left - 1);
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return fs.promises.rm(target, options);
  };
  const dataDir = tempDir(context);
  const uploads = createUploads({ dataDir, maxBytes: 100_000, rm });
  context.after(() => uploads.close());
  const folderOf = (id) => path.join(dataDir, 'uploads', id);

  const transient = await uploads.start(key('chooser-1'), [{ name: 'a.bin', size: 90_000 }]);
  failures.set(folderOf(transient), 2);
  const writing = uploads.chunk(transient, 0, 0, Buffer.alloc(45_000, 1));
  await new Promise((resolve) => setImmediate(resolve));
  const removing = uploads.discard(transient);
  assert.equal(uploads.stagedBytes, 90_000);
  await writing.catch((error) => assert.match(error.message, /no longer open/));
  await removing;
  assert.equal(uploads.stagedBytes, 0);
  assert.equal(fs.existsSync(folderOf(transient)), false);

  const stuck = await uploads.start(key('chooser-2'), [{ name: 'b.bin', size: 10 }]);
  failures.set(folderOf(stuck), 99);
  await uploads.discard(stuck);
  assert.equal(uploads.stagedBytes, 10);
  assert.equal(uploads.stagedFiles, 1);
  assert.deepEqual(uploads.undeleted, [folderOf(stuck)]);
  assert.equal(fs.existsSync(folderOf(stuck)), true);
  failures.clear();
  await sweepUploads(dataDir);
  assert.equal(fs.existsSync(folderOf(stuck)), false);
});

test('caps the number of staged files, empty ones included', async (context) => {
  const uploads = createUploads({ dataDir: tempDir(context), maxBytes: 100 });
  context.after(() => uploads.close());
  const empty = Array.from({ length: 100 }, (_, index) => ({ name: `e${index}.txt`, size: 0 }));

  const ids = await Promise.all([1, 2, 3, 4].map((n) => uploads.start(key(`chooser-${n}`), empty)));
  await assert.rejects(uploads.start(key('chooser-5'), [{ name: 'one.txt', size: 0 }]), /400 of 400 files/);
  await uploads.cancel(ids[0]);
  assert.equal(uploads.stagedFiles, 300);
  assert.ok(await uploads.start(key('chooser-5'), [{ name: 'one.txt', size: 0 }]));
});

test('downloads expire by age and total size, never while running, keep a checked index across restarts, and come back from one as interrupted', async (context) => {
  const dataDir = tempDir(context);
  const day = 24 * 60 * 60_000;
  let clock = 10 * day;
  const owner = { directory: '/repo', sessionId: 'ses_1' };
  const ownerKey = downloadOwnerKey(owner);
  const downloads = createDownloads({ dataDir, maxAgeDays: 1, maxBytes: 100, now: () => clock });
  const root = await downloads.root;
  const finish = async (guid, bytes) => {
    fs.writeFileSync(path.join(root, guid), Buffer.alloc(bytes));
    downloads.progress({ guid, state: 'completed', receivedBytes: bytes, totalBytes: bytes });
    await settled(() => downloads.list(ownerKey).find((item) => item.id === guid)?.state === 'done');
  };
  downloads.begin({ guid: 'old-done', url: 'https://example.test/a.pdf', suggestedFilename: 'a.pdf' }, owner);
  await finish('old-done', 10);
  downloads.begin({ guid: 'old-running', url: 'https://example.test/b.bin', suggestedFilename: '' }, owner, async () => {});
  clock += 2 * day;
  downloads.begin({ guid: 'big-older', url: 'https://example.test/c.bin', suggestedFilename: 'c.bin' }, owner);
  await finish('big-older', 60);
  clock += 1_000;
  downloads.begin({ guid: 'big-newer', url: 'https://example.test/d.bin', suggestedFilename: 'd.bin' }, owner);
  await finish('big-newer', 60);
  fs.writeFileSync(path.join(root, 'stray-old'), 'x');
  fs.utimesSync(path.join(root, 'stray-old'), new Date(0), new Date(0));
  fs.writeFileSync(path.join(root, 'stray-new'), 'x');
  fs.utimesSync(path.join(root, 'stray-new'), new Date(clock), new Date(clock));

  await downloads.sweep();
  assert.deepEqual(downloads.list(ownerKey).map((item) => [item.id, item.name, item.state]), [
    ['big-newer', 'd.bin', 'done'],
    ['old-running', 'b.bin', 'in_progress'],
  ]);
  assert.deepEqual(fs.readdirSync(root).sort(), ['big-newer', 'index.json', 'stray-new']);
  assert.deepEqual(downloads.list(downloadOwnerKey(null)), []);
  await downloads.close();

  const indexPath = path.join(root, 'index.json');
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const good = index.items.find((item) => item.id === 'big-newer');
  index.items.push(
    { ...good, id: 'renamed', name: '../escape.bin' },
    { ...good, id: 'bad-owner', owner: { directory: '', sessionId: 'ses_1' } },
    { ...good, id: 'bad-size', totalBytes: -1 },
    { ...good, id: 'bad-saved', savedPath: '../outside.bin' },
    { ...good, id: 'other-chat', owner: { directory: '/repo', sessionId: 'ses_2' } },
  );
  fs.writeFileSync(indexPath, JSON.stringify(index));
  const reopened = createDownloads({ dataDir, maxAgeDays: 1, maxBytes: 100, now: () => clock });
  assert.deepEqual(reopened.list(ownerKey).map((item) => [item.id, item.state, item.error]), [
    ['big-newer', 'done', null],
    ['old-running', 'failed', 'interrupted'],
  ]);
  assert.deepEqual(reopened.list(downloadOwnerKey({ directory: '/repo', sessionId: 'ses_2' })).map((item) => item.id), ['other-chat']);
  await reopened.close();
  assert.equal(JSON.parse(fs.readFileSync(indexPath, 'utf8')).items.find((item) => item.id === 'old-running').state, 'failed');

  const deferred = createDownloads({ dataDir, deferred: true });
  assert.deepEqual(deferred.list(ownerKey), []);
  deferred.open();
  assert.equal(deferred.list(ownerKey).length, 2);
  await deferred.close();
  assert.equal(fs.existsSync(path.join(root, 'big-newer')), true);
});

test('a finished download that is still over the size limit after older files go is deleted and failed, never shown as done', async (context) => {
  let downloads = null;
  context.after(() => downloads?.close());
  const dataDir = tempDir(context);
  const owner = { directory: '/repo', sessionId: 'ses_1' };
  const ownerKey = downloadOwnerKey(owner);
  downloads = createDownloads({ dataDir, maxBytes: 100 });
  const root = await downloads.root;
  const seen = [];
  downloads.subscribe((item) => { if (item) seen.push(`${item.id}:${item.state}`); });
  downloads.begin({ guid: 'small', url: 'https://example.test/a.bin', suggestedFilename: 'a.bin' }, owner);
  fs.writeFileSync(path.join(root, 'small'), Buffer.alloc(30));
  downloads.progress({ guid: 'small', state: 'completed', receivedBytes: 30, totalBytes: 30 });
  await settled(() => downloads.list(ownerKey)[0]?.state === 'done');
  downloads.begin({ guid: 'huge', url: 'https://example.test/b.bin', suggestedFilename: 'b.bin' }, owner);
  downloads.progress({ guid: 'huge', state: 'inProgress', receivedBytes: 40, totalBytes: 40 });
  fs.writeFileSync(path.join(root, 'huge'), Buffer.alloc(150));
  downloads.progress({ guid: 'huge', state: 'completed', receivedBytes: 40, totalBytes: 40 });
  await settled(() => downloads.list(ownerKey).find((item) => item.id === 'huge')?.state === 'failed');
  assert.deepEqual(downloads.list(ownerKey).map((item) => [item.id, item.state, item.error]), [['huge', 'failed', 'over the downloads size limit']]);
  assert.equal(seen.includes('huge:done'), false);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name !== 'index.json'), []);
});

test('finalizing stops new events, settles a queued completion first, and saves every running transfer as interrupted', async (context) => {
  const dataDir = tempDir(context);
  const owner = { directory: '/repo', sessionId: 'ses_1' };
  const ownerKey = downloadOwnerKey(owner);
  const downloads = createDownloads({ dataDir, deferred: true });
  downloads.open();
  const root = await downloads.root;
  downloads.begin({ guid: 'running', url: 'https://example.test/a.bin', suggestedFilename: 'a.bin' }, owner, async () => {});
  downloads.begin({ guid: 'ending', url: 'https://example.test/b.bin', suggestedFilename: 'b.bin' }, owner, async () => {});
  fs.writeFileSync(path.join(root, 'ending'), Buffer.alloc(5));
  downloads.progress({ guid: 'ending', state: 'completed', receivedBytes: 5, totalBytes: 5 });
  const finalizing = downloads.finalize({ deadline: Date.now() + 2_000 });
  downloads.begin({ guid: 'late', url: 'https://example.test/c.bin', suggestedFilename: 'c.bin' }, owner);
  downloads.progress({ guid: 'running', state: 'completed', receivedBytes: 1, totalBytes: 1 });
  await finalizing;
  const states = Object.fromEntries(downloads.list(ownerKey).map((item) => [item.id, `${item.state}:${item.error}`]));
  assert.equal(states.running, 'failed:interrupted');
  assert.equal(states.ending, 'done:null');
  assert.equal(states.late, undefined);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'index.json'), 'utf8')).items;
  assert.deepEqual(Object.fromEntries(saved.map((item) => [item.id, `${item.state}:${item.error}`])), states);
  await downloads.close();
});
