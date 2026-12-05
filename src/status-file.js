import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STATUS_DEBOUNCE_MS = 1_000;
export const STATUS_INTERVAL_MS = 60_000;

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const writeFileAtomic = async (filePath, contents) => {
  const temporary = `${filePath}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(temporary, contents, { mode: 0o600 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rename(temporary, filePath);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
        await fs.promises.rm(temporary, { force: true });
        throw error;
      }
      await wait(50);
    }
  }
};

export const packageVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? null;
  } catch {
    return null;
  }
};

export const collectStatus = async ({
  shared,
  sources = {},
  version = null,
  service,
  readMemory = null,
  now = Date.now,
}) => {
  const chrome = shared.chromeStatus();
  const { owners, unassigned } = shared.owners();
  let pssBytes = null;
  if (chrome.pid && readMemory) {
    try {
      pssBytes = (await readMemory([chrome.pid]))?.get(chrome.pid) ?? null;
    } catch {}
  }
  const safe = (source, fallback) => {
    try {
      return source ? source() ?? fallback : fallback;
    } catch {
      return fallback;
    }
  };
  return {
    version,
    updatedAt: new Date(now()).toISOString(),
    service,
    chrome: {
      pid: chrome.pid,
      cdpUrl: chrome.cdpUrl ?? null,
      version: chrome.version,
      binary: chrome.binary,
      startedAt: chrome.startedAt,
      previousExitType: chrome.previousExitType ?? null,
      state: chrome.state,
    },
    lastLaunchError: chrome.lastLaunchError,
    config: safe(sources.config, null),
    recentDenials: safe(sources.denials, []),
    viewer: safe(sources.viewer, null),
    tabs: {
      total: owners.reduce((sum, owner) => sum + owner.tabs, 0) + unassigned,
      maxTabs: shared.maxTabs ?? null,
      byChat: owners.map(({ directory, sessionId, tabs, frozen = 0, sleeping = 0 }) => ({ directory, sessionId, tabs, frozen, sleeping })),
      unassigned,
    },
    memory: { pssBytes },
    upgrade: chrome.upgrade,
  };
};

export const createStatusFile = ({
  dataDir,
  collect,
  debounceMs = STATUS_DEBOUNCE_MS,
  intervalMs = STATUS_INTERVAL_MS,
}) => {
  const filePath = path.join(dataDir, 'status.json');
  let timer = null;
  let interval = null;
  let opened = false;
  let closed = false;
  let writing = Promise.resolve();

  const write = () => {
    clearTimeout(timer);
    timer = null;
    writing = writing.catch(() => {}).then(async () => {
      const contents = `${JSON.stringify(await collect(), null, 2)}\n`;
      await fs.promises.mkdir(dataDir, { recursive: true });
      await writeFileAtomic(filePath, contents);
    });
    return writing;
  };

  return {
    filePath,
    open() {
      if (opened || closed) return;
      opened = true;
      void write().catch(() => {});
      interval = setInterval(() => { void write().catch(() => {}); }, intervalMs);
      interval.unref?.();
    },
    changed() {
      if (!opened || closed || timer) return;
      timer = setTimeout(() => { void write().catch(() => {}); }, debounceMs);
      timer.unref?.();
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(interval);
      clearTimeout(timer);
      timer = null;
      if (opened) await write().catch(() => {});
    },
  };
};
