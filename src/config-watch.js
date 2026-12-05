import fs from 'node:fs';
import path from 'node:path';
import { extensionRootFrom, loadConfig, networkGrants, originGrants, parseConfig } from './config.js';
import { createDevServerScanner } from './dev-servers.js';

const POLL_MS = 1_000;
const DEBOUNCE_MS = 300;

const errorText = (error) => (error instanceof Error ? error.message : String(error));

export const createLivePolicy = ({ createScanner = createDevServerScanner, now = Date.now } = {}) => {
  const policy = { grants: [], configPath: null, devServerGrants: null, grantsChangedAt: null };
  let allowlist = null;
  let scanner = null;
  return {
    policy,
    apply(config) {
      if (config.discoverDevServers && !scanner) scanner = createScanner();
      if (!config.discoverDevServers) scanner = null;
      const current = scanner;
      const nextAllowlist = JSON.stringify([config.allowedOrigins, config.allowedNetworks, config.discoverDevServers]);
      if (allowlist !== null && nextAllowlist !== allowlist) policy.grantsChangedAt = now();
      allowlist = nextAllowlist;
      policy.grants = [...originGrants(config.allowedOrigins), ...networkGrants(config.allowedNetworks)];
      policy.configPath = config.configPath;
      policy.devServerGrants = current ? () => current.grants() : null;
    },
  };
};

export const createConfigWatcher = ({
  entryUrl,
  dataDir = null,
  configPath = null,
  log = () => {},
  pollMs = POLL_MS,
  debounceMs = DEBOUNCE_MS,
  now = Date.now,
} = {}) => {
  const extensionPath = configPath ?? path.join(extensionRootFrom(entryUrl), 'config.json');
  const dataPath = !configPath && dataDir ? path.join(dataDir, 'config.json') : null;
  const candidates = [dataPath, extensionPath].filter(Boolean);
  const pick = () => (dataPath && (fs.existsSync(dataPath) || !fs.existsSync(extensionPath)) ? dataPath : extensionPath);
  const listeners = new Set();
  const errorListeners = new Set();
  let current = null;
  let startupProfile = null;
  let startupProfileDir;
  let state = null;
  let timer = null;
  let closed = false;

  const notify = (set, ...values) => {
    for (const listener of [...set]) {
      try {
        listener(...values);
      } catch {}
    }
  };

  const restartNeeded = () => [
    ...(current.profile !== startupProfile ? ['profile'] : []),
    ...(current.profileDir !== startupProfileDir ? ['profileDir'] : []),
  ];

  const describeConfig = (config) => `${config.allowedOrigins.length} allowed origins, ${config.allowedNetworks.length} allowed networks${config.discoverDevServers ? ', dev servers discovered' : ''}`;

  const load = () => {
    const filePath = pick();
    let next;
    try {
      next = loadConfig({ configPath: filePath });
    } catch (error) {
      const message = errorText(error);
      if (!current) {
        current = Object.freeze({ ...parseConfig({}), configPath: filePath });
        startupProfile = current.profile;
        startupProfileDir = current.profileDir;
      }
      const repeated = state?.valid === false && state.error === message;
      state = { ...state, path: filePath, valid: false, error: message };
      if (!repeated) {
        log(`config: refused ${filePath}: ${message}; keeping the last good config`);
        notify(errorListeners, error);
      }
      return;
    }
    const previous = current;
    const wasValid = state?.valid === true;
    current = next;
    startupProfile ??= next.profile;
    if (startupProfileDir === undefined) startupProfileDir = next.profileDir;
    state = { path: filePath, loadedAt: now(), valid: true, error: null };
    if (!previous) {
      log(`config: loaded ${filePath} (${describeConfig(next)})`);
      return;
    }
    if (!wasValid) notify(errorListeners, null);
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    log(`config: reloaded ${filePath} (${describeConfig(next)})`);
    notify(listeners, next, previous);
  };

  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(load, debounceMs);
    timer.unref?.();
  };

  load();
  for (const candidate of candidates) fs.watchFile(candidate, { interval: pollMs, persistent: false }, schedule);

  return {
    get config() {
      return current;
    },
    state() {
      return {
        path: state.path,
        loadedAt: state.loadedAt ?? null,
        valid: state.valid,
        error: state.error,
        restartNeeded: restartNeeded(),
        allowedOrigins: [...current.allowedOrigins],
        allowedNetworks: current.allowedNetworks.map(({ cidr, ports }) => ({ cidr, ports: ports.map((range) => [...range]) })),
        discoverDevServers: current.discoverDevServers,
      };
    },
    get startupProfile() {
      return startupProfile;
    },
    restartNeeded,
    reload: load,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      for (const candidate of candidates) fs.unwatchFile(candidate, schedule);
    },
  };
};
