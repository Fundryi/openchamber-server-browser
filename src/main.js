import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENCHAMBER_HOST_CALLBACK_URL_ENV, createServiceHost } from '@openchamber/sdk';
import { createBrowserManager } from './browser-manager.js';
import { createBrowserRuntime } from './browser-runtime.js';
import { agentInstructions } from './agent-instructions.js';
import { createConfigWatcher, createLivePolicy } from './config-watch.js';
import { launchPersistentChrome } from './persistent-chrome.js';
import { createSetupNotice } from './setup-notice.js';
import { connectSharedDownloads, createDownloads } from './downloads.js';
import { createPermissionStore } from './permissions.js';
import { createService } from './service.js';
import { createSessionMarks } from './session-marks.js';
import { SHUTDOWN_DEADLINE_MS, createSharedBrowser } from './shared-browser.js';
import { createUploads, sweepUploads } from './uploads.js';

const readPort = (value) => {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('OPENCHAMBER_SERVICE_PORT must be an integer from 1 to 65535');
  }
  return port;
};

export { createBrowserManager, createBrowserRuntime, createService };

const createSharedWithDownloads = (options) => {
  const downloads = createDownloads({
    dataDir: options.dataDir,
    maxAgeDays: options.downloadsMaxAgeDays,
    maxBytes: options.downloadsMaxBytes,
    deferred: true,
  });
  const shared = createSharedBrowser({
    ...options,
    downloadPath: options.dataDir ? path.join(options.dataDir, 'downloads') : null,
    onLocked: () => {
      options.permissionStore?.open();
      downloads.open();
    },
    beforeUnlock: (finalization) => downloads.finalize(finalization),
  });
  connectSharedDownloads(shared, downloads);
  return { shared, downloads };
};

export const PROFILE_RESTART_MESSAGE = 'config.profile changed; restart the extension to switch the profile mode';

export const startService = async ({
  env = process.env,
  configPath,
  runtime,
  log = () => {},
} = {}) => {
  const token = env.OPENCHAMBER_SERVICE_TOKEN;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('OPENCHAMBER_SERVICE_TOKEN is required');
  }
  const dataDir = env.OPENCHAMBER_SERVICE_DATA_DIR || null;
  // Outside OpenChamber, as in tests, there is no host to call back.
  const host = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV] ? createServiceHost({ env }) : null;
  const watcher = createConfigWatcher({ entryUrl: import.meta.url, dataDir, configPath: configPath ?? null, log });
  const config = watcher.config;
  const notice = host ? createSetupNotice({ host, configPath: () => watcher.state().path }) : null;
  let configNotice = false;
  const showConfigNotice = (error) => {
    configNotice = true;
    void notice?.report(error);
  };
  if (!watcher.state().valid) showConfigNotice(new Error(watcher.state().error));
  watcher.onError((error) => {
    if (error) return showConfigNotice(error);
    if (!configNotice) return;
    configNotice = false;
    void notice?.clear();
  });
  const live = createLivePolicy();
  live.apply(config);
  if (host) void Promise.resolve().then(() => host.setInstructions(null, agentInstructions(config.profile))).catch(() => {});
  const marks = host ? createSessionMarks({ host }) : null;
  const persistent = !runtime && config.profile === 'persistent';
  const permissionStore = persistent && dataDir
    ? createPermissionStore({ filePath: path.join(dataDir, 'permissions.json'), defaults: config.permissions, deferred: true })
    : null;
  const { shared, downloads } = persistent
    ? createSharedWithDownloads({
      ...config,
      policy: live.policy,
      dataDir: env.OPENCHAMBER_SERVICE_DATA_DIR,
      permissionStore,
      ...(notice ? { launch: (options) => launchPersistentChrome(options).catch((error) => { notice.report(error); throw error; }) } : {}),
    })
    : { shared: null, downloads: null };
  if (notice && shared) shared.subscribe((event) => { if (event.type === 'ready' && !configNotice) notice.clear(); });
  else if (!configNotice) notice?.clear();
  if (dataDir && !runtime && !shared) await sweepUploads(dataDir);
  const uploads = runtime ? null : createUploads({ dataDir, maxBytes: config.maxUploadBytes });
  const browserRuntime = runtime ?? createBrowserManager({
    createRuntime: shared
      ? (owner) => createBrowserRuntime({ ...watcher.config, policy: live.policy, uploads, shared, owner, downloads, permissionStore })
      : (owner) => createBrowserRuntime({ ...watcher.config, policy: live.policy, uploads, owner }),
    ...(marks ? { onSessionsChanged: marks.sync } : {}),
    shared,
    permissionStore,
  });
  const service = createService({
    runtime: browserRuntime,
    token,
    port: readPort(env.OPENCHAMBER_SERVICE_PORT),
  });
  watcher.subscribe((next, previous) => {
    live.apply(next);
    uploads?.setMaxBytes(next.maxUploadBytes);
    downloads?.setLimits({ maxAgeDays: next.downloadsMaxAgeDays, maxBytes: next.downloadsMaxBytes });
    if (JSON.stringify(next.permissions) !== JSON.stringify(previous.permissions)) void permissionStore?.setDefaults(next.permissions);
    if (next.maxTabs !== previous.maxTabs) shared?.setMaxTabs?.(next.maxTabs);
    if (next.chromePath !== previous.chromePath) shared?.setChromePath?.(next.chromePath);
    if (next.profile !== previous.profile) {
      if (next.profile !== watcher.startupProfile) showConfigNotice(new Error(PROFILE_RESTART_MESSAGE));
      else if (configNotice) {
        configNotice = false;
        void notice?.clear();
      }
    }
  });
  service.configState = () => watcher.state();
  try {
    await service.listen();
  } catch (error) {
    watcher.close();
    throw error;
  }
  void browserRuntime.start?.().catch(() => {});
  const closeService = service.close.bind(service);
  if (!uploads && !downloads) {
    service.close = async (...args) => {
      watcher.close();
      return closeService(...args);
    };
    return service;
  }
  service.close = async () => {
    watcher.close();
    const deadline = Date.now() + SHUTDOWN_DEADLINE_MS;
    uploads?.stop();
    const [closing] = await Promise.allSettled([closeService({ deadline })]);
    await Promise.allSettled([
      downloads?.close({ deadline }),
      uploads?.close({ timeoutMs: Math.max(0, deadline - Date.now()) }),
    ]);
    if (closing.status === 'rejected') throw closing.reason;
  };
  return service;
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  startService().then((service) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void service.close()
        .then(() => 0, (error) => {
          console.error(error instanceof Error ? error.message : String(error));
          return 1;
        })
        .then((code) => process.exit(code));
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
