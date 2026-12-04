import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STORE_VERSION = 1;

export const PERMISSIONS = Object.freeze([
  { name: 'notifications', label: 'Notifications', grants: [{ descriptor: { name: 'notifications' } }] },
  { name: 'geolocation', label: 'Location', grants: [{ descriptor: { name: 'geolocation' } }] },
  { name: 'camera', label: 'Camera', grants: [{ descriptor: { name: 'camera' } }] },
  { name: 'microphone', label: 'Microphone', grants: [{ descriptor: { name: 'microphone' } }] },
  {
    name: 'clipboard',
    label: 'Clipboard',
    grants: [
      { descriptor: { name: 'clipboard-read', allowWithoutSanitization: false } },
      { descriptor: { name: 'clipboard-write', allowWithoutSanitization: false }, ask: 'granted' },
    ],
  },
].map((permission) => Object.freeze(permission)));

const byName = new Map(PERMISSIONS.map((permission) => [permission.name, permission]));
const SETTINGS = new Set(['ask', 'allow', 'block']);

export const isPermissionName = (value) => typeof value === 'string' && byName.has(value);
export const isPermissionSetting = (value) => typeof value === 'string' && SETTINGS.has(value);
export const permissionLabel = (name) => byName.get(name)?.label ?? name;

export const normalizeOrigin = (value) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  return url.origin;
};

export const pageOrigin = (address) => {
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
};

export const parsePermissionDefaults = (value) => {
  if (value === undefined) return Object.freeze({});
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('config.permissions must be an object of origins, each with a list of permissions to allow');
  }
  const defaults = {};
  for (const [key, names] of Object.entries(value)) {
    const origin = normalizeOrigin(key);
    if (!origin) throw new Error(`config.permissions key ${JSON.stringify(key)} must be an http(s) origin without credentials, path, query, or hash`);
    if (!Array.isArray(names) || !names.every(isPermissionName)) {
      throw new Error(`config.permissions[${JSON.stringify(key)}] must list permissions from: ${PERMISSIONS.map(({ name }) => name).join(', ')}`);
    }
    defaults[origin] = Object.freeze([...new Set([...(defaults[origin] ?? []), ...names])]);
  }
  return Object.freeze(defaults);
};

const chromeSettings = (name, setting) => byName.get(name).grants.map(({ descriptor, ask = 'prompt' }) => ({
  permission: descriptor,
  setting: setting === 'allow' ? 'granted' : setting === 'block' ? 'denied' : ask,
}));

export const applyPermission = async (cdp, { origin, name, setting }, browserContextId = null) => {
  for (const params of chromeSettings(name, setting)) {
    await cdp.send('Browser.setPermission', { ...params, origin, ...(browserContextId ? { browserContextId } : {}) });
  }
};

export const applyStoredPermissions = (cdp, store, browserContextId = null) => store.exclusive(async () => {
  for (const decision of store.decisions().filter(({ setting }) => setting !== 'ask')) {
    const applied = await applyPermission(cdp, decision, browserContextId).then(() => true, () => false);
    store.markApplied(decision.origin, decision.name, applied);
  }
});

const readStore = (filePath) => {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (value?.version !== STORE_VERSION || typeof value.origins !== 'object' || value.origins === null) return new Map();
    const decisions = new Map();
    for (const [key, entries] of Object.entries(value.origins)) {
      const origin = normalizeOrigin(key);
      if (!origin || typeof entries !== 'object' || entries === null) continue;
      const own = new Map(Object.entries(entries).filter(([name, setting]) => isPermissionName(name) && isPermissionSetting(setting)));
      if (own.size > 0) decisions.set(origin, own);
    }
    return decisions;
  } catch {
    return new Map();
  }
};

const writeAtomically = async (filePath, contents) => {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
};

export const PERMISSIONS_NOT_READY = 'The browser is starting or another instance owns it';

export const createPermissionStore = ({ filePath = null, defaults = {}, deferred = false } = {}) => {
  let decisions = new Map();
  let opened = false;
  const open = () => {
    if (opened) return;
    opened = true;
    decisions = filePath ? readStore(filePath) : new Map();
  };
  if (!deferred) open();
  const requireOpen = () => {
    if (!opened) throw Object.assign(new Error(PERMISSIONS_NOT_READY), { code: 'NOT_READY' });
  };
  const unapplied = new Set();
  const appliers = new Set();
  let queue = Promise.resolve();
  const keyOf = (origin, name) => `${origin} ${name}`;
  const hasDefault = (origin, name) => defaults[origin]?.includes(name) === true;
  const settingIn = (map, origin, name) => map.get(origin)?.get(name) ?? (hasDefault(origin, name) ? 'allow' : 'ask');
  const setting = (origin, name) => settingIn(decisions, origin, name);
  const changed = (origin, name, value) => {
    const next = new Map(Array.from(decisions, ([key, own]) => [key, new Map(own)]));
    const own = next.get(origin) ?? new Map();
    if (value === 'ask' && !hasDefault(origin, name)) own.delete(name);
    else own.set(name, value);
    if (own.size > 0) next.set(origin, own);
    else next.delete(origin);
    return next;
  };
  const write = (map) => (filePath
    ? writeAtomically(filePath, JSON.stringify({
      version: STORE_VERSION,
      origins: Object.fromEntries(Array.from(map, ([origin, own]) => [origin, Object.fromEntries(own)])),
    }))
    : Promise.resolve());
  const applyEverywhere = async (decision) => {
    let applied = true;
    for (const applier of [...appliers]) {
      if (await applier(decision) !== true) applied = false;
    }
    return applied;
  };
  const markApplied = (origin, name, applied) => {
    if (applied) unapplied.delete(keyOf(origin, name));
    else unapplied.add(keyOf(origin, name));
  };
  const failure = (code, message) => Object.assign(new Error(message), { code });
  const update = async (origin, name, value) => {
    const previous = setting(origin, name);
    const next = changed(origin, name, value);
    let applied;
    try {
      applied = await applyEverywhere({ origin, name, setting: value });
    } catch (error) {
      const undo = await applyEverywhere({ origin, name, setting: previous }).then(() => null, (undoError) => undoError);
      if (undo) markApplied(origin, name, false);
      throw failure('CHROME_REFUSED', `Chrome refused the change, so nothing was saved: ${error?.message ?? error}${undo ? `; putting Chrome back also failed: ${undo.message ?? undo}` : ''}`);
    }
    try {
      await write(next);
    } catch (error) {
      const undo = applied ? await applyEverywhere({ origin, name, setting: previous }).then(() => null, (undoError) => undoError) : null;
      if (undo) markApplied(origin, name, false);
      throw failure('SAVE_FAILED', `The change could not be saved (${error?.message ?? error}), ${!applied ? 'so nothing changed' : undo ? `and putting Chrome back failed: ${undo.message ?? undo}` : 'so Chrome was put back'}`);
    }
    decisions = next;
    markApplied(origin, name, applied);
    return applied;
  };
  return {
    get opened() {
      return opened;
    },
    open,
    setting,
    view(origin) {
      requireOpen();
      return {
        origin,
        items: PERMISSIONS.map(({ name, label }) => ({ name, label, setting: setting(origin, name), applied: !unapplied.has(keyOf(origin, name)) })),
      };
    },
    decisions() {
      if (!opened) return [];
      const origins = new Set([...Object.keys(defaults), ...decisions.keys()]);
      return [...origins].flatMap((origin) => PERMISSIONS.map(({ name }) => ({ origin, name, setting: setting(origin, name) })));
    },
    markApplied,
    exclusive(task) {
      const run = queue.catch(() => {}).then(task);
      queue = run;
      return run;
    },
    set(origin, name, value, check = null) {
      requireOpen();
      return this.exclusive(() => {
        check?.();
        return update(origin, name, value);
      });
    },
    setDefaults(next) {
      return this.exclusive(async () => {
        const before = new Map(this.decisions().map(({ origin, name, setting: value }) => [keyOf(origin, name), value]));
        defaults = next;
        if (!opened) return;
        const after = this.decisions();
        const keys = new Set(after.map(({ origin, name }) => keyOf(origin, name)));
        const removed = [...before].filter(([key]) => !keys.has(key)).map(([key]) => {
          const [origin, name] = key.split(' ');
          return { origin, name, setting: setting(origin, name) };
        });
        for (const decision of [...after, ...removed]) {
          if (before.get(keyOf(decision.origin, decision.name)) === decision.setting) continue;
          markApplied(decision.origin, decision.name, await applyEverywhere(decision).catch(() => false));
        }
      });
    },
    onApply(applier) {
      appliers.add(applier);
      return () => appliers.delete(applier);
    },
  };
};
