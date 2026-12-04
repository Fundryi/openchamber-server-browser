import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES, UPLOAD_MAX_FILES, UPLOAD_NAME_MAX, UPLOAD_STAGED_FILES_MAX } from './upload-limits.js';

const UPLOAD_LIFETIME_MS = 60 * 60 * 1000;
const NAME_BYTES_MAX = 200;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i;

const truncateBytes = (text, budget) => {
  let result = '';
  let used = 0;
  for (const character of text) {
    used += Buffer.byteLength(character);
    if (used > budget) break;
    result += character;
  }
  return result;
};

const trimTrailing = (text) => text.replace(/[ .]+$/, '');

export const safeFileName = (name) => {
  const base = String(name).toWellFormed().split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_');
  let result = trimTrailing(truncateBytes(base, NAME_BYTES_MAX));
  if (WINDOWS_RESERVED.test(result)) result = trimTrailing(truncateBytes(`_${result}`, NAME_BYTES_MAX));
  return result || 'file';
};

const megabytes = (bytes) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;

const gone = () => new Error('That upload is no longer open');

const RETRYABLE_REMOVAL = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

const removeDirectory = async (rm, directory) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(directory, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (!RETRYABLE_REMOVAL.has(error?.code) || attempt >= 5) return false;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
};

const writeAll = async (filePath, bytes, position) => {
  const handle = await fs.open(filePath, 'r+');
  try {
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, position + written);
      if (bytesWritten <= 0) throw new Error('The upload could not be saved');
      written += bytesWritten;
    }
  } finally {
    await handle.close();
  }
};

export const sweepUploads = async (dataDir) => {
  const root = path.join(dataDir, 'uploads');
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat?.isDirectory()) return;
  for (const entry of await fs.readdir(root)) {
    const entryPath = path.join(root, entry);
    const entryStat = await fs.lstat(entryPath).catch(() => null);
    if (!entryStat?.isDirectory()) continue;
    await fs.rm(entryPath, { recursive: true, force: true }).catch(() => {});
  }
};

const validFiles = (files) => Array.isArray(files) && files.length > 0 && files.length <= UPLOAD_MAX_FILES
  && files.every((file) => typeof file?.name === 'string' && file.name.length > 0 && file.name.length <= UPLOAD_NAME_MAX
    && Number.isSafeInteger(file.size) && file.size >= 0);

export const createUploads = ({
  dataDir = null,
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  totalBytes = maxBytes * 4,
  totalFiles = UPLOAD_STAGED_FILES_MAX,
  rm = fs.rm,
} = {}) => {
  const uploads = new Map();
  const undeleted = new Set();
  let staged = 0;
  let stagedFiles = 0;
  let rootPromise = null;
  let ownRoot = null;
  let closed = false;

  const root = () => {
    rootPromise ??= dataDir
      ? fs.mkdir(path.join(dataDir, 'uploads'), { recursive: true }).then(() => path.join(dataDir, 'uploads'))
      : fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-server-browser-uploads-')).then((directory) => { ownRoot = directory; return directory; });
    return rootPromise;
  };

  const remove = (upload, force = false) => {
    if (upload.removal) return upload.removal;
    if (closed && !force) return Promise.resolve();
    upload.removed = true;
    uploads.delete(upload.id);
    clearTimeout(upload.timer);
    upload.removal = (async () => {
      await upload.ready.catch(() => {});
      await Promise.allSettled(upload.writes);
      if (upload.directory && !(await removeDirectory(rm, upload.directory))) {
        undeleted.add(upload.directory);
        return;
      }
      staged -= upload.bytes;
      stagedFiles -= upload.fileCount;
    })();
    return upload.removal;
  };

  const removeWhere = (predicate) => Promise.all([...uploads.values()].filter(predicate).map(remove));

  const find = async (id) => {
    const upload = uploads.get(id);
    if (!upload) throw gone();
    await upload.ready;
    if (upload.removed) throw gone();
    return upload;
  };

  const initialize = async (upload, files) => {
    const directory = path.join(await root(), upload.id);
    upload.directory = directory;
    for (const [index, file] of files.entries()) {
      if (upload.removed) throw gone();
      const folder = path.join(directory, String(index));
      await fs.mkdir(folder, { recursive: true });
      const filePath = path.join(folder, safeFileName(file.name));
      await fs.writeFile(filePath, '');
      upload.files.push({ path: filePath, size: file.size, received: new Set(), receivedBytes: 0 });
    }
    if (upload.removed) throw gone();
  };

  return {
    setMaxBytes(value) {
      maxBytes = value;
      totalBytes = value * 4;
    },
    get stagedBytes() {
      return staged;
    },
    get stagedFiles() {
      return stagedFiles;
    },
    get undeleted() {
      return [...undeleted];
    },
    get(id) {
      const upload = uploads.get(id);
      return upload ? { owner: upload.owner, tabId: upload.tabId, chooserId: upload.chooserId, binding: upload.binding } : null;
    },
    start({ owner, tabId, chooserId, binding = null }, files) {
      if (closed) return Promise.reject(new Error('The browser is closing'));
      if (!validFiles(files)) return Promise.reject(new Error(`Send from 1 to ${UPLOAD_MAX_FILES} files, each with a name and a size in bytes`));
      const bytes = files.reduce((sum, file) => sum + file.size, 0);
      if (bytes > maxBytes) return Promise.reject(new Error(`The files are ${megabytes(bytes)}; the browser takes at most ${megabytes(maxBytes)} per upload`));
      for (const upload of uploads.values()) if (upload.chooserId === chooserId && !upload.finished) void remove(upload);
      if (staged + bytes > totalBytes || stagedFiles + files.length > totalFiles) {
        return Promise.reject(new Error(`Uploads already waiting in the browser take ${megabytes(staged)} of ${megabytes(totalBytes)} and ${stagedFiles} of ${totalFiles} files; finish or cancel them first`));
      }
      staged += bytes;
      stagedFiles += files.length;
      const upload = {
        id: crypto.randomUUID(), owner, tabId, chooserId, binding, bytes, fileCount: files.length,
        directory: null, files: [], writes: new Set(), finished: false, removed: false, removal: null, timer: null,
      };
      uploads.set(upload.id, upload);
      upload.timer = setTimeout(() => void remove(upload), UPLOAD_LIFETIME_MS);
      upload.timer.unref?.();
      upload.ready = initialize(upload, files);
      return upload.ready.then(() => upload.id, async (error) => {
        await remove(upload);
        throw error;
      });
    },
    async chunk(id, fileIndex, offset, bytes) {
      const upload = await find(id);
      if (upload.finished) throw new Error('That upload is already finished');
      const file = Number.isInteger(fileIndex) ? upload.files[fileIndex] : undefined;
      if (!file) throw new Error('That upload has no such file');
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= file.size || offset % UPLOAD_CHUNK_BYTES !== 0) {
        throw new Error('The chunk offset does not fit the file');
      }
      if (bytes.length !== Math.min(UPLOAD_CHUNK_BYTES, file.size - offset)) throw new Error('The chunk has the wrong length');
      if (file.received.has(offset)) throw new Error('That chunk was already sent');
      if (upload.removed) throw gone();
      file.received.add(offset);
      const write = writeAll(file.path, bytes, offset);
      upload.writes.add(write);
      try {
        await write;
      } catch (error) {
        file.received.delete(offset);
        throw upload.removed ? gone() : error;
      } finally {
        upload.writes.delete(write);
      }
      if (upload.removed) throw gone();
      file.receivedBytes += bytes.length;
    },
    async finish(id) {
      const upload = await find(id);
      if (upload.removed) throw gone();
      if (upload.finished) throw new Error('That upload is already finished');
      if (upload.files.some((file) => file.receivedBytes !== file.size)) throw new Error('Some of the file has not arrived yet');
      upload.finished = true;
      return upload.files.map((file) => file.path);
    },
    discard(id) {
      const upload = uploads.get(id);
      return upload ? remove(upload) : Promise.resolve();
    },
    async cancel(id) {
      const upload = uploads.get(id);
      if (!upload) throw gone();
      if (upload.finished) throw new Error('That upload is already finished');
      await remove(upload);
    },
    discardUnfinished({ owner, tabId, chooserId }) {
      return removeWhere((upload) => !upload.finished && upload.owner === owner
        && (tabId === undefined || upload.tabId === tabId) && (chooserId === undefined || upload.chooserId === chooserId));
    },
    release(owner, tabId) {
      return removeWhere((upload) => upload.owner === owner && (tabId === undefined || upload.tabId === tabId));
    },
    stop() {
      closed = true;
    },
    async close({ timeoutMs = Infinity } = {}) {
      closed = true;
      const cleanup = (async () => {
        await Promise.all([...uploads.values()].map((upload) => remove(upload, true)));
        await rootPromise?.catch(() => {});
        if (ownRoot) await removeDirectory(rm, ownRoot);
      })();
      if (timeoutMs === Infinity) return cleanup;
      let timer;
      await Promise.race([cleanup, new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); })]);
      clearTimeout(timer);
    },
  };
};
