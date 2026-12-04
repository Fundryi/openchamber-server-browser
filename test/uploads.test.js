import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
