import crypto from 'node:crypto';
import { GUEST_CLIPBOARD_TEXT_MAX } from '@openchamber/sdk';
import { createBrowserActions } from './browser-actions.js';
import { connectCdp } from './cdp-client.js';
import { createChromeProcess } from './chrome-process.js';
import { MENU_BINDING, MENU_WORLD, createContextMenu } from './context-menu.js';
import { createDevTools } from './devtools.js';
import { createInspector } from './inspector.js';
import { networkGrants, originGrants } from './config.js';
import { createNativeSelectCompatibility } from './native-select-compatibility.js';
import { applyPermission, applyStoredPermissions, createPermissionStore, pageOrigin } from './permissions.js';
import { blockedMessage, createPolicyProxy } from './policy-proxy.js';
import { ownerKey } from './shared-browser.js';
import { createSurface } from './surface.js';
import { createDownloads, downloadOwnerKey } from './downloads.js';
import { createUploads } from './uploads.js';
import { applyViewport, presetViewport, viewerScale } from './viewports.js';

const DOWNLOAD_BEGIN_GRACE_MS = 400;
const REOPEN_WAIT_MS = 5_000;
const BLOCKED_ERROR = /ERR_(?:TUNNEL|PROXY|CONNECTION)_/;

const boundedText = (value, maximum = 1_000) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maximum);

const createTab = (targetId, sessionId, openerId) => ({
  targetId,
  sessionId,
  openerId,
  // A page target's main frame shares the target's id.
  mainFrameId: targetId,
  url: 'about:blank',
  title: '',
  isLoading: false,
  canGoBack: false,
  canGoForward: false,
  navigationRefresh: null,
  navigationStale: false,
  navigationTimer: null,
  problems: [],
  compatibility: null,
  lastActive: 0,
  // An alert, confirm, or prompt waiting for the viewer's answer in the dock.
  dialog: null,
  fileChooser: null,
  blocked: null,
});

const isScopePage = (info, contextId) => info?.type === 'page'
  && info.browserContextId === contextId
  && info.subtype !== 'prerender';

export const createBrowserRuntime = ({
  chromePath = null,
  allowedOrigins = [],
  allowedNetworks = [],
  configPath = null,
  devServers = null,
  shared = null,
  owner = null,
  uploads: sharedUploads = null,
  maxUploadBytes,
  downloads: sharedDownloads = null,
  downloadsMaxAgeDays,
  downloadsMaxBytes,
  permissions: permissionDefaults = {},
  permissionStore: sharedPermissionStore = null,
  policy = null,
} = {}) => {
  const uploads = sharedUploads ?? createUploads({ maxBytes: maxUploadBytes });
  const downloads = sharedDownloads ?? createDownloads({ maxAgeDays: downloadsMaxAgeDays, maxBytes: downloadsMaxBytes });
  const downloadKey = downloadOwnerKey(owner);
  const permissionStore = sharedPermissionStore ?? createPermissionStore({ defaults: permissionDefaults });
  const uploadOwner = crypto.randomUUID();
  const chrome = shared ? null : createChromeProcess({ chromePath });
  const proxyPolicy = policy ?? {
    grants: [...originGrants(allowedOrigins), ...networkGrants(allowedNetworks)],
    configPath,
    devServerGrants: devServers ? () => devServers.grants() : null,
  };
  const proxy = shared ? null : createPolicyProxy(proxyPolicy);
  const key = ownerKey(owner);
  let sharedCleanup = [];
  const shutdownController = new AbortController();
  const tabs = new Map();
  const sessions = new Map();
  const attaching = new Map();
  const backgroundTargets = new Set();
  // Tabs browser.open opened for the agent, oldest first; browser.close may close only these.
  const agentTargets = new Set();
  let lastUsedTargetId = null;
  let servingTargetId = null;
  let targetCreation = Promise.resolve();
  const tabListeners = new Set();
  let activeTargetId = null;
  let activations = 0;
  let nativeSelectEnabled = false;
  let cdp = null;
  let contextId = null;
  let devtools = null;
  let eventCleanup = null;
  let startupPromise = null;
  let pagePromise = null;
  let actionQueue = Promise.resolve();
  let closed = false;
  let dead = null;
  const deathListeners = new Set();
  // 'auto' follows the viewer's panel; 'fixed' keeps a chosen size. The source
  // says who chose it, so an agent's size is not replaced by a panel resize.
  let viewportConfig = { mode: 'auto', source: 'viewer', mobile: false, fixed: null, panel: null };
  // Pages render at the viewer's pixel ratio once the headless screen has it.
  let requestedScale = 1;
  let scale = 1;
  // The primary screen's id and CSS size, or false where Chrome cannot change it.
  let primaryScreen = null;

  const effectiveViewport = () => {
    const size = viewportConfig.mode === 'fixed' ? viewportConfig.fixed : viewportConfig.panel ?? presetViewport('desktop');
    return { width: size.width, height: size.height, mobile: viewportConfig.mobile, deviceScaleFactor: scale };
  };
  const devtoolsSize = () => ({ ...(viewportConfig.panel ?? presetViewport('desktop')), deviceScaleFactor: scale });

  const markDead = () => {
    if (closed || dead) return;
    dead = new Error(shared
      ? 'The connection to Chrome closed; retry the action'
      : 'Chrome for this chat stopped unexpectedly; retry the action to start a new browser');
    shutdownController.abort(dead);
    if (!sharedDownloads) downloads.interrupt();
    for (const listener of deathListeners) listener(dead);
  };
  chrome?.onExit(markDead);

  const activeTab = () => tabs.get(activeTargetId) ?? null;

  const runtime = {
    get viewport() {
      return effectiveViewport();
    },
    get viewportState() {
      const { width, height, mobile } = effectiveViewport();
      return { mode: viewportConfig.mode, source: viewportConfig.source, width, height, mobile };
    },
    controller: 'none',
    agentActive: false,
    get chromePid() {
      return shared ? shared.pid : chrome.pid;
    },
    get activeTargetId() {
      return activeTargetId;
    },
    get url() {
      return activeTab()?.url ?? 'about:blank';
    },
    get title() {
      return activeTab()?.title ?? '';
    },
    get isLoading() {
      return activeTab()?.isLoading === true;
    },
    get canGoBack() {
      return activeTab()?.canGoBack === true;
    },
    get canGoForward() {
      return activeTab()?.canGoForward === true;
    },
    get dialog() {
      return activeTab()?.dialog ?? null;
    },
    get blocked() {
      return activeTab()?.blocked ?? null;
    },
    get blockedUrl() {
      return activeTab()?.blockedUrl ?? null;
    },
    get fileChooser() {
      const chooser = activeTab()?.fileChooser;
      return chooser ? { id: chooser.id, multiple: chooser.multiple } : null;
    },
    get siteOrigin() {
      return activeTab() ? pageOrigin(activeTab().url) : null;
    },
    permissionStore,
    get tabs() {
      return Array.from(tabs.values(), (current) => ({
        id: current.targetId,
        url: current.url,
        title: current.title,
        isLoading: current.isLoading,
        active: current.targetId === activeTargetId,
      }));
    },
    get nativeSelectCompatibility() {
      return activeTab()?.compatibility.enabled ?? nativeSelectEnabled;
    },
    get nativeSelectCompatibilityError() {
      return activeTab()?.compatibility.error ?? '';
    },
    get devtoolsOpen() {
      return activeTargetId !== null && devtools?.targetId === activeTargetId;
    },
    // Frame pixels per CSS pixel.
    get scale() {
      return scale;
    },
    // Text copied from the page menu or DevTools, for the dock to put on the viewer's clipboard.
    get copyRequest() {
      if (!copyRequest || Date.now() - copyRequest.at > 10_000) return null;
      return { id: copyRequest.id, text: copyRequest.text };
    },
    get problemCounts() {
      const problems = activeTab()?.problems ?? [];
      return {
        errors: problems.filter((problem) => problem.level === 'error').length,
        warnings: problems.filter((problem) => problem.level === 'warning').length,
      };
    },
    consoleProblems(targetId = activeTargetId) {
      return (tabs.get(targetId)?.problems ?? []).map((problem) => ({ ...problem }));
    },
    clearConsoleProblems(targetId = activeTargetId) {
      const current = tabs.get(targetId);
      if (current) current.problems.length = 0;
    },
  };

  const addProblem = (current, problem) => {
    if (!problem.message) return;
    current.problems.push(problem);
    if (current.problems.length > 50) current.problems.shift();
  };

  const pageOf = (current) => ({ cdp, contextId, targetId: current.targetId, sessionId: current.sessionId });

  const notifyTabs = () => {
    for (const listener of tabListeners) listener();
  };

  // Coalesced: events during a read schedule one more read. A failed read keeps
  // the last known state. History entries carry the live document title.
  const refreshNavigation = (current) => {
    if (current.navigationRefresh) {
      current.navigationStale = true;
      return current.navigationRefresh;
    }
    current.navigationRefresh = (async () => {
      do {
        current.navigationStale = false;
        try {
          const history = await cdp.sendSession(current.sessionId, 'Page.getNavigationHistory');
          const entries = Array.isArray(history.entries) ? history.entries : [];
          const index = Number.isInteger(history.currentIndex) ? history.currentIndex : -1;
          current.canGoBack = index > 0;
          current.canGoForward = index >= 0 && index < entries.length - 1;
          if (typeof entries[index]?.title === 'string') current.title = entries[index].title;
          if (typeof entries[index]?.url === 'string' && entries[index].url) current.url = entries[index].url;
        } catch {}
      } while (current.navigationStale && !closed && tabs.get(current.targetId) === current);
    })().finally(() => { current.navigationRefresh = null; });
    return current.navigationRefresh;
  };

  // Chrome delays title notifications, so a painting page rereads its
  // navigation state at most twice a second.
  const scheduleNavigationRefresh = (current) => {
    if (current.navigationTimer) return;
    current.navigationTimer = setTimeout(() => {
      current.navigationTimer = null;
      if (tabs.get(current.targetId) === current) void refreshNavigation(current);
    }, 500);
    current.navigationTimer.unref?.();
  };

  const activate = async (current, { use = true } = {}) => {
    if (activeTargetId === current.targetId || tabs.get(current.targetId) !== current) return;
    if (use) await shared?.touch(current.targetId);
    if (activeTargetId === current.targetId || tabs.get(current.targetId) !== current) return;
    const previous = activeTab();
    if (previous) inspector.endTab(previous.sessionId);
    // shortcut: DevTools close when another tab comes forward instead of
    // following it; reopen them there if switching tabs while inspecting is common.
    if (devtools?.targetId) void devtools.close();
    activeTargetId = current.targetId;
    activations += 1;
    current.lastActive = activations;
    void contextMenu.close();
    surface.retarget();
    notifyTabs();
    // Chrome can defer input and frames for a page that is not in front.
    await cdp.sendSession(current.sessionId, 'Page.bringToFront').catch(() => {});
  };

  const removeTab = (targetId) => {
    const current = tabs.get(targetId);
    if (!current) return;
    tabs.delete(targetId);
    agentTargets.delete(targetId);
    sessions.delete(current.sessionId);
    clearTimeout(current.navigationTimer);
    void uploads.release(uploadOwner, targetId);
    contextMenu.forget(current.sessionId);
    inspector.endTab(current.sessionId);
    if (devtools?.targetId === targetId) void devtools.close();
    if (activeTargetId !== targetId) {
      notifyTabs();
      return;
    }
    activeTargetId = null;
    surface.retarget();
    const fallback = tabs.get(current.openerId)
      ?? [...tabs.values()].reduce((best, candidate) => (!best || candidate.lastActive > best.lastActive ? candidate : best), null);
    if (fallback) void activate(fallback, { use: false });
    else notifyTabs();
  };

  const attachTab = (targetId, openerId = null) => {
    const known = tabs.get(targetId);
    if (known) return Promise.resolve(known);
    const pending = attaching.get(targetId);
    if (pending) return pending;
    const attached = (async () => {
      const sessionId = await cdp.attach(targetId);
      if (closed) throw new Error('Browser runtime is closed');
      const current = createTab(targetId, sessionId, openerId);
      current.compatibility = createNativeSelectCompatibility({
        ensurePage: async () => pageOf(current),
        reportError: (message) => addProblem(current, { level: 'error', message, source: 'browser' }),
      });
      tabs.set(targetId, current);
      sessions.set(sessionId, current);
      await Promise.all([
        cdp.sendSession(sessionId, 'Page.enable'),
        cdp.sendSession(sessionId, 'Runtime.enable'),
        cdp.sendSession(sessionId, 'Log.enable'),
        cdp.sendSession(sessionId, 'Page.setInterceptFileChooserDialog', { enabled: true }),
        cdp.sendSession(sessionId, 'Runtime.addBinding', { name: MENU_BINDING, executionContextName: MENU_WORLD }),
      ]);
      await applyViewport(cdp, sessionId, runtime.viewport);
      if (nativeSelectEnabled) await current.compatibility.setEnabled(true).catch(() => {});
      await refreshNavigation(current);
      return current;
    })().finally(() => attaching.delete(targetId));
    attaching.set(targetId, attached);
    return attached;
  };

  const handleTargetEvent = (event) => {
    const info = event.params.targetInfo;
    if (event.method === 'Target.targetCreated') devtools?.targetCreated(info);
    if (event.method === 'Target.targetCreated' && !shared && isScopePage(info, contextId)) {
      // Pages the site opens (popups, target=_blank) come to the front like in a
      // browser; a tab the agent opened in the background stays behind.
      void attachTab(info.targetId, info.openerId ?? null)
        .then(async (current) => {
          await targetCreation;
          return backgroundTargets.delete(current.targetId) ? current : activate(current);
        })
        .catch(() => {});
    } else if (event.method === 'Target.targetInfoChanged' && info) {
      const current = tabs.get(info.targetId);
      if (!current) return;
      if (typeof info.url === 'string') current.url = info.url;
      if (typeof info.title === 'string') current.title = info.title;
    } else if (event.method === 'Target.targetDestroyed') {
      if (devtools?.targetDestroyed(event.params.targetId)) {
        surface.retarget();
        notifyTabs();
      }
      removeTab(event.params.targetId);
    } else if (event.method === 'Target.detachedFromTarget') {
      const current = sessions.get(event.params.sessionId);
      if (current) removeTab(current.targetId);
    }
  };

  // Headless Chrome draws no page dialog, and the page stops until one is
  // answered. Leaving a page always goes ahead; an agent cannot answer, so its
  // alerts are accepted and its confirms and prompts dismissed, and the action
  // reports them. Anything else waits for the viewer in the dock.
  let actionDialogs = null;
  const answerDialog = (current, accept, promptText) => {
    current.dialog = null;
    return cdp.sendSession(current.sessionId, 'Page.handleJavaScriptDialog', { accept, ...(promptText === undefined ? {} : { promptText }) });
  };
  const answerForAgent = (current) => {
    const { type, message } = current.dialog;
    const accept = type === 'alert' || type === 'beforeunload';
    actionDialogs?.push({ type, message, answer: accept ? 'accepted' : 'dismissed' });
    void answerDialog(current, accept).catch(() => {});
  };
  const dialogListeners = new Set();
  const openDialog = (current, { type, message, defaultPrompt }) => {
    current.dialog = { type, message: boundedText(message), defaultPrompt: boundedText(defaultPrompt) };
    if (type === 'beforeunload') void answerDialog(current, true).catch(() => {});
    else if (runtime.agentActive) answerForAgent(current);
    else for (const listener of dialogListeners) listener();
  };
  runtime.onDialog = (listener) => {
    dialogListeners.add(listener);
    return () => dialogListeners.delete(listener);
  };

  const AGENT_FILE_CHOOSER_NOTE = 'A file chooser is open on this page; agents cannot upload files; ask the person to take over and choose one.';
  const openFileChooser = (current, { backendNodeId, mode }) => {
    void uploads.discardUnfinished({ owner: uploadOwner, tabId: current.targetId });
    current.fileChooser = Number.isInteger(backendNodeId)
      ? { id: crypto.randomUUID(), multiple: mode === 'selectMultiple', backendNodeId }
      : null;
  };

  const permissionCleanup = shared ? [] : [permissionStore.onApply(async (decision) => {
    if (!cdp?.isOpen || !contextId) return false;
    await applyPermission(cdp, decision, contextId);
    return true;
  })];

  const handleEvent = (event) => {
    if (!event.sessionId) {
      if (!shared && event.method?.startsWith('Browser.download')) {
        downloads.handle(event.method, event.params ?? {}, owner, cancelOwnDownload);
        return;
      }
      handleTargetEvent(event);
      return;
    }
    const current = sessions.get(event.sessionId);
    if (!current) return;
    inspector.event(current.sessionId, event.method, event.params);
    if (event.method === 'Page.frameNavigated' && event.params.frame?.id) {
      if (!event.params.frame.parentId) {
        current.mainFrameId = event.params.frame.id;
        // A new document starts with no problems, like the DevTools console.
        current.problems.length = 0;
        current.fileChooser = null;
        void uploads.release(uploadOwner, current.targetId);
        contextMenu.forget(current.sessionId);
        current.url = event.params.frame.url;
        if (!event.params.frame.unreachableUrl || current.blockedUrl !== event.params.frame.unreachableUrl) {
          current.blocked = null;
          current.blockedUrl = null;
        }
        void refreshNavigation(current);
      }
      current.compatibility.frameNavigated(event.params.frame.id);
    }
    if (event.method === 'Page.frameDetached' && event.params.frameId) {
      current.compatibility.frameDetached(event.params.frameId);
    }
    if (event.method === 'Page.navigatedWithinDocument' && event.params.frameId === current.mainFrameId) {
      current.url = event.params.url;
      void refreshNavigation(current);
    }
    if (event.method === 'Page.frameStartedLoading' && event.params.frameId === current.mainFrameId) {
      if (!current.isLoading) current.navigationStartedAt = Math.min(current.navigationRequestedAt ?? Infinity, Date.now());
      current.navigationRequestedAt = null;
      current.isLoading = true;
    }
    if (event.method === 'Page.frameStoppedLoading' && event.params.frameId === current.mainFrameId) {
      current.isLoading = false;
      void refreshNavigation(current);
    }
    if (event.method === 'Page.screencastFrame') scheduleNavigationRefresh(current);
    if (event.method === 'Page.javascriptDialogOpening') openDialog(current, event.params);
    if (event.method === 'Page.fileChooserOpened') openFileChooser(current, event.params);
    if (event.method === 'Page.javascriptDialogClosed') {
      current.dialog = null;
      if (current.viewportStale) void applyViewport(cdp, current.sessionId, effectiveViewport()).catch(() => {});
      current.viewportStale = false;
    }
    if (event.method === 'Runtime.bindingCalled' && event.params.name === MENU_BINDING) {
      contextMenu.handleBinding(current.sessionId, event.params);
    }
    if (event.method === 'Runtime.consoleAPICalled') {
      if (event.params.type !== 'warning' && event.params.type !== 'error') return;
      const message = event.params.args?.map((arg) => arg.value ?? arg.description).filter(Boolean).join(' ');
      addProblem(current, { level: event.params.type, message: boundedText(message), source: 'console' });
    }
    if (event.method === 'Log.entryAdded') {
      const entry = event.params.entry;
      if (entry?.level !== 'warning' && entry?.level !== 'error') return;
      addProblem(current, { level: entry.level, message: boundedText(entry.text), source: boundedText(entry.source || 'log', 120) });
    }
  };

  const latestTab = () => [...tabs.values()].reduce((best, candidate) => (!best || candidate.lastActive > best.lastActive ? candidate : best), null);

  const startShared = async () => {
    let nextCdp = null;
    try {
      const info = await shared.ensure();
      if (closed) throw new Error('Browser runtime is closed');
      nextCdp = await connectCdp(info.endpoint);
      if (closed) throw new Error('Browser runtime is closed');
      cdp = nextCdp;
      contextId = info.defaultContextId;
      devtools = createDevTools({
        cdp,
        endpoint: info.endpoint,
        proxyAddress: info.proxyAddress,
        scopeContextId: contextId,
        onCopy: (text) => offerCopy(text, { devtools: true }),
      });
      cdp.onClose(markDead);
      eventCleanup = cdp.onEvent(handleEvent);
      sharedCleanup.push(shared.subscribe((event) => {
        if (event.key !== key || !cdp?.isOpen) return;
        if (event.type === 'removed') {
          const current = tabs.get(event.targetId);
          if (!current) return;
          removeTab(event.targetId);
          void cdp.send('Target.detachFromTarget', { sessionId: current.sessionId }).catch(() => {});
          return;
        }
        if (event.type !== 'assigned') return;
        void attachTab(event.targetId, event.openerId)
          .then(async (current) => {
            await targetCreation;
            if (event.restored) {
              if (event.agentOpened) agentTargets.add(current.targetId);
              activations += 1;
              current.lastActive = activations;
              return null;
            }
            return activate(current);
          })
          .catch(() => {});
      }));
      sharedCleanup.push(shared.protect(() => [...tabs.values()]
        .filter((current) => current.dialog || current.fileChooser || current.targetId === servingTargetId
          || (runtime.controller === 'user' && current.targetId === activeTargetId))
        .map((current) => current.targetId)));
      await cdp.send('Target.setDiscoverTargets', { discover: true });
      for (const { targetId, agentOpened } of shared.targetsOf(key)) {
        const current = await attachTab(targetId).catch(() => null);
        if (!current) continue;
        activations += 1;
        current.lastActive = activations;
        if (agentOpened) agentTargets.add(targetId);
      }
      await applyScale();
    } catch (error) {
      for (const cleanup of sharedCleanup.splice(0)) cleanup();
      if (cdp === nextCdp) cdp = null;
      nextCdp?.close();
      throw error;
    }
  };

  const enableOwnDownloads = async (connection, browserContextId) => {
    const downloadPath = await downloads.root;
    await connection.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath, eventsEnabled: true, browserContextId });
  };
  const cancelOwnDownload = async (guid) => {
    if (!cdp?.isOpen || !contextId) throw new Error('Chrome is not connected, so the download cannot be canceled now');
    await cdp.send('Browser.cancelDownload', { guid, browserContextId: contextId });
  };

  const start = async () => {
    if (shared) return startShared();
    let nextCdp = null;
    let nextContextId = null;
    try {
      const [proxyAddress, processInfo] = await Promise.all([proxy.listen(), chrome.ensure()]);
      if (closed) throw new Error('Browser runtime is closed');
      nextCdp = await connectCdp(processInfo.endpoint);
      const context = await nextCdp.send('Target.createBrowserContext', {
        proxyServer: proxyAddress,
        proxyBypassList: '<-loopback>',
      });
      if (typeof context.browserContextId !== 'string') throw new Error('Chrome returned no browser context id');
      nextContextId = context.browserContextId;
      await applyStoredPermissions(nextCdp, permissionStore, nextContextId);
      if (closed) throw new Error('Browser runtime is closed');
      cdp = nextCdp;
      contextId = nextContextId;
      devtools = createDevTools({
        cdp,
        endpoint: processInfo.endpoint,
        proxyAddress,
        scopeContextId: contextId,
        onCopy: (text) => offerCopy(text, { devtools: true }),
      });
      cdp.onClose(markDead);
      eventCleanup = cdp.onEvent(handleEvent);
      await cdp.send('Target.setDiscoverTargets', { discover: true });
      await enableOwnDownloads(nextCdp, nextContextId);
      await applyScale();
    } catch (error) {
      if (nextContextId && nextCdp?.isOpen) {
        await nextCdp.send('Target.disposeBrowserContext', { browserContextId: nextContextId }).catch(() => {});
      }
      nextCdp?.close();
      throw error;
    }
  };

  const ensureStarted = async () => {
    if (closed) throw new Error('Browser runtime is closed');
    if (dead) throw dead;
    if (cdp?.isOpen && contextId) return;
    if (!startupPromise) startupPromise = start().catch((error) => {
      startupPromise = null;
      throw error;
    });
    await startupPromise;
  };

  const openTab = async ({ background = false, evictLater = false } = {}) => {
    await ensureStarted();
    // The target-created handler waits for this, so it knows a background tab
    // before it could bring the tab forward. Each tab gets its own window:
    // Chrome stops painting a tab that sits behind another in its window, and
    // a capture of it can then wait for a frame that never comes.
    const creation = (shared
      ? shared.createTarget(owner, { background, evictLater }).then((targetId) => ({ targetId }))
      : cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId, newWindow: true, background }))
      .then((target) => {
        if (typeof target.targetId !== 'string') throw new Error('Chrome returned no page target id');
        if (background && !shared) backgroundTargets.add(target.targetId);
        return target;
      });
    targetCreation = creation.catch(() => {});
    const current = await attachTab((await creation).targetId);
    if (closed) throw new Error('Browser runtime is closed');
    if (!background) await activate(current);
    return current;
  };

  const waitForDocument = async (current, deadline) => {
    while (Date.now() < deadline && !closed && tabs.get(current.targetId) === current) {
      const ready = await cdp.sendSession(current.sessionId, 'Runtime.evaluate', {
        expression: 'location.href !== "about:blank" && document.readyState !== "loading"',
        returnByValue: true,
      }).then((response) => response.result?.value === true, () => false);
      if (ready) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  const reopenSleeping = async (waitForPages) => {
    const opened = await (shared.reopenSleeping?.(owner) ?? []);
    const deadline = Date.now() + REOPEN_WAIT_MS;
    const waits = [];
    const remembered = [];
    for (const { targetId, agentOpened, url, title } of opened.sort((a, b) => a.lastUsed - b.lastUsed)) {
      const current = await attachTab(targetId).catch(() => null);
      if (!current) continue;
      if (agentOpened) agentTargets.add(targetId);
      activations += 1;
      current.lastActive = activations;
      remembered.push({ current, url, title });
      if (waitForPages) waits.push(waitForDocument(current, deadline));
    }
    if (waits.length > 0) {
      let timer;
      const timeUp = new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); });
      await Promise.race([Promise.all(waits), timeUp]);
      clearTimeout(timer);
    }
    for (const { current, url, title } of remembered) {
      if (current.url !== 'about:blank' || !url) continue;
      current.url = url;
      if (typeof title === 'string') current.title = title;
    }
  };

  runtime.reopenSleeping = async ({ waitForPages = false } = {}) => {
    if (!shared) return;
    await ensureStarted();
    await reopenSleeping(waitForPages);
  };

  runtime.ensurePage = async () => {
    if (dead) throw dead;
    if (shared && !activeTab()) {
      await ensureStarted();
      if (!latestTab()) {
        await shared.whenRestored?.(key);
        for (const { targetId } of shared.targetsOf(key)) await attachTab(targetId).catch(() => null);
      }
      const latest = latestTab();
      if (latest) await activate(latest);
    }
    const current = activeTab();
    if (current) {
      await shared?.touch(current.targetId);
      return pageOf(current);
    }
    if (!pagePromise) pagePromise = openTab().finally(() => { pagePromise = null; });
    return pageOf(await pagePromise);
  };

  // Agent actions name a tab from browser.snapshot's tabs. Without one they use
  // the tab the agent last used, else its newest, else the one the viewer sees,
  // as OpenChamber's tool tells agents. An id this browser did not issue is
  // refused, never replaced by another tab.
  const agentTab = async (tabId, { waitForPages = true } = {}) => {
    await runtime.reopenSleeping({ waitForPages });
    if (tabId === undefined) {
      const own = tabs.get(lastUsedTargetId) ?? tabs.get([...agentTargets].at(-1));
      if (own) return own;
      await runtime.ensurePage();
      return activeTab();
    }
    const current = tabs.get(tabId);
    if (!current) throw new Error(`This chat's browser has no tab ${JSON.stringify(String(tabId))}. Use an id from browser.snapshot's tabs.`);
    return current;
  };
  const useTab = async (current) => {
    lastUsedTargetId = current.targetId;
    if (runtime.agentActive) servingTargetId = current.targetId;
    await shared?.touch(current.targetId);
    return pageOf(current);
  };
  runtime.agentPage = async (tabId) => useTab(await agentTab(tabId));

  // The shared surface shows the active tab, or its DevTools while they are open.
  runtime.surfacePage = async () => {
    const page = await runtime.ensurePage();
    return devtools?.targetId === page.targetId ? devtools.page : page;
  };

  runtime.markNavigation = (target) => {
    const current = typeof target === 'string' ? tabs.get(target) : target;
    const at = Date.now();
    if (current) {
      current.navigationRequestedAt = at;
      current.navigationStartedAt = at;
    }
    return at;
  };

  runtime.navigationBlocked = (targetId, target, errorText, since) => {
    const message = runtime.blockedFor(target, errorText, since);
    const current = tabs.get(targetId);
    if (current) {
      current.blocked = message;
      current.blockedUrl = message ? target : null;
    }
    return message;
  };

  runtime.blockedFor = (target, errorText, since) => {
    if (typeof since !== 'number' || typeof errorText !== 'string' || !BLOCKED_ERROR.test(errorText)) return null;
    let url;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const denials = shared ? shared.recentDenials?.() ?? [] : proxy.recentDenials();
    const at = Date.now();
    const matches = denials.filter((entry) => entry.host === host && entry.port === port && entry.at >= since && entry.at <= at);
    if (matches.length === 0 || matches.some((entry) => !entry.grantable)) return null;
    return blockedMessage(matches[0], proxyPolicy.configPath);
  };

  // browser.open without a tab never replaces the viewer's page: it opens a
  // background tab, unless the viewer is on an untouched blank tab. Either
  // way the page is the agent's, so browser.close may close it.
  runtime.agentOpenPage = async (tabId) => {
    if (shared) await ensureStarted();
    const known = new Set(tabs.keys());
    const current = await agentTab(tabId, { waitForPages: false });
    if (tabId !== undefined) return useTab(current);
    const untouched = current.url === 'about:blank' && !current.canGoBack && !current.canGoForward;
    const opened = untouched ? current : await openTab({ background: true, evictLater: true });
    agentTargets.delete(opened.targetId);
    agentTargets.add(opened.targetId);
    shared?.markAgentOpened(opened.targetId);
    return { ...(await useTab(opened)), created: !known.has(opened.targetId) };
  };

  runtime.settleTabLimit = async (targetId) => {
    await shared?.enforceTabLimit(owner, targetId);
  };

  // Without a tab, browser.close closes the agent's most recent one. A tab the
  // viewer or a page opened is refused, never closed.
  const closeTarget = async (targetId) => {
    shared?.expectClose(targetId);
    try {
      await cdp.send('Target.closeTarget', { targetId });
    } catch (error) {
      shared?.expectClose(targetId, false);
      throw error;
    }
  };

  runtime.agentCloseTab = async (tabId) => {
    await runtime.reopenSleeping();
    const targetId = tabId ?? [...agentTargets].at(-1);
    if (targetId === undefined) throw new Error('The agent has no tab of its own open in this chat\'s browser; browser.close closes only tabs browser.open opened.');
    if (!tabs.has(targetId)) throw new Error(`This chat's browser has no tab ${JSON.stringify(String(targetId))}. Use an id from browser.snapshot's tabs.`);
    if (!agentTargets.has(targetId)) throw new Error(`Tab ${JSON.stringify(targetId)} was not opened by the agent, so it stays open; browser.close closes only tabs browser.open opened.`);
    await closeTarget(targetId);
    removeTab(targetId);
    return targetId;
  };

  // The active tab decides; other tabs follow on a best-effort basis.
  runtime.setNativeSelectCompatibility = async (enabled) => {
    await runtime.ensurePage();
    const active = activeTab();
    await active.compatibility.setEnabled(enabled);
    nativeSelectEnabled = enabled;
    await Promise.allSettled([...tabs.values()]
      .filter((current) => current !== active)
      .map((current) => current.compatibility.setEnabled(enabled)));
  };

  const applyViewportToTabs = async () => {
    // Starting the browser can change the pixel ratio, so the size comes after.
    const page = await runtime.ensurePage();
    const viewport = effectiveViewport();
    // A page stopped by a dialog takes no new size until it is answered, and
    // the dock grows for the dialog, so its tab takes the size once it closes.
    const ready = [...tabs.values()].filter((current) => {
      current.viewportStale = current.dialog !== null;
      return !current.viewportStale;
    });
    if (ready.some((current) => current.sessionId === page.sessionId)) await applyViewport(page.cdp, page.sessionId, viewport);
    await Promise.allSettled(ready
      .filter((current) => current.sessionId !== page.sessionId)
      .map((current) => applyViewport(cdp, current.sessionId, viewport)));
  };

  // Chrome caps a screencast at its screen's pixel ratio, whatever a page
  // emulates, so the headless screen takes the viewer's ratio. Its size in CSS
  // pixels stays, so sites see only devicePixelRatio change, as on the
  // viewer's own display.
  const applyScale = async () => {
    if (requestedScale === scale || primaryScreen === false || !cdp) return;
    const next = requestedScale;
    try {
      if (!primaryScreen) {
        const [screen] = (await cdp.send('Emulation.getScreenInfos')).screenInfos;
        primaryScreen = { id: screen.id, width: screen.width, height: screen.height };
      }
      // Takes device pixels; getScreenInfos answers in CSS pixels.
      await cdp.send('Emulation.updateScreen', {
        screenId: primaryScreen.id,
        width: Math.round(primaryScreen.width * next),
        height: Math.round(primaryScreen.height * next),
        devicePixelRatio: next,
      });
    } catch {
      // Chrome before Emulation.updateScreen keeps 1x frames.
      primaryScreen ||= false;
      return;
    }
    scale = next;
    const viewport = effectiveViewport();
    await Promise.allSettled([...tabs.values()].map(async (current) => {
      if (current.dialog) {
        current.viewportStale = true;
        return;
      }
      // A live ratio change leaves a mobile page without a viewport tag at a
      // fraction of its 980px fallback width until the emulation starts over.
      if (viewport.mobile) await cdp.sendSession(current.sessionId, 'Emulation.clearDeviceMetricsOverride');
      await applyViewport(cdp, current.sessionId, viewport);
    }));
    await devtools?.resize(devtoolsSize());
  };

  runtime.configureViewport = async ({ mode, source, width, height, mobile }) => {
    viewportConfig = {
      ...viewportConfig,
      mode,
      source,
      fixed: mode === 'fixed' ? { width, height } : viewportConfig.fixed,
      mobile: typeof mobile === 'boolean' ? mobile : viewportConfig.mobile,
    };
    await applyViewportToTabs();
  };

  runtime.applyAgentViewport = (mode) => {
    const preset = presetViewport(mode);
    return preset
      ? runtime.configureViewport({ mode: 'fixed', source: 'agent', ...preset })
      : runtime.configureViewport({ mode: 'auto', source: 'agent', mobile: false });
  };

  runtime.releasePanel = async () => {
    if (!viewportConfig.panel) return false;
    viewportConfig = { ...viewportConfig, panel: null };
    if (viewportConfig.mode === 'auto') await applyViewportToTabs();
    await devtools?.resize(devtoolsSize());
    return true;
  };

  // The CSS size the viewer's panel can show. A fixed viewport keeps its own
  // size and the host letterboxes it.
  runtime.setPanelSize = async (size) => {
    viewportConfig = { ...viewportConfig, panel: { width: size.width, height: size.height } };
    requestedScale = viewerScale(size.scale);
    await applyScale();
    if (viewportConfig.mode === 'auto') await applyViewportToTabs();
    // DevTools always fill the panel, whatever size the page keeps.
    await devtools?.resize(devtoolsSize());
    const { width, height } = effectiveViewport();
    return { width, height };
  };

  // Dock commands return once Chrome accepts them; loading and history state
  // follow page events, so a slow page can still be stopped.
  runtime.command = async (name, parameters = {}) => {
    if (closed) throw new Error('Browser runtime is closed');
    await contextMenu.close();
    if (name === 'tab-new') {
      await openTab();
      return;
    }
    if (name === 'devtools') {
      if (parameters.open) {
        const page = await runtime.ensurePage();
        if (devtools.targetId === page.targetId) return;
        await devtools.open(page.targetId, { size: devtoolsSize(), colorScheme: parameters.colorScheme }).catch(async (error) => {
          await devtools.close();
          throw error;
        });
      } else {
        await devtools?.close();
      }
      surface.retarget();
      notifyTabs();
      return;
    }
    if (name === 'tab-select' || name === 'tab-close') {
      const selected = tabs.get(parameters.tabId);
      if (!selected) throw new Error('That tab is no longer open');
      if (name === 'tab-select') {
        await activate(selected);
        return;
      }
      await closeTarget(selected.targetId);
      removeTab(selected.targetId);
      return;
    }
    const page = await runtime.ensurePage();
    const current = activeTab();
    const send = (method, params) => page.cdp.sendSession(page.sessionId, method, params);
    if (name === 'navigate') {
      const url = new URL(parameters.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Open an absolute http(s) URL');
      runtime.clearConsoleProblems();
      const startedAt = runtime.markNavigation(current);
      const result = await send('Page.navigate', { url: url.href });
      if (result.errorText) {
        const blocked = runtime.navigationBlocked(page.targetId, url.href, result.errorText, startedAt);
        if (blocked) throw new Error(blocked);
        throw new Error(`Navigation failed: ${result.errorText}`);
      }
    } else if (name === 'back' || name === 'forward') {
      const history = await send('Page.getNavigationHistory');
      const entry = history.entries?.[history.currentIndex + (name === 'back' ? -1 : 1)];
      if (!entry) throw new Error(name === 'back' ? 'There is nothing to go back to' : 'There is nothing to go forward to');
      await send('Page.navigateToHistoryEntry', { entryId: entry.id });
    } else if (name === 'reload') {
      runtime.clearConsoleProblems();
      await send('Page.reload');
    } else if (name === 'stop') {
      // Chrome refuses Page.stopLoading until a cross-document navigation
      // commits. The document's own stop, from a world the page cannot patch,
      // covers that window.
      await send('Page.stopLoading').catch(async () => {
        const world = await send('Page.createIsolatedWorld', { frameId: current.mainFrameId, worldName: 'openchamber-stop' });
        await send('Runtime.evaluate', { contextId: world.executionContextId, expression: 'window.stop()' });
      });
    } else {
      throw new Error(`Unsupported browser command: ${name}`);
    }
    await refreshNavigation(current);
  };

  const execute = createBrowserActions(runtime);
  const surface = createSurface(runtime);

  // Text copied in the shared browser, for the dock to put on the viewer's clipboard.
  let copyRequest = null;
  const offerCopy = (text, { devtools = false } = {}) => {
    copyRequest = { id: crypto.randomUUID(), text: text.length > GUEST_CLIPBOARD_TEXT_MAX ? null : text, at: Date.now(), devtools };
  };
  const contextMenu = createContextMenu({
    navigationState: () => ({ canGoBack: runtime.canGoBack, canGoForward: runtime.canGoForward }),
    readSelection: () => surface.clipboard(),
    onAction: (action, selection) => {
      if (action === 'back' || action === 'forward' || action === 'reload') {
        void runtime.command(action).catch(() => {});
      } else if (action === 'copy') {
        offerCopy(selection);
      }
    },
  });
  runtime.contextMenu = contextMenu;

  const inspector = createInspector({ send: (sessionId, method, params) => cdp.sendSession(sessionId, method, params) });
  runtime.inspector = inspector;
  runtime.inspectorStart = async () => {
    await runtime.ensurePage();
    return inspector.start(activeTab());
  };

  const agentDownloadNote = async (item) => {
    const serverPath = item.state === 'done' ? await downloads.serverPath(downloadKey, item.id).catch(() => null) : null;
    return {
      name: item.name,
      state: item.state,
      receivedBytes: item.receivedBytes,
      ...(item.totalBytes ? { totalBytes: item.totalBytes } : {}),
      ...(serverPath ? { path: serverPath } : {}),
      ...(item.savedPath ? { savedPath: item.savedPath } : {}),
    };
  };
  const agentDownloadNotes = async (action, startedAt) => {
    if (action === 'browser.click' || action === 'browser.open') await downloads.waitForBegin(downloadKey, startedAt, DOWNLOAD_BEGIN_GRACE_MS);
    const started = downloads.since(downloadKey, startedAt);
    const recent = action === 'browser.snapshot' ? downloads.list(downloadKey).slice(0, 10) : [];
    return {
      ...(started.length > 0 ? { downloadsStarted: await Promise.all(started.map(agentDownloadNote)) } : {}),
      ...(recent.length > 0 ? { downloads: await Promise.all(recent.map(agentDownloadNote)) } : {}),
    };
  };

  runtime.perform = (action, parameters, callerSignal) => {
    if (closed) return Promise.reject(new Error('Browser runtime is closed'));
    if (runtime.controller === 'user') {
      return Promise.reject(new Error('The user controls the browser. Wait for them to hand control back.'));
    }
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, shutdownController.signal])
      : shutdownController.signal;
    const operation = actionQueue.catch(() => {}).then(async () => {
      signal.throwIfAborted();
      if (runtime.controller === 'user') {
        throw new Error('The user controls the browser. Wait for them to hand control back.');
      }
      await contextMenu.close();
      runtime.agentActive = true;
      const dialogs = [];
      actionDialogs = dialogs;
      // A dialog nobody answered would stop the page under the agent.
      for (const current of tabs.values()) if (current.dialog) answerForAgent(current);
      const actionStartedAt = Date.now();
      try {
        let data;
        try {
          data = await execute(action, parameters, signal);
        } catch (error) {
          if (action !== 'browser.open') throw error;
          const notes = await agentDownloadNotes(action, actionStartedAt);
          if (!notes.downloadsStarted) throw error;
          return { opened: false, ...notes };
        }
        const acted = tabs.get(data?.tabId ?? parameters?.tabId ?? lastUsedTargetId) ?? activeTab();
        await acted?.compatibility.whenIdle();
        const downloadNotes = await agentDownloadNotes(action, actionStartedAt);
        return {
          ...data,
          ...downloadNotes,
          ...(dialogs.length > 0 ? { dialogs } : {}),
          ...(acted?.fileChooser ? { fileChooser: AGENT_FILE_CHOOSER_NOTE } : {}),
        };
      } finally {
        runtime.agentActive = false;
        servingTargetId = null;
        actionDialogs = null;
      }
    });
    actionQueue = operation;
    return operation;
  };

  runtime.answerDialog = async (accept, promptText) => {
    const current = activeTab();
    if (!current?.dialog) throw new Error('The page has no dialog open');
    await answerDialog(current, accept, current.dialog.type === 'prompt' && accept ? promptText ?? '' : undefined);
  };
  const chooserTab = (chooserId) => {
    const current = activeTab();
    if (!current?.fileChooser || current.fileChooser.id !== chooserId) throw new Error('The page\'s file chooser is no longer open');
    return current;
  };
  const ownUpload = (uploadId) => {
    const upload = uploads.get(uploadId);
    if (upload?.owner !== uploadOwner) throw new Error('That upload is no longer open');
    return upload;
  };
  runtime.uploadBinding = (uploadId) => {
    const upload = uploads.get(uploadId);
    return upload?.owner === uploadOwner ? upload.binding : null;
  };
  runtime.uploadStart = async (chooserId, files, binding = null) => {
    const current = chooserTab(chooserId);
    if (!current.fileChooser.multiple && files.length !== 1) throw new Error('This file input takes one file');
    return uploads.start({ owner: uploadOwner, tabId: current.targetId, chooserId, binding }, files);
  };
  runtime.uploadChunk = async (uploadId, fileIndex, offset, bytes) => {
    chooserTab(ownUpload(uploadId).chooserId);
    await uploads.chunk(uploadId, fileIndex, offset, bytes);
  };
  runtime.uploadFinish = async (uploadId, stillAllowed = () => {}) => {
    const upload = ownUpload(uploadId);
    const current = chooserTab(upload.chooserId);
    const chooser = current.fileChooser;
    const files = await uploads.finish(uploadId);
    try {
      await stillAllowed();
      if (closed || tabs.get(current.targetId) !== current || activeTab() !== current || current.fileChooser !== chooser) {
        throw new Error('The page\'s file chooser is no longer open');
      }
      current.fileChooser = null;
      await cdp.sendSession(current.sessionId, 'DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId });
    } catch (error) {
      await uploads.discard(uploadId);
      throw error;
    }
  };
  runtime.uploadCancel = async ({ chooserId, uploadId }) => {
    if (uploadId !== undefined) {
      ownUpload(uploadId);
      await uploads.cancel(uploadId);
      return;
    }
    const current = chooserTab(chooserId);
    current.fileChooser = null;
    await uploads.discardUnfinished({ owner: uploadOwner, chooserId });
  };
  runtime.surfaceFrame = (request) => surface.frame(request);
  runtime.surfaceInput = (events, theme, scale) => surface.input(events, theme, scale);
  runtime.surfacePaste = (text) => surface.paste(text);
  runtime.surfaceControl = (controller) => surface.control(controller);
  runtime.surfaceResize = (size) => surface.resize(size);
  // DevTools copy some things themselves on Cmd/Ctrl+C, such as a selected
  // element in Elements; the host reads right after the chord, so that copy
  // goes out here instead of through the dock.
  runtime.surfaceClipboard = async () => {
    if (copyRequest?.devtools && copyRequest.text && Date.now() - copyRequest.at < 1_000) {
      const { text } = copyRequest;
      copyRequest = null;
      return text;
    }
    return surface.clipboard();
  };
  runtime.onDead = (listener) => {
    deathListeners.add(listener);
    return () => deathListeners.delete(listener);
  };
  runtime.onTabsChanged = (listener) => {
    tabListeners.add(listener);
    return () => tabListeners.delete(listener);
  };
  runtime.downloads = {
    list: () => downloads.list(downloadKey),
    keptForDays: downloads.keptForDays,
    save: (id) => downloads.saveToProject(downloadKey, id),
    remove: (id) => downloads.remove(downloadKey, id),
    cancel: (id) => downloads.cancel(downloadKey, id),
  };
  runtime.connect = ensureStarted;
  runtime.close = async ({ closeTabs = false } = {}) => {
    if (closed) return;
    let closeTabsError = null;
    closed = true;
    for (const cleanup of permissionCleanup.splice(0)) cleanup();
    shutdownController.abort(new DOMException('Browser runtime stopped', 'AbortError'));
    if (shared) {
      for (const cleanup of sharedCleanup.splice(0)) cleanup();
      await Promise.race([devtools?.dispose(), new Promise((resolve) => setTimeout(resolve, 2_000).unref?.())]);
      cdp?.close();
      if (closeTabs) closeTabsError = await shared.closeOwnerTabs(key).then(() => null, (error) => error);
    } else {
      // This Chrome serves this runtime alone, so nothing in it needs undoing.
      // Stopping it first keeps it from outliving a service the host is about to
      // kill, and fails the CDP calls that the work below may still wait on.
      await chrome.close();
      cdp?.close();
    }
    await devtools?.dispose();
    await surface.close();
    inspector.close();
    await pagePromise?.catch(() => {});
    await actionQueue.catch(() => {});
    eventCleanup?.();
    for (const current of tabs.values()) clearTimeout(current.navigationTimer);
    await proxy?.close();
    if (sharedUploads) await uploads.release(uploadOwner);
    else await uploads.close();
    if (!sharedDownloads) await downloads.close();
    contextId = null;
    tabs.clear();
    sessions.clear();
    activeTargetId = null;
    if (closeTabsError) throw closeTabsError;
  };

  return runtime;
};
