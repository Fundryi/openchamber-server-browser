import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_DOWNLOADS_MAX_AGE_DAYS, DEFAULT_DOWNLOADS_MAX_BYTES } from './config.js';
import { safeFileName } from './uploads.js';

const INDEX_VERSION = 1;
const SWEEP_INTERVAL_MS = 60 * 60_000;
const LIST_MAX = 20;
const DAY_MS = 24 * 60 * 60_000;
const GUID = /^[A-Za-z0-9-]{1,128}$/;
const STATES = new Set(['in_progress', 'done', 'failed', 'canceled']);
const SAVED_PATH = /^downloads\/[^/\\]+$/;
const INTERRUPTED = 'interrupted';
const OVER_LIMIT = 'over the downloads size limit';
export const FINAL_FLUSH_RESERVE_MS = 500;

export const downloadOwnerKey = (owner) => JSON.stringify([owner?.directory ?? '', owner?.sessionId ?? '']);

const validOwner = (owner) => Boolean(owner)
  && typeof owner.directory === 'string' && owner.directory.length > 0 && owner.directory.length <= 4096
  && typeof owner.sessionId === 'string' && owner.sessionId.length > 0 && owner.sessionId.length <= 256;

const ownerOf = (owner) => (validOwner(owner) ? { directory: owner.directory, sessionId: owner.sessionId } : null);

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const count = (value) => Number.isSafeInteger(value) && value >= 0;
const time = (value) => Number.isFinite(value) && value >= 0;

const parseRecord = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { id, owner, name, url, state, receivedBytes, totalBytes, startedAt, finishedAt, error, savedPath } = value;
  if (typeof id !== 'string' || !GUID.test(id)) return null;
  if (owner !== null && !validOwner(owner)) return null;
  if (typeof name !== 'string' || name.length === 0 || safeFileName(name) !== name) return null;
  if (typeof url !== 'string' || url.length > 2048) return null;
  if (!STATES.has(state) || !count(receivedBytes) || !(totalBytes === null || count(totalBytes))) return null;
  if (!time(startedAt) || !(finishedAt === null || time(finishedAt))) return null;
  if (!(error === null || (typeof error === 'string' && error.length <= 500))) return null;
  if (!(savedPath === null || (typeof savedPath === 'string' && SAVED_PATH.test(savedPath)))) return null;
  return { id, owner: ownerOf(owner), name, url, state, receivedBytes, totalBytes, startedAt, finishedAt, error, savedPath };
};

const readIndex = (indexPath) => {
  try {
    const value = JSON.parse(fsSync.readFileSync(indexPath, 'utf8'));
    if (value?.version !== INDEX_VERSION || !Array.isArray(value.items)) return [];
    return value.items.map(parseRecord).filter(Boolean);
  } catch {
    return [];
  }
};

const splitName = (name) => {
  const extension = path.extname(name);
  return extension && extension !== name ? [name.slice(0, -extension.length), extension] : [name, ''];
};

const insideDirectory = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

const urlName = (url) => {
  try {
    return path.posix.basename(new URL(url).pathname);
  } catch {
    return '';
  }
};

export const createDownloads = ({
  dataDir = null,
  maxAgeDays = DEFAULT_DOWNLOADS_MAX_AGE_DAYS,
  maxBytes = DEFAULT_DOWNLOADS_MAX_BYTES,
  now = Date.now,
  deferred = false,
} = {}) => {
  const persistent = typeof dataDir === 'string' && dataDir.length > 0;
  const fixedRoot = persistent ? path.join(dataDir, 'downloads') : null;
  const indexPath = fixedRoot ? path.join(fixedRoot, 'index.json') : null;
  const items = new Map();
  const cancelers = new Map();
  const canceling = new Set();
  const listeners = new Set();
  let rootPromise = null;
  let ownRoot = null;
  let saving = Promise.resolve();
  let sweepTimer = null;
  let opened = false;
  let closed = false;
  let stopped = false;
  let sealed = false;
  let finalizing = null;
  const settling = new Set();

  const keyOf = (item) => downloadOwnerKey(item.owner);

  const root = () => {
    rootPromise ??= fixedRoot
      ? fs.mkdir(fixedRoot, { recursive: true }).then(() => fixedRoot)
      : fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-server-browser-downloads-')).then((directory) => { ownRoot = directory; return directory; });
    return rootPromise;
  };

  const filePath = async (id) => path.join(await root(), id);

  const save = () => {
    if (!indexPath || closed || sealed || !opened) return saving;
    const contents = JSON.stringify({ version: INDEX_VERSION, items: [...items.values()] });
    saving = saving.catch(() => {}).then(async () => {
      await fs.mkdir(fixedRoot, { recursive: true });
      const temporary = `${indexPath}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(temporary, contents, { mode: 0o600 });
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(temporary, indexPath);
          return;
        } catch (error) {
          if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
            await fs.rm(temporary, { force: true });
            throw error;
          }
          await wait(50);
        }
      }
    });
    return saving;
  };

  const changed = (item) => {
    void save().catch(() => {});
    for (const listener of listeners) {
      try { listener(item); } catch {}
    }
  };

  const view = (item) => ({
    id: item.id,
    name: item.name,
    url: item.url,
    state: item.state,
    receivedBytes: item.receivedBytes,
    totalBytes: item.totalBytes,
    startedAt: item.startedAt,
    finishedAt: item.finishedAt,
    error: item.error,
    ...(item.savedPath ? { savedPath: item.savedPath } : {}),
  });

  const ownedBy = (key, id) => {
    const item = items.get(id);
    if (!opened || !item || keyOf(item) !== key) throw new Error('That download no longer exists');
    return item;
  };

  const removeFile = async (id) => {
    await fs.rm(await filePath(id), { force: true }).catch(() => {});
  };

  const fail = (item, error) => {
    cancelers.delete(item.id);
    canceling.delete(item.id);
    item.state = 'failed';
    item.error = error;
    item.finishedAt = now();
  };

  const verifiedFile = async (item) => {
    if (item.state !== 'done' || !count(item.totalBytes)) return null;
    const directory = await fs.realpath(await root()).catch(() => null);
    const candidate = path.join(await root(), item.id);
    const stat = await fs.lstat(candidate).catch(() => null);
    if (!directory || !stat?.isFile() || stat.isSymbolicLink() || stat.size !== item.totalBytes) return null;
    const real = await fs.realpath(candidate).catch(() => null);
    return real && insideDirectory(directory, real) && path.dirname(real) === directory ? candidate : null;
  };

  const complete = async (item) => {
    let size = null;
    try {
      const stat = await fs.lstat(await filePath(item.id));
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a file');
      size = stat.size;
    } catch {}
    if (item.state !== 'in_progress') return;
    if (size === null) {
      fail(item, 'Chrome reported the file finished, but it is not in the downloads folder');
    } else {
      item.receivedBytes = size;
      item.totalBytes = size;
      evictFinished(item);
      if (usedBytes() > maxBytes) {
        fail(item, OVER_LIMIT);
        await removeFile(item.id);
      } else {
        item.state = 'done';
        item.finishedAt = now();
      }
    }
    changed(item);
  };

  const track = (promise) => {
    settling.add(promise);
    void promise.finally(() => settling.delete(promise));
    return promise;
  };

  const usedBytes = () => [...items.values()].reduce((sum, item) => {
    if (item.state === 'done') return sum + (item.totalBytes ?? 0);
    if (item.state === 'in_progress') return sum + item.receivedBytes;
    return sum;
  }, 0);

  const evictFinished = (item) => {
    if (usedBytes() <= maxBytes) return;
    const finished = [...items.values()]
      .filter((candidate) => candidate.state === 'done' && candidate !== item)
      .sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    for (const candidate of finished) {
      if (usedBytes() <= maxBytes) break;
      items.delete(candidate.id);
      void removeFile(candidate.id);
    }
  };

  const enforceLimit = (item) => {
    evictFinished(item);
    if (usedBytes() <= maxBytes || item.state !== 'in_progress') return;
    const cancel = cancelers.get(item.id);
    fail(item, OVER_LIMIT);
    void Promise.resolve(cancel?.(item.id)).catch(() => {}).then(() => removeFile(item.id));
  };

  const interruptRunning = () => {
    let any = false;
    for (const item of items.values()) {
      if (item.state !== 'in_progress') continue;
      fail(item, INTERRUPTED);
      any = true;
    }
    return any;
  };

  const sweep = async () => {
    if (closed || !opened) return;
    const directory = await root();
    const cutoff = now() - maxAgeDays * DAY_MS;
    const removed = [];
    for (const item of [...items.values()]) {
      if (item.state === 'in_progress') continue;
      if ((item.finishedAt ?? item.startedAt) < cutoff) removed.push(item);
    }
    const kept = [...items.values()]
      .filter((item) => item.state === 'done' && !removed.includes(item))
      .sort((a, b) => b.finishedAt - a.finishedAt);
    let total = 0;
    for (const item of kept) {
      total += item.totalBytes ?? 0;
      if (total > maxBytes) removed.push(item);
    }
    for (const item of removed) {
      items.delete(item.id);
      await removeFile(item.id);
    }
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || entry.name === 'index.json' || items.has(entry.name)) continue;
      const full = path.join(directory, entry.name);
      const stat = await fs.stat(full).catch(() => null);
      if (stat && stat.mtimeMs < cutoff) await fs.rm(full, { force: true }).catch(() => {});
    }
    if (removed.length > 0) await save();
  };

  const open = () => {
    if (opened || closed) return;
    opened = true;
    for (const item of indexPath ? readIndex(indexPath) : []) items.set(item.id, item);
    if (interruptRunning()) void save().catch(() => {});
  };

  if (!deferred) open();

  return {
    get root() {
      return root();
    },
    setLimits(limits) {
      maxAgeDays = limits.maxAgeDays;
      maxBytes = limits.maxBytes;
      if (opened && !closed) void sweep().catch(() => {});
    },
    get keptForDays() {
      return maxAgeDays;
    },
    get opened() {
      return opened;
    },
    open,
    begin({ guid, url, suggestedFilename }, owner, cancel = null) {
      if (closed || stopped || !opened || typeof guid !== 'string' || !GUID.test(guid) || items.has(guid)) return;
      const item = {
        id: guid,
        owner: ownerOf(owner),
        name: safeFileName(suggestedFilename || urlName(url) || 'download'),
        url: typeof url === 'string' ? url.slice(0, 2048) : '',
        state: 'in_progress',
        receivedBytes: 0,
        totalBytes: null,
        startedAt: now(),
        finishedAt: null,
        error: null,
        savedPath: null,
      };
      items.set(guid, item);
      if (cancel) cancelers.set(guid, cancel);
      changed(item);
    },
    progress({ guid, totalBytes, receivedBytes, state }) {
      const item = items.get(guid);
      if (stopped || !item) return;
      if (item.state !== 'in_progress') {
        if (state === 'completed' && item.error === OVER_LIMIT) void removeFile(guid);
        return;
      }
      if (count(receivedBytes)) item.receivedBytes = receivedBytes;
      if (count(totalBytes) && totalBytes > 0) item.totalBytes = totalBytes;
      if (state === 'completed') {
        cancelers.delete(guid);
        void track(complete(item).catch(() => {}));
        return;
      }
      if (state === 'canceled') {
        cancelers.delete(guid);
        if (canceling.delete(guid)) item.state = 'canceled';
        else {
          item.state = 'failed';
          item.error = INTERRUPTED;
        }
        item.finishedAt = now();
        void removeFile(guid);
      } else {
        enforceLimit(item);
      }
      changed(item);
    },
    handle(method, params, owner, cancel) {
      if (method === 'Browser.downloadWillBegin') this.begin(params, owner, cancel);
      else if (method === 'Browser.downloadProgress') this.progress(params);
    },
    interrupt() {
      if (!opened || !interruptRunning()) return;
      changed(null);
    },
    list(key) {
      return [...items.values()]
        .filter((item) => keyOf(item) === key)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, LIST_MAX)
        .map(view);
    },
    since(key, startedAt) {
      return [...items.values()].filter((item) => keyOf(item) === key && item.startedAt >= startedAt).map(view);
    },
    async waitForBegin(key, startedAt, timeoutMs) {
      if (this.since(key, startedAt).length > 0) return;
      await new Promise((resolve) => {
        let timer = null;
        const onChange = (item) => { if (item && keyOf(item) === key && item.startedAt >= startedAt) finish(); };
        const finish = () => {
          clearTimeout(timer);
          listeners.delete(onChange);
          resolve();
        };
        timer = setTimeout(finish, timeoutMs);
        listeners.add(onChange);
      });
    },
    async serverPath(key, id) {
      return verifiedFile(ownedBy(key, id));
    },
    async cancel(key, id) {
      const item = ownedBy(key, id);
      if (item.state !== 'in_progress') throw new Error('That download is not running');
      const cancel = cancelers.get(id);
      if (!cancel) throw new Error('That download can no longer be canceled');
      canceling.add(id);
      try {
        await cancel(id);
      } catch (error) {
        canceling.delete(id);
        throw error;
      }
    },
    async remove(key, id) {
      const item = ownedBy(key, id);
      if (item.state === 'in_progress') throw new Error('Cancel the download before removing it');
      items.delete(id);
      await removeFile(id);
      await save();
    },
    async saveToProject(key, id) {
      const item = ownedBy(key, id);
      if (item.state !== 'done') throw new Error('Only a finished download can be saved');
      if (!item.owner) throw new Error('This download belongs to no chat, so it has no project folder');
      const sourcePath = await verifiedFile(item);
      if (!sourcePath) throw new Error('The downloaded file is no longer on the server');
      const project = await fs.realpath(item.owner.directory).catch(() => null);
      if (!project) throw new Error('The chat\'s project folder does not exist');
      const folder = path.join(project, 'downloads');
      await fs.mkdir(folder, { recursive: true });
      const folderStat = await fs.lstat(folder);
      const realFolder = await fs.realpath(folder);
      if (!folderStat.isDirectory() || folderStat.isSymbolicLink() || !insideDirectory(project, realFolder)) {
        throw new Error('The project\'s downloads folder points outside the project');
      }
      const source = await fs.open(sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const sourceStat = await source.stat();
        if (!sourceStat.isFile() || sourceStat.size !== item.totalBytes) throw new Error('The downloaded file changed on the server');
        const [stem, extension] = splitName(item.name);
        for (let attempt = 0; attempt < 1000; attempt += 1) {
          const name = attempt === 0 ? item.name : `${stem} (${attempt})${extension}`;
          const target = path.join(realFolder, name);
          let destination;
          try {
            destination = await fs.open(target, 'wx');
          } catch (error) {
            if (error?.code === 'EEXIST') continue;
            throw new Error(`The file could not be copied (${error?.code ?? error?.message ?? error})`);
          }
          try {
            await pipeline(source.createReadStream({ start: 0, autoClose: false }), destination.createWriteStream());
          } catch (error) {
            await destination.close().catch(() => {});
            await fs.rm(target, { force: true }).catch(() => {});
            throw new Error(`The file could not be copied (${error?.code ?? error?.message ?? error})`);
          }
          item.savedPath = `downloads/${name}`;
          changed(item);
          return { path: item.savedPath };
        }
        throw new Error('The project\'s downloads folder has too many files with this name');
      } finally {
        await source.close().catch(() => {});
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sweep,
    startSweeps() {
      if (closed || sweepTimer || !opened) return;
      void sweep().catch(() => {});
      sweepTimer = setInterval(() => { void sweep().catch(() => {}); }, SWEEP_INTERVAL_MS);
      sweepTimer.unref?.();
    },
    async flush() {
      await save().catch(() => {});
      await saving.catch(() => {});
    },
    finalize({ deadline = Infinity } = {}) {
      finalizing ??= (async () => {
        stopped = true;
        clearInterval(sweepTimer);
        sweepTimer = null;
        const pending = Promise.allSettled([...settling]);
        if (Number.isFinite(deadline)) {
          let timer = null;
          await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - FINAL_FLUSH_RESERVE_MS - Date.now())); })]);
          clearTimeout(timer);
        } else {
          await pending;
        }
        if (opened) interruptRunning();
        await this.flush();
        sealed = true;
      })();
      return finalizing;
    },
    async close(options) {
      if (closed) return;
      await this.finalize(options);
      closed = true;
      if (ownRoot) await fs.rm(ownRoot, { recursive: true, force: true }).catch(() => {});
    },
  };
};

export const connectSharedDownloads = (shared, downloads) => shared.subscribe((event) => {
  if (event.type === 'ready') downloads.startSweeps();
  if (event.type === 'lost') downloads.interrupt();
  if (event.type === 'download') downloads.handle(event.method, event.params, event.owner, (guid) => shared.cancelDownload(guid));
});
