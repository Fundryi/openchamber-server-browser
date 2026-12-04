import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { connectCdp } from './cdp-client.js';
import { adoptChrome, closeChrome, isProcessAlive, launchPersistentChrome } from './persistent-chrome.js';
import { networkGrants, originGrants } from './config.js';
import { applyPermission, applyStoredPermissions } from './permissions.js';
import { PROXY_IDENTITY_HEADER, PROXY_IDENTITY_PATH, createPolicyProxy } from './policy-proxy.js';
import { sweepUploads } from './uploads.js';

const STATE_VERSION = 1;
const SAVE_DELAY_MS = 250;
const RESTORE_POLL_MS = 400;
const RESTORE_WAIT_MS = 5_000;
const RESTART_DELAY_MS = 1_000;
const RESTORE_WINDOW_MS = 10_000;
const SHUTDOWN_DROP_MS = 3_000;
const LOCK_RETRY_MS = 3_000;
const CLOSE_CONFIRM_MS = 5_000;
export const SHUTDOWN_DEADLINE_MS = 4_000;
export const UNLOCK_RESERVE_MS = 1_000;
const STATE_RACE_READ_MS = 2_000;
const PROFILE_SIZE_TTL_MS = 5 * 60_000;
const STARTUP_BLANKS = new Set(['chrome://newtab/', 'chrome://new-tab-page/']);

export const ownerKey = (owner) => (owner ? JSON.stringify([owner.directory, owner.sessionId]) : null);

const validOwner = (owner) => Boolean(owner)
  && typeof owner.directory === 'string' && owner.directory.length > 0
  && typeof owner.sessionId === 'string' && owner.sessionId.length > 0;

const emptyState = () => ({ proxyPort: null, token: null, browser: null, handbacks: {}, closing: [], tabs: [] });

const parseState = (value) => {
  if (value?.version !== STATE_VERSION) throw new Error(`unknown state version ${JSON.stringify(value?.version)}`);
  return {
    proxyPort: Number.isInteger(value.proxyPort) && value.proxyPort > 0 && value.proxyPort < 65_536 ? value.proxyPort : null,
    token: typeof value.token === 'string' && value.token.length > 0 ? value.token : null,
    browser: typeof value.browser === 'string' ? value.browser : null,
    handbacks: Object.fromEntries(Object.entries(value.handbacks ?? {}).filter(([, count]) => Number.isInteger(count) && count >= 0)),
    closing: (Array.isArray(value.closing) ? value.closing : []).filter((id) => typeof id === 'string' && id.length > 0),
    tabs: (Array.isArray(value.tabs) ? value.tabs : [])
      .filter((tab) => typeof tab?.targetId === 'string' && validOwner(tab.owner))
      .map((tab) => ({
        targetId: tab.targetId,
        owner: { directory: tab.owner.directory, sessionId: tab.owner.sessionId },
        agentOpened: tab.agentOpened === true,
        url: typeof tab.url === 'string' ? tab.url : '',
        lastUsed: Number.isFinite(tab.lastUsed) ? tab.lastUsed : 0,
      })),
  };
};

const readState = (statePath) => {
  let text;
  try {
    text = fs.readFileSync(statePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: emptyState(), problem: null };
    return { state: emptyState(), problem: `could not read ${path.basename(statePath)}: ${error?.message ?? error}` };
  }
  try {
    return { state: parseState(JSON.parse(text)), problem: null };
  } catch (error) {
    return { state: emptyState(), problem: `${path.basename(statePath)} was unreadable (${error?.message ?? error})` };
  }
};

const takeMatch = (pending, url) => {
  const candidates = pending.filter((tab) => tab.url === url);
  if (candidates.length === 0 || new Set(candidates.map((tab) => ownerKey(tab.owner))).size > 1) return null;
  pending.splice(pending.indexOf(candidates[0]), 1);
  return candidates[0];
};

export const matchRestoredTabs = (pages, previous) => {
  const pending = [...previous];
  const matched = new Map();
  for (const page of pages) {
    if (page.openerId) continue;
    const prior = takeMatch(pending, page.url);
    if (prior) matched.set(page.targetId, prior);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const page of pages) {
      if (!page.openerId || matched.has(page.targetId) || !matched.has(page.openerId)) continue;
      const owner = matched.get(page.openerId).owner;
      const index = pending.findIndex((tab) => tab.url === page.url && ownerKey(tab.owner) === ownerKey(owner));
      const prior = index >= 0 ? pending.splice(index, 1)[0] : null;
      matched.set(page.targetId, prior ?? { owner, agentOpened: false, lastUsed: 0 });
      changed = true;
    }
  }
  const unmatchedUrls = new Set(pages.filter((page) => !matched.has(page.targetId)).map((page) => page.url));
  return {
    matched,
    missing: pending.filter((tab) => !unmatchedUrls.has(tab.url)),
    unassigned: pending.filter((tab) => unmatchedUrls.has(tab.url)),
  };
};

const directoryBytes = async (directory) => {
  let total = 0;
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries = [];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) total += await fs.promises.stat(full).then((stat) => stat.size, () => 0);
    }
  }
  return total;
};

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const tabLimitMessage = (maxTabs) => `The browser's tab limit (${maxTabs}) is reached; close tabs in this chat or ask the person.`;
const UNKNOWN_HOLDER_MESSAGE = (port) => `The saved browser's proxy port ${port} is in use, and whatever holds it does not answer; this service leaves Chrome, its profile and its state alone. Free the port or stop the other program, then retry.`;
export const ANOTHER_INSTANCE_MESSAGE = 'Another instance of the server browser service is running with this browser profile, so this one leaves Chrome alone. Stop the other instance and retry.';

export const createSharedBrowser = ({
  chromePath = null,
  dataDir,
  allowedOrigins = [],
  allowedNetworks = [],
  configPath = null,
  devServers = null,
  maxTabs = 20,
  launch = launchPersistentChrome,
  now = Date.now,
  lockRetryMs = LOCK_RETRY_MS,
  restoreWindowMs = RESTORE_WINDOW_MS,
  downloadPath = null,
  onLocked = null,
  beforeUnlock = null,
  permissionStore = null,
  policy = null,
} = {}) => {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new Error('The saved browser profile needs OPENCHAMBER_SERVICE_DATA_DIR. Run the service from OpenChamber, or set "profile": "temporary" in config.json.');
  }
  const profileDir = path.join(dataDir, 'chrome-profile');
  const statePath = path.join(dataDir, 'browser-state.json');
  const proxyPolicy = Object.assign(policy ?? {
    grants: [...originGrants(allowedOrigins), ...networkGrants(allowedNetworks)],
    configPath,
    devServerGrants: devServers ? () => devServers.grants() : null,
  }, { identity: null });
  const proxy = createPolicyProxy(proxyPolicy);
  const loaded = readState(statePath);
  const saved = loaded.state;
  let stateProblem = loaded.problem;
  let stateProblemPending = loaded.problem !== null;
  const records = new Map();
  const closing = new Set();
  const listeners = new Set();
  const protectors = new Set();
  const closeWaiters = new Map();
  const deliberate = new Set();
  let restoring = { tabs: [], until: 0 };
  let unreconciled = [...saved.tabs];
  let reopenDelay = null;
  let starting = null;
  let recentDrops = [];
  let browser = null;
  let stopping = false;
  let startPromise = null;
  let closed = false;
  let finished = false;
  let lastError = null;
  let holds = 0;
  let held = [];
  let saveTimer = null;
  let saving = Promise.resolve();
  let exitPoll = null;
  let restartTimer = null;
  let reopenTimer = null;
  let admission = Promise.resolve();
  let profileSize = { bytes: null, at: -Infinity, pending: null };

  const locked = () => proxy.address !== null;

  const emit = (event) => {
    for (const listener of listeners) {
      try { listener(event); } catch {}
    }
  };

  const snapshot = () => ({
    version: STATE_VERSION,
    proxyPort: saved.proxyPort,
    token: saved.token,
    browser: saved.browser,
    handbacks: saved.handbacks,
    closing: saved.closing,
    tabs: ownedEntries().map(({ targetId, owner, agentOpened, url, lastUsed }) => ({
      targetId, owner, agentOpened, url, lastUsed,
    })),
  });

  const ownedEntries = () => {
    const entries = new Map();
    for (const tab of [...unreconciled, ...restoring.tabs]) entries.set(tab.targetId, tab);
    for (const record of records.values()) if (record.owner) entries.set(record.targetId, record);
    return [...entries.values()];
  };

  const settleClosing = () => {
    const pending = new Set(ownedEntries().map((tab) => tab.owner.sessionId));
    const settled = saved.closing.filter((sessionId) => !pending.has(sessionId));
    if (settled.length === 0) return false;
    saved.closing = saved.closing.filter((sessionId) => pending.has(sessionId));
    return true;
  };

  const flush = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!locked() || finished) return Promise.resolve();
    const contents = JSON.stringify(snapshot());
    saving = saving.catch(() => {}).then(async () => {
      await fs.promises.mkdir(dataDir, { recursive: true });
      const temporary = `${statePath}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.promises.writeFile(temporary, contents, { mode: 0o600 });
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.promises.rename(temporary, statePath);
          return;
        } catch (error) {
          if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
            await fs.promises.rm(temporary, { force: true });
            throw error;
          }
          await wait(50);
        }
      }
    });
    return saving;
  };

  const scheduleSave = () => {
    if (saveTimer || closed) return;
    saveTimer = setTimeout(() => { void flush().catch(() => {}); }, SAVE_DELAY_MS);
    saveTimer.unref?.();
  };

  const isUserPage = (info) => info?.type === 'page'
    && info.subtype !== 'prerender'
    && browser !== null
    && info.browserContextId === browser.defaultContextId;

  const register = (info, owner, prior = null) => {
    const record = {
      targetId: info.targetId,
      owner: validOwner(owner) ? { directory: owner.directory, sessionId: owner.sessionId } : null,
      agentOpened: prior?.agentOpened === true,
      url: typeof info.url === 'string' ? info.url : '',
      lastUsed: prior?.lastUsed || now(),
    };
    records.set(info.targetId, record);
    return record;
  };

  const drop = (targetId) => {
    const record = records.get(targetId);
    if (!record) return;
    records.delete(targetId);
    if (record.owner && !deliberate.delete(targetId)) recentDrops.push({ record, at: now() });
    while (recentDrops.length > 0 && now() - recentDrops[0].at > SHUTDOWN_DROP_MS) recentDrops.shift();
    if (record.owner) {
      settleClosing();
      void flush().catch(() => {});
    }
    emit({ type: 'removed', targetId, key: ownerKey(record.owner) });
  };

  const protectedTargets = () => {
    const ids = new Set();
    for (const protector of protectors) {
      try {
        for (const id of protector()) if (id) ids.add(id);
      } catch {}
    }
    return ids;
  };

  const confirmClose = async (targetId) => {
    if (!records.has(targetId)) return;
    const cdp = browser?.cdp;
    if (!cdp?.isOpen) throw new Error('Chrome is not connected, so the tab cannot close now');
    deliberate.add(targetId);
    const gone = new Promise((resolve) => closeWaiters.set(targetId, resolve));
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    await Promise.race([gone, wait(CLOSE_CONFIRM_MS)]);
    closeWaiters.delete(targetId);
    if (records.has(targetId)) {
      deliberate.delete(targetId);
      throw new Error('Chrome did not confirm that the tab closed');
    }
  };

  const evictFor = async (owner, extra, keep = null) => {
    const excess = records.size + extra - maxTabs;
    if (excess <= 0) return true;
    if (!validOwner(owner)) return false;
    const key = ownerKey(owner);
    const guarded = protectedTargets();
    const candidates = [...records.values()]
      .filter((record) => ownerKey(record.owner) === key && record.targetId !== keep && !guarded.has(record.targetId))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    if (candidates.length < excess) return false;
    for (const record of candidates.slice(0, excess)) await confirmClose(record.targetId);
    return true;
  };

  const admit = (operation) => {
    const result = admission.catch(() => {}).then(operation);
    admission = result;
    return result;
  };

  const takeRestored = (url) => {
    if (now() > restoring.until) return null;
    return takeMatch(restoring.tabs, url);
  };

  const created = (info) => {
    if (records.has(info.targetId) || closing.has(info.targetId)) return;
    const opener = info.openerId ? records.get(info.openerId) ?? null : null;
    const restored = opener || info.openerId ? null : takeRestored(info.url);
    const owner = opener?.owner ?? restored?.owner ?? null;
    register(info, owner, restored);
    if (owner) void flush().catch(() => {});
    emit({ type: 'assigned', targetId: info.targetId, key: ownerKey(owner), openerId: info.openerId ?? null, restored: restored !== null, agentOpened: restored?.agentOpened === true });
    if (records.size > maxTabs && owner) void admit(() => evictFor(owner, 0, info.targetId)).catch(() => {});
  };

  const apply = (event) => {
    const info = event.params.targetInfo;
    if (event.method === 'Target.targetCreated' && isUserPage(info)) created(info);
    else if (event.method === 'Target.targetInfoChanged' && info) {
      const record = records.get(info.targetId);
      if (record && typeof info.url === 'string' && record.url !== info.url) {
        record.url = info.url;
        if (record.owner) scheduleSave();
      }
    } else if (event.method === 'Target.targetDestroyed') {
      if (stopping) return;
      closing.delete(event.params.targetId);
      drop(event.params.targetId);
      closeWaiters.get(event.params.targetId)?.();
    }
  };

  const frameIdsOf = async (cdp, targetId) => {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    try {
      const { frameTree } = await cdp.sendSession(sessionId, 'Page.getFrameTree');
      const ids = new Set();
      const pending = [frameTree];
      while (pending.length > 0) {
        const node = pending.pop();
        if (node?.frame?.id) ids.add(node.frame.id);
        pending.push(...(node?.childFrames ?? []));
      }
      return ids;
    } finally {
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };

  const tabOfFrame = async (cdp, frameId, depth = 0) => {
    if (typeof frameId !== 'string' || depth > 8) return null;
    if (records.has(frameId)) return frameId;
    const { targetInfos } = await cdp.send('Target.getTargets');
    const candidates = targetInfos.filter((info) => records.has(info.targetId) || info.type === 'iframe');
    for (const info of candidates) {
      const ids = await frameIdsOf(cdp, info.targetId).catch(() => new Set());
      if (!ids.has(frameId)) continue;
      if (records.has(info.targetId)) return info.targetId;
      if (info.targetId !== frameId) return tabOfFrame(cdp, info.targetId, depth + 1);
    }
    for (const info of targetInfos) {
      if (info.type === 'iframe' && info.targetId === frameId && typeof info.parentFrameId === 'string') {
        return tabOfFrame(cdp, info.parentFrameId, depth + 1);
      }
    }
    return null;
  };

  let downloadQueue = Promise.resolve();
  const forwardDownload = (event) => {
    const cdp = browser?.cdp;
    downloadQueue = downloadQueue.catch(() => {}).then(async () => {
      let owner = null;
      if (event.method === 'Browser.downloadWillBegin' && cdp?.isOpen) {
        const targetId = await tabOfFrame(cdp, event.params?.frameId).catch(() => null);
        owner = targetId ? records.get(targetId)?.owner ?? null : null;
      }
      emit({ type: 'download', method: event.method, params: event.params ?? {}, owner });
    });
  };

  const enableDownloads = async (cdp) => {
    if (!downloadPath) return;
    await fs.promises.mkdir(downloadPath, { recursive: true });
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath, eventsEnabled: true });
  };

  const handleEvent = (event) => {
    if (event.sessionId) return;
    if (event.method === 'Browser.downloadWillBegin' || event.method === 'Browser.downloadProgress') {
      forwardDownload(event);
      return;
    }
    if (holds > 0) held.push(event);
    else apply(event);
  };

  const hold = () => { holds += 1; };
  const release = () => {
    holds -= 1;
    if (holds > 0) return;
    const pending = held;
    held = [];
    for (const event of pending) apply(event);
  };

  const userPages = async (cdp, defaultContextId) => (await cdp.send('Target.getTargets')).targetInfos
    .filter((info) => info.type === 'page' && info.subtype !== 'prerender' && info.browserContextId === defaultContextId);

  const settledPages = async (cdp, defaultContextId) => {
    const deadline = Date.now() + RESTORE_WAIT_MS;
    let previous = null;
    for (;;) {
      const pages = await userPages(cdp, defaultContextId);
      const signature = JSON.stringify(pages.map((info) => [info.targetId, info.url]));
      if (signature === previous || Date.now() > deadline) return pages;
      previous = signature;
      await wait(RESTORE_POLL_MS);
    }
  };

  const closeQuietly = async (cdp, targetId) => {
    closing.add(targetId);
    records.delete(targetId);
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  };

  const reconcile = async (cdp, defaultContextId, { sameBrowser, launched }) => {
    const previous = ownedEntries();
    unreconciled = previous;
    restoring = { tabs: [], until: 0 };
    records.clear();
    const pages = launched ? await settledPages(cdp, defaultContextId) : await userPages(cdp, defaultContextId);
    reopenDelay = null;
    if (sameBrowser) {
      const byId = new Map(previous.map((tab) => [tab.targetId, tab]));
      for (const info of pages) {
        const prior = byId.get(info.targetId);
        register(info, prior?.owner ?? null, prior);
      }
    } else {
      const { matched, missing } = matchRestoredTabs(pages, previous);
      for (const info of pages) register(info, matched.get(info.targetId)?.owner ?? null, matched.get(info.targetId));
      restoring = { tabs: missing.filter((tab) => !saved.closing.includes(tab.owner.sessionId)), until: now() + restoreWindowMs };
      if (restoring.tabs.length > 0) reopenDelay = pages.every((info) => STARTUP_BLANKS.has(info.url)) ? 0 : restoreWindowMs;
    }
    unreconciled = [];
    for (const record of [...records.values()]) {
      if (launched && !record.owner && STARTUP_BLANKS.has(record.url)) await closeQuietly(cdp, record.targetId);
      else if (record.owner && saved.closing.includes(record.owner.sessionId)) {
        deliberate.add(record.targetId);
        await cdp.send('Target.closeTarget', { targetId: record.targetId }).catch(() => {});
      }
    }
    settleClosing();
  };

  const reopenMissing = (current) => admit(async () => {
    if (!current || browser !== current || closed) return;
    for (const tab of [...restoring.tabs]) {
      if (records.size >= maxTabs || !current.cdp.isOpen) break;
      if (!restoring.tabs.includes(tab) || saved.closing.includes(tab.owner.sessionId)) continue;
      hold();
      try {
        const target = await current.cdp.send('Target.createTarget', { url: tab.url || 'about:blank', newWindow: true, background: true });
        register({ targetId: target.targetId, url: tab.url }, tab.owner, tab);
        restoring.tabs = restoring.tabs.filter((candidate) => candidate !== tab);
        await flush();
        emit({ type: 'assigned', targetId: target.targetId, key: ownerKey(tab.owner), openerId: null, restored: true, agentOpened: tab.agentOpened });
      } catch {} finally {
        release();
      }
    }
  });

  const scheduleReopen = () => {
    if (reopenDelay === null) return;
    const current = browser;
    clearTimeout(reopenTimer);
    reopenTimer = setTimeout(() => { void reopenMissing(current).catch(() => {}); }, reopenDelay);
    reopenTimer.unref?.();
    reopenDelay = null;
  };

  const probeHolder = async (port) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}${PROXY_IDENTITY_PATH}`, {
          headers: { [PROXY_IDENTITY_HEADER]: saved.token ?? '' },
          signal: AbortSignal.timeout(2_000),
        });
        await response.body?.cancel().catch(() => {});
        return response.status === 204 ? 'ours' : 'foreign';
      } catch {}
      await wait(300);
    }
    return 'unknown';
  };

  const freePort = () => new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

  const reserveFreshState = async () => {
    if (stateProblemPending) {
      stateProblemPending = false;
      await fs.promises.rename(statePath, `${statePath}.corrupt-${Date.now()}`).catch(() => {});
    }
    const proxyPort = await freePort();
    const token = crypto.randomBytes(24).toString('hex');
    await fs.promises.mkdir(dataDir, { recursive: true });
    try {
      await fs.promises.writeFile(statePath, JSON.stringify({ ...snapshot(), proxyPort, token }), { flag: 'wx', mode: 0o600 });
      saved.proxyPort = proxyPort;
      saved.token = token;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const readDeadline = Date.now() + STATE_RACE_READ_MS;
      let winner = readState(statePath);
      while ((winner.problem || !winner.state.proxyPort) && Date.now() < readDeadline) {
        await wait(50);
        winner = readState(statePath);
      }
      if (winner.problem) throw new Error(`Another start wrote ${path.basename(statePath)} at the same time and it cannot be read yet; retry`);
      if (winner.state.proxyPort) {
        Object.assign(saved, winner.state);
        unreconciled = [...saved.tabs];
      } else {
        saved.proxyPort = proxyPort;
        saved.token ??= token;
      }
    }
  };

  const acquireLock = async () => {
    if (locked()) return;
    if (!saved.proxyPort) await reserveFreshState();
    proxyPolicy.identity = saved.token;
    const deadline = Date.now() + lockRetryMs;
    for (;;) {
      try {
        await proxy.listen(saved.proxyPort);
        break;
      } catch (error) {
        if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') throw error;
      }
      if (Date.now() >= deadline) {
        const holder = await probeHolder(saved.proxyPort);
        if (holder === 'ours') throw new Error(ANOTHER_INSTANCE_MESSAGE);
        if (holder === 'unknown') throw new Error(UNKNOWN_HOLDER_MESSAGE(saved.proxyPort));
        await proxy.listen(0);
        break;
      }
      await wait(200);
    }
    if (stateProblemPending) {
      stateProblemPending = false;
      await fs.promises.rename(statePath, `${statePath}.corrupt-${Date.now()}`).catch(() => {});
    }
    saved.proxyPort = Number(proxy.address.split(':').pop());
    saved.token ??= crypto.randomBytes(24).toString('hex');
    proxyPolicy.identity = saved.token;
    await flush();
    await sweepUploads(dataDir).catch(() => {});
  };

  const lost = (current) => {
    if (browser !== current) return;
    clearInterval(exitPoll);
    exitPoll = null;
    browser = null;
    current.cdp.close();
    for (const { record, at } of recentDrops) {
      if (now() - at <= SHUTDOWN_DROP_MS && !records.has(record.targetId)) records.set(record.targetId, record);
    }
    recentDrops = [];
    void flush().catch(() => {});
    emit({ type: 'lost' });
    if (closed || current.stopping) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void ensure().catch(() => {});
    }, RESTART_DELAY_MS);
    restartTimer.unref?.();
  };

  const start = async () => {
    await acquireLock();
    await onLocked?.();
    if (closed) throw new Error('The browser is shutting down');
    const proxyServer = `http://${proxy.address}`;
    const adopted = await adoptChrome({ profileDir, proxyServer });
    if (closed) throw new Error('The browser is shutting down');
    const live = adopted ?? await launch({ chromePath, profileDir, proxyServer });
    starting = { ...live, profileDir };
    if (closed) throw new Error('The browser is shutting down');
    const cdp = await connectCdp(live.endpoint);
    try {
      const { defaultBrowserContextId } = await cdp.send('Target.getBrowserContexts');
      if (typeof defaultBrowserContextId !== 'string') throw new Error('This Chrome does not report its default browser context; update Chrome');
      const wsPath = new URL(live.endpoint).pathname;
      const current = { endpoint: live.endpoint, pid: live.pid, wsPath, defaultContextId: defaultBrowserContextId, cdp, profileDir, stopping: false };
      hold();
      try {
        browser = current;
        stopping = false;
        cdp.onEvent(handleEvent);
        await cdp.send('Target.setDiscoverTargets', { discover: true });
        await enableDownloads(cdp);
        await reconcile(cdp, defaultBrowserContextId, { sameBrowser: saved.browser === wsPath, launched: !adopted });
        if (permissionStore) await applyStoredPermissions(cdp, permissionStore);
      } finally {
        release();
      }
      if (closed) throw new Error('The browser is shutting down');
      cdp.onClose(() => lost(current));
      exitPoll = setInterval(() => {
        if (!isProcessAlive(current.pid)) lost(current);
      }, 1_000);
      exitPoll.unref?.();
      saved.browser = wsPath;
      await flush();
      lastError = null;
      starting = null;
      current.ready = true;
      emit({ type: 'ready' });
      scheduleReopen();
      return current;
    } catch (error) {
      if (browser?.cdp === cdp) browser = null;
      cdp.close();
      throw error;
    }
  };

  const ensure = () => {
    if (closed) return Promise.reject(new Error('The browser is shutting down'));
    if (browser?.ready && browser.cdp.isOpen) return Promise.resolve(browser);
    startPromise ??= start()
      .catch((error) => {
        lastError = error;
        throw error;
      })
      .finally(() => { startPromise = null; });
    return startPromise;
  };

  const stopCurrent = async (timeoutMs) => {
    await startPromise?.catch(() => {});
    const current = browser;
    if (!current) return;
    current.stopping = true;
    stopping = true;
    await flush().catch(() => {});
    await closeChrome(current, timeoutMs);
    lost(current);
  };

  const stopApplyingPermissions = permissionStore?.onApply(async (decision) => {
    if (!browser?.cdp.isOpen) return false;
    await applyPermission(browser.cdp, decision);
    return true;
  }) ?? (() => {});

  const ownerTabs = (predicate) => [...records.values()].filter((record) => record.owner && predicate(record.owner));

  return {
    profileDir,
    statePath,
    get pid() {
      return browser?.pid ?? null;
    },
    get identity() {
      return saved.token;
    },
    recentDenials: () => proxy.recentDenials(),
    onDenial: (listener) => proxy.onDenial(listener),
    get ready() {
      return browser?.ready === true;
    },
    async ensure() {
      const current = await ensure();
      return { endpoint: current.endpoint, pid: current.pid, defaultContextId: current.defaultContextId, proxyAddress: proxy.address };
    },
    owners() {
      const counts = new Map();
      let unassigned = 0;
      for (const record of records.values()) {
        if (!record.owner) {
          unassigned += 1;
          continue;
        }
        const key = ownerKey(record.owner);
        const entry = counts.get(key) ?? { directory: record.owner.directory, sessionId: record.owner.sessionId, tabs: 0 };
        entry.tabs += 1;
        counts.set(key, entry);
      }
      return { owners: [...counts.values()], unassigned };
    },
    owns(key) {
      return [...records.values()].some((record) => ownerKey(record.owner) === key)
        || (!browser && saved.tabs.some((tab) => ownerKey(tab.owner) === key));
    },
    targetsOf(key) {
      return [...records.values()]
        .filter((record) => ownerKey(record.owner) === key)
        .sort((a, b) => a.lastUsed - b.lastUsed)
        .map(({ targetId, agentOpened }) => ({ targetId, agentOpened }));
    },
    createTarget(owner, { background = false } = {}) {
      return admit(async () => {
        const current = await ensure();
        if (!await evictFor(owner, 1)) throw new Error(tabLimitMessage(maxTabs));
        hold();
        try {
          const target = await current.cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true, background });
          if (typeof target.targetId !== 'string') throw new Error('Chrome returned no page target id');
          register({ targetId: target.targetId, url: 'about:blank' }, owner);
          if (validOwner(owner)) await flush();
          return target.targetId;
        } finally {
          release();
        }
      });
    },
    touch(targetId) {
      const record = records.get(targetId);
      if (!record) return;
      record.lastUsed = now();
      if (record.owner) scheduleSave();
    },
    markAgentOpened(targetId) {
      const record = records.get(targetId);
      if (!record || record.agentOpened) return;
      record.agentOpened = true;
      if (record.owner) void flush().catch(() => {});
    },
    closeOwnerTabs(key) {
      return admit(async () => {
        const targets = [...records.values()].filter((record) => ownerKey(record.owner) === key);
        await Promise.all(targets.map((record) => confirmClose(record.targetId)));
      });
    },
    async closeSession(sessionId) {
      await ensure().catch(() => {});
      if (!locked()) throw new Error(lastError?.message ?? 'The browser is not available');
      return admit(async () => {
        if (!saved.closing.includes(sessionId)) saved.closing = [...saved.closing, sessionId];
        restoring.tabs = restoring.tabs.filter((tab) => tab.owner.sessionId !== sessionId);
        await flush();
        if (browser) {
          await Promise.all(ownerTabs((owner) => owner.sessionId === sessionId).map((record) => confirmClose(record.targetId)));
        }
        if (settleClosing()) await flush();
      });
    },
    handbacks(key) {
      return saved.handbacks[key] ?? 0;
    },
    async addHandback(key) {
      saved.handbacks = { ...saved.handbacks, [key]: (saved.handbacks[key] ?? 0) + 1 };
      await flush();
    },
    async cancelDownload(guid) {
      if (!browser?.cdp.isOpen) throw new Error('Chrome is not connected, so the download cannot be canceled now');
      await browser.cdp.send('Browser.cancelDownload', { guid });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    protect(protector) {
      protectors.add(protector);
      return () => protectors.delete(protector);
    },
    status() {
      if (Date.now() - profileSize.at > PROFILE_SIZE_TTL_MS && !profileSize.pending) {
        profileSize.pending = directoryBytes(profileDir).then((bytes) => {
          profileSize = { bytes, at: Date.now(), pending: null };
        }, () => { profileSize.pending = null; });
      }
      const error = [lastError?.message, stateProblem ? `Started fresh: ${stateProblem}, kept aside` : null].filter(Boolean).join(' · ') || null;
      return { pid: browser?.pid ?? null, tabs: records.size, maxTabs, profileBytes: profileSize.bytes, error };
    },
    stopBrowser() {
      return stopCurrent(15_000);
    },
    async close({ stopBrowser = true, deadline = Date.now() + SHUTDOWN_DEADLINE_MS } = {}) {
      if (closed) return;
      closed = true;
      stopApplyingPermissions();
      const closeStarted = Date.now();
      const left = () => Math.max(0, deadline - UNLOCK_RESERVE_MS - Date.now());
      clearTimeout(restartTimer);
      clearTimeout(reopenTimer);
      let failure = null;
      if (startPromise) await Promise.race([startPromise.catch(() => {}), wait(left())]);
      if (stopBrowser) {
        const current = browser ?? starting;
        if (startPromise && !current) {
          failure = new Error('Chrome was still starting when the service stopped, so its stop could not be confirmed');
        } else if (current) {
          current.stopping = true;
          stopping = true;
          await flush().catch(() => {});
          if (!await closeChrome(current, left())) {
            failure = new Error(`Chrome (PID ${current.pid}) did not confirm that it stopped within ${Math.round((deadline - UNLOCK_RESERVE_MS - closeStarted) / 100) / 10} s`);
          }
        }
      }
      clearInterval(exitPoll);
      await flush().catch(() => {});
      finished = true;
      browser?.cdp.close();
      browser = null;
      if (locked()) await Promise.resolve().then(() => beforeUnlock?.({ deadline })).catch(() => {});
      await proxy.close();
      if (failure) throw failure;
    },
  };
};
