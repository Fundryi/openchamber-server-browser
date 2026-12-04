import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENCHAMBER_HOST_CALLBACK_URL_ENV, createServiceHost } from '@openchamber/sdk';
import { createBrowserManager } from './browser-manager.js';
import { createBrowserRuntime } from './browser-runtime.js';
import { agentInstructions } from './agent-instructions.js';
import { loadConfig, resolveConfigPath } from './config.js';
import { launchPersistentChrome } from './persistent-chrome.js';
import { createSetupNotice } from './setup-notice.js';
import { createDevServerScanner } from './dev-servers.js';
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

export const startService = async ({
  env = process.env,
  configPath,
  runtime,
} = {}) => {
  const token = env.OPENCHAMBER_SERVICE_TOKEN;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('OPENCHAMBER_SERVICE_TOKEN is required');
  }
  const dataDir = env.OPENCHAMBER_SERVICE_DATA_DIR || null;
  // Outside OpenChamber, as in tests, there is no host to call back.
  const host = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV] ? createServiceHost({ env }) : null;
  const resolvedConfigPath = configPath ?? resolveConfigPath({ entryUrl: import.meta.url, dataDir });
  const notice = host ? createSetupNotice({ host, configPath: resolvedConfigPath }) : null;
  let config;
  try {
    config = loadConfig({ entryUrl: import.meta.url, configPath: resolvedConfigPath });
  } catch (error) {
    notice?.report(error);
    throw error;
  }
  if (host) void Promise.resolve().then(() => host.setInstructions(null, agentInstructions(config.profile))).catch(() => {});
  // One scanner serves every scope; it caches the listener table briefly.
  const devServers = config.discoverDevServers ? createDevServerScanner() : null;
  const marks = host ? createSessionMarks({ host }) : null;
  const persistent = !runtime && config.profile === 'persistent';
  const permissionStore = persistent && dataDir
    ? createPermissionStore({ filePath: path.join(dataDir, 'permissions.json'), defaults: config.permissions, deferred: true })
    : null;
  const { shared, downloads } = persistent
    ? createSharedWithDownloads({
      ...config,
      devServers,
      dataDir: env.OPENCHAMBER_SERVICE_DATA_DIR,
      permissionStore,
      ...(notice ? { launch: (options) => launchPersistentChrome(options).catch((error) => { notice.report(error); throw error; }) } : {}),
    })
    : { shared: null, downloads: null };
  if (notice && shared) shared.subscribe((event) => { if (event.type === 'ready') notice.clear(); });
  else notice?.clear();
  if (dataDir && !runtime && !shared) await sweepUploads(dataDir);
  const uploads = runtime ? null : createUploads({ dataDir, maxBytes: config.maxUploadBytes });
  const browserRuntime = runtime ?? createBrowserManager({
    createRuntime: shared
      ? (owner) => createBrowserRuntime({ ...config, devServers, uploads, shared, owner, downloads, permissionStore })
      : (owner) => createBrowserRuntime({ ...config, devServers, uploads, owner }),
    ...(marks ? { onSessionsChanged: marks.sync } : {}),
    shared,
    permissionStore,
  });
  const service = createService({
    runtime: browserRuntime,
    token,
    port: readPort(env.OPENCHAMBER_SERVICE_PORT),
  });
  await service.listen();
  void browserRuntime.start?.().catch(() => {});
  if (!uploads && !downloads) return service;
  const closeService = service.close.bind(service);
  service.close = async () => {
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
