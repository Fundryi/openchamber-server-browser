import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENCHAMBER_HOST_CALLBACK_URL_ENV, createServiceHost } from '@openchamber/sdk';
import { createBrowserManager } from './browser-manager.js';
import { createBrowserRuntime } from './browser-runtime.js';
import { agentInstructions } from './agent-instructions.js';
import { createConfigWatcher, createLivePolicy } from './config-watch.js';
import { launchPersistentChrome } from './persistent-chrome.js';
import { createSetupNotice } from './setup-notice.js';
import { createDenialLog, createServiceLog } from './service-log.js';
import { collectStatus, createStatusFile, packageVersion } from './status-file.js';
import { createMemoryReader } from './status-section.js';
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
    onProxyBound: () => {
      options.permissionStore?.open();
      downloads.open();
      options.onProxyBound?.();
    },
    beforeProxyClose: async (finalization) => {
      await downloads.finalize(finalization);
      await options.beforeProxyClose?.(finalization);
    },
  });
  connectSharedDownloads(shared, downloads);
  return { shared, downloads };
};

export const PROFILE_RESTART_MESSAGE = 'config.profile or config.profileDir changed; restart the extension to use the new profile';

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
  const serviceLog = dataDir && !runtime ? createServiceLog({ dataDir }) : null;
  const log = serviceLog ? serviceLog.log : () => {};
  let statusFile = null;
  let denialLog = null;
  const version = packageVersion();
  const serviceStartedAt = new Date().toISOString();
  log(`Service ${version ?? ''} starting (PID ${process.pid})`);
  const watcher = createConfigWatcher({ entryUrl: import.meta.url, dataDir, configPath: configPath ?? null, log });
  const config = watcher.config;
  const notice = host
    ? createSetupNotice({ host, configPath: () => watcher.state().path, onChange: (message) => log(message ? `Setup notice: ${message}` : 'Setup notice cleared') })
    : null;
  let configProblem = null;
  let chromeProblem = null;
  const syncNotice = () => {
    const problem = configProblem ?? chromeProblem;
    void (problem ? notice?.report(problem) : notice?.clear());
  };
  const statusChanged = () => statusFile?.changed();
  if (!watcher.state().valid) configProblem = new Error(watcher.state().error);
  watcher.onError((error) => {
    configProblem = error ?? (watcher.restartNeeded().length ? new Error(PROFILE_RESTART_MESSAGE) : null);
    syncNotice();
    statusChanged();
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
      log,
      onProxyBound: () => {
        serviceLog?.open();
        statusFile?.open();
      },
      beforeProxyClose: async ({ failure }) => {
        denialLog?.flush();
        log(failure ? `Service stopped: ${failure.message}` : 'Service stopped');
        await statusFile?.close();
        serviceLog?.close();
      },
      ...(notice ? { launch: (options) => launchPersistentChrome(options).catch((error) => { chromeProblem = error; syncNotice(); throw error; }) } : {}),
    })
    : { shared: null, downloads: null };
  if (notice && shared) {
    shared.subscribe((event) => {
      if (event.type !== 'ready' || !chromeProblem) return;
      chromeProblem = null;
      syncNotice();
    });
  }
  syncNotice();
  if (shared) {
    const readMemory = createMemoryReader();
    statusFile = createStatusFile({
      dataDir,
      collect: () => collectStatus({
        shared,
        version,
        service: { pid: process.pid, startedAt: serviceStartedAt },
        readMemory,
        sources: {
          config: () => {
            const state = watcher.state();
            const { maxTabs, idleFreezeMinutes, idleCloseHours } = watcher.config;
            return { ...state, loadedAt: state.loadedAt === null ? null : new Date(state.loadedAt).toISOString(), maxTabs, idleFreezeMinutes, idleCloseHours };
          },
          denials: () => shared.recentDenials(),
          viewer: () => browserRuntime.viewerStatus?.() ?? null,
        },
      }),
    });
    shared.subscribe(statusChanged);
    denialLog = createDenialLog({ log, configLoadedAt: () => watcher.state().loadedAt });
    shared.onDenial((denial) => {
      denialLog.record(denial);
      statusChanged();
    });
  }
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
    config: { state: () => watcher.state(), reload: () => watcher.reload(), denials: () => shared?.recentDenials() ?? [] },
  });
  watcher.subscribe((next, previous) => {
    live.apply(next);
    void shared?.policyChanged().catch(() => {});
    uploads?.setMaxBytes(next.maxUploadBytes);
    downloads?.setLimits({ maxAgeDays: next.downloadsMaxAgeDays, maxBytes: next.downloadsMaxBytes });
    if (JSON.stringify(next.permissions) !== JSON.stringify(previous.permissions)) void permissionStore?.setDefaults(next.permissions);
    if (next.maxTabs !== previous.maxTabs) shared?.setMaxTabs(next.maxTabs);
    shared?.setIdle({ freezeMinutes: next.idleFreezeMinutes, closeHours: next.idleCloseHours });
    if (next.chromePath !== previous.chromePath) void shared?.setChromePath(next.chromePath).catch(() => {});
    if (next.profile !== previous.profile || next.profileDir !== previous.profileDir) {
      configProblem = watcher.restartNeeded().length ? new Error(PROFILE_RESTART_MESSAGE) : null;
      syncNotice();
    }
    statusChanged();
  });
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
    log('Service stopping');
    const [closing] = await Promise.allSettled([closeService({ deadline })]);
    await Promise.allSettled([
      downloads?.close({ deadline }),
      uploads?.close({ timeoutMs: Math.max(0, deadline - Date.now()) }),
      statusFile?.close(),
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
