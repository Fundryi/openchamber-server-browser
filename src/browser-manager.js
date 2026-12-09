import { InspectorError } from './inspector.js';
import { PASTE_NEEDS_FIELD } from './surface.js';
import { cssSize } from './viewports.js';

const DEFAULT_MAX_SCOPES = 4;
const DEFAULT_IDLE_MS = 5 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 60_000;
// A scope can make room for a new one after this long without activity.
const EVICTABLE_AFTER_MS = 60_000;
export const VIEWER_GONE_MS = 15_000;
export const VIEWER_INPUT_QUIET_MS = 60_000;
export const DESKTOP_NOTE = 'No separate Chrome window: this Chrome lives only in this panel. On this computer, agents can use your own Chrome through browse.';

const scopeId = ({ directory, sessionId }) => JSON.stringify([directory, sessionId]);
const UNASSIGNED_ID = scopeId({ directory: '', sessionId: '' });

const knownScope = (context) => (
  context
  && typeof context.directory === 'string'
  && context.directory.length > 0
  && typeof context.sessionId === 'string'
  && context.sessionId.length > 0
);

export const createBrowserManager = ({
  createRuntime,
  maxScopes = DEFAULT_MAX_SCOPES,
  idleMs = DEFAULT_IDLE_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  // Called with the chats that have a browser whenever one opens or closes.
  onSessionsChanged = () => {},
  shared = null,
  permissionStore = null,
  platform = process.platform,
}) => {
  const desktopNote = platform === 'darwin' || platform === 'win32' ? DESKTOP_NOTE : null;
  if (typeof createRuntime !== 'function') throw new Error('createBrowserManager requires a runtime factory');
  if (!Number.isInteger(maxScopes) || maxScopes < 1) throw new Error('maxScopes must be a positive integer');

  const scopes = new Map();
  let selectedScopeId = null;
  let controller = 'none';
  // The viewer holding control, from the host's control notices and its input.
  let controllingViewer = null;
  let operationQueue = Promise.resolve();
  let frameState = null;
  let frameSequence = 0;
  const scaleChanges = [];
  const scaleAt = (sequence) => scaleChanges.findLast((change) => change.sequence <= sequence);
  let viewGeneration = 0;
  const frameControllers = new Set();
  const selectionWaiters = new Set();
  // The host reports the panel in device pixels when its CSS size changes; the
  // dock reports the ratio. Pages keep the CSS size worked out when the host
  // measured, so a ratio change alone (a window moving to another display)
  // does not shrink them. Only a panel measured before the first ratio report
  // is worked out again when that report arrives. The ratio goes along as
  // scale, at which pages and DevTools render.
  let surfaceViewport = null;
  let surfaceSize = null;
  let devicePixelRatio = null;
  let viewerTheme = null;
  let closed = false;
  let notice = null;
  let performing = 0;
  let viewerSeenAt = -Infinity;
  let lastInputAt = null;
  let shownScope = { id: null, ready: null };

  const enqueue = (operation) => {
    const pending = operationQueue.catch(() => {}).then(operation);
    operationQueue = pending;
    return pending;
  };

  // Agent actions, dock commands, input, and a viewer's frame requests keep a
  // scope alive; the idle sweep and the scope bound look at this.
  const touch = (entry) => {
    if (entry) entry.lastActivityAt = now();
  };

  const selected = () => selectedScopeId ? scopes.get(selectedScopeId) ?? null : null;

  const viewerSeen = () => {
    viewerSeenAt = now();
  };
  const viewerAttached = () => frameControllers.size > 0
    || selectionWaiters.size > 0
    || now() - viewerSeenAt < VIEWER_GONE_MS;

  // Viewers act on the picture they last drew, named by our frame sequence. A
  // view is the visible scope, its active tab, and whether its DevTools show;
  // input or a dock command made on a frame of an earlier view is refused so it
  // cannot land in this one.
  let view = { key: null, firstSequence: 1 };
  const observeView = () => {
    const entry = selected();
    const key = entry
      ? JSON.stringify([entry.id, entry.runtime.tabs?.find((tab) => tab.active)?.id ?? null, entry.runtime.devtoolsOpen === true])
      : null;
    if (key !== view.key) view = { key, firstSequence: frameSequence + 1 };
  };
  const shownEarlierView = (frameSeq) => {
    observeView();
    // 0 means the viewer has drawn nothing yet, so it acted on no picture.
    return Number.isInteger(frameSeq) && frameSeq > 0 && frameSeq < view.firstSequence;
  };

  const finishSelectionWaiter = (waiter, error = null) => {
    if (!selectionWaiters.delete(waiter)) return;
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener('abort', waiter.onAbort);
    if (error) waiter.reject(error);
    else waiter.resolve(null);
  };

  const select = (entry) => {
    if (selectedScopeId === entry.id) return;
    for (const pending of frameControllers) pending.abort();
    selectedScopeId = entry.id;
    frameState = null;
    viewGeneration += 1;
    for (const waiter of selectionWaiters) finishSelectionWaiter(waiter);
  };

  const reportSessions = () => onSessionsChanged(Array.from(scopes.values(), (entry) => entry.sessionId).filter(Boolean));

  const removeScope = (entry, closeTabs = false) => {
    scopes.delete(entry.id);
    reportSessions();
    if (selectedScopeId === entry.id) {
      for (const pending of frameControllers) pending.abort();
      selectedScopeId = null;
      frameState = null;
      viewGeneration += 1;
    }
    return entry.runtime.close({ closeTabs });
  };

  // With the visible browser closed, the one used last comes forward instead
  // of an empty panel. A failed resize leaves it at its last size.
  const selectLatest = () => {
    if (selectedScopeId) return null;
    const latest = [...scopes.values()].reduce((best, candidate) => (!best || candidate.lastActivityAt > best.lastActivityAt ? candidate : best), null);
    if (!latest) return null;
    select(latest);
    return surfaceSize && viewerAttached() ? latest.runtime.surfaceResize(surfaceSize).catch(() => {}) : null;
  };

  const ensureScope = async (context) => {
    if (!knownScope(context)) {
      throw new Error('Browser actions require both project and chat context; this host did not provide them');
    }
    return addScope(scopeId(context), context);
  };

  const addScope = async (id, context, label = null) => {
    const existing = scopes.get(id);
    if (existing) {
      return existing;
    }
    if (!shared && scopes.size >= maxScopes) {
      const oldest = [...scopes.values()]
        .filter((candidate) => now() - candidate.lastActivityAt >= EVICTABLE_AFTER_MS)
        .reduce((best, candidate) => (!best || candidate.lastActivityAt < best.lastActivityAt ? candidate : best), null);
      if (!oldest) {
        throw new Error(`The browser scope limit (${maxScopes}) is in use by chats active in the last minute; try again shortly`);
      }
      await removeScope(oldest);
      // Shutdown may have begun meanwhile, and it closes only the scopes it saw.
      if (closed) throw new Error('Browser manager is closed');
    }
    const entry = {
      id,
      directory: context.directory,
      sessionId: context.sessionId,
      label,
      runtime: createRuntime(label ? null : context),
      lastActivityAt: now(),
      // Times the user handed this browser back; the handback wait compares them.
      handbacks: 0,
    };
    scopes.set(id, entry);
    reportSessions();
    if (notice && scopeId(notice) === id) notice = null;
    entry.runtime.onDead(() => enqueue(async () => {
      if (scopes.get(id) !== entry) return;
      notice = {
        directory: entry.directory,
        sessionId: entry.sessionId,
        message: shared
          ? 'The connection to Chrome closed. It reconnects, or starts Chrome again with this chat\'s tabs.'
          : 'Chrome stopped unexpectedly. The next browser action in this chat starts a new browser.',
      };
      await removeScope(entry);
      await selectLatest();
      if (shared) void shared.ensure().then(syncScopes, () => {});
    }).catch(() => {}));
    // A tab switch changes what the dock commands act on, like a scope switch.
    entry.runtime.onTabsChanged(() => {
      if (selectedScopeId === entry.id) viewGeneration += 1;
    });
    if (!selectedScopeId) {
      select(entry);
      // The viewer's panel may have been measured before this scope existed.
      if (surfaceSize && viewerAttached()) await entry.runtime.surfaceResize(surfaceSize);
      else if (surfaceSize) entry.panelReleased = true;
    }
    return entry;
  };

  const requireSelected = () => {
    const entry = selected();
    if (!entry) throw new Error('No browser scope is available yet');
    return entry;
  };

  const requireInspectable = () => {
    const entry = selected();
    if (!entry) throw new InspectorError('UNAVAILABLE');
    touch(entry);
    return entry;
  };

  // Dock commands run while nobody holds the picture, or for the viewer that
  // does, and never for a toolbar that acted on a picture of an earlier view.
  const requireDockAccess = ({ viewer = null, frameSeq = null } = {}) => {
    if (controller !== 'none' && !(controller === 'user' && viewer !== null && viewer === controllingViewer)) {
      throw new Error('Dock controls are available only while the shared surface is idle or to the viewer in control');
    }
    if (shownEarlierView(frameSeq)) throw new Error('The browser view changed before the dock command ran');
  };

  const requireGeneration = (expectedGeneration) => {
    if (expectedGeneration !== viewGeneration) {
      throw new Error('The browser view changed before the dock command ran');
    }
  };

  // The page runs no script while its dialog is open, so a request that needs
  // it would outlive OpenChamber's request timeout, which restarts the service.
  const requireNoDialog = (entry, error = new Error('The page is waiting for an answer to its dialog; answer it in the panel first')) => {
    if (entry.runtime.dialog) throw error;
    return entry;
  };

  const downloadsOf = (entry) => (entry?.runtime.downloads
    ? { items: entry.runtime.downloads.list(), keptForDays: entry.runtime.downloads.keptForDays }
    : { items: [], keptForDays: null });
  const downloadScope = (id) => {
    const entry = scopes.get(id);
    if (!entry?.runtime.downloads) throw new Error('That browser scope no longer exists');
    return entry;
  };

  const permissionsOf = () => {
    const store = selected()?.runtime.permissionStore ?? permissionStore;
    if (!store) throw new Error('No browser scope is available yet');
    return store;
  };

  const dockCommand = (name, parameters, expectedGeneration, access) => enqueue(async () => {
    requireDockAccess(access);
    requireGeneration(expectedGeneration);
    const entry = requireSelected();
    touch(entry);
    await entry.runtime.command(name, parameters);
  });

  const syncScopes = () => enqueue(async () => {
    if (closed || !shared) return;
    const { owners, unassigned } = shared.owners();
    const added = [];
    for (const owner of owners) {
      if (!scopes.has(scopeId(owner))) added.push(await addScope(scopeId(owner), owner));
    }
    if (unassigned > 0 && !scopes.has(UNASSIGNED_ID)) {
      added.push(await addScope(UNASSIGNED_ID, { directory: '', sessionId: '' }, 'Browser'));
    } else if (unassigned === 0 && scopes.has(UNASSIGNED_ID)) {
      await removeScope(scopes.get(UNASSIGNED_ID));
      await selectLatest();
    }
    for (const entry of added) void entry.runtime.connect?.().catch(() => {});
  });
  if (shared) {
    shared.subscribe((event) => {
      if (event.type === 'ready' || (event.type === 'removed' && event.key === null)) void syncScopes().catch(() => {});
      if (event.type !== 'assigned') return;
      const id = event.key ?? UNASSIGNED_ID;
      if (!scopes.has(id)) void syncScopes().catch(() => {});
    });
    shared.protect(() => (viewerAttached() || controller === 'user' ? [selected()?.runtime.activeTargetId] : []));
    shared.whenIdle?.(() => performing === 0 && (lastInputAt === null || now() - lastInputAt >= VIEWER_INPUT_QUIET_MS));
  }

  let sweepTimer = null;
  const sweepIdleScopes = () => enqueue(async () => {
    const cutoff = now() - idleMs;
    await Promise.all([...scopes.values()].filter((entry) => entry.lastActivityAt <= cutoff).map(removeScope));
    await selectLatest();
  });
  const scheduleSweep = () => {
    if (closed || shared) return;
    sweepTimer = setTimer(() => {
      sweepTimer = null;
      void sweepIdleScopes().catch(() => {}).finally(scheduleSweep);
    }, IDLE_SWEEP_INTERVAL_MS);
    sweepTimer?.unref?.();
  };
  scheduleSweep();

  return {
    get agentActive() {
      return selected()?.runtime.agentActive === true;
    },
    perform(action, parameters, signal, context) {
      return enqueue(async () => {
        if (closed) throw new Error('Browser manager is closed');
        if (controller === 'user') {
          throw new Error('The user controls the browser. Wait for them to hand control back: the openchamber tool\'s wait.start with source "server-browser/handback" wakes this chat when they do.');
        }
        const entry = await ensureScope(context);
        touch(entry);
        performing += 1;
        try {
          if (!viewerAttached() && await entry.runtime.releasePanel?.()) entry.panelReleased = true;
          return await entry.runtime.perform(action, parameters, signal);
        } finally {
          performing -= 1;
          touch(entry);
        }
      });
    },
    state({ viewer = null } = {}, { problems = false } = {}) {
      return {
        controller,
        // Whether the viewer asking holds control, so its dock can act.
        viewerInControl: controller === 'user' && viewer !== null && viewer === controllingViewer,
        selectedScopeId,
        generation: viewGeneration,
        notice: notice ? { ...notice } : null,
        ...(shared ? { browser: shared.status() } : {}),
        ...(desktopNote ? { desktopNote } : {}),
        copy: selected()?.runtime.copyRequest ?? null,
        downloads: downloadsOf(selected()),
        // The visible tab's errors and warnings, only for a dock whose console is open.
        ...(problems ? { consoleProblems: selected()?.runtime.consoleProblems?.() ?? [] } : {}),
        scopes: Array.from(scopes.values(), (entry) => ({
          id: entry.id,
          directory: entry.directory,
          sessionId: entry.sessionId,
          ...(entry.label ? { label: entry.label } : {}),
          selected: entry.id === selectedScopeId,
          url: entry.runtime.url ?? 'about:blank',
          title: entry.runtime.title ?? '',
          isLoading: entry.runtime.isLoading === true,
          canGoBack: entry.runtime.canGoBack === true,
          canGoForward: entry.runtime.canGoForward === true,
          nativeSelectCompatibility: entry.runtime.nativeSelectCompatibility === true,
          nativeSelectCompatibilityError: entry.runtime.nativeSelectCompatibilityError ?? '',
          devtools: entry.runtime.devtoolsOpen === true,
          tabs: entry.runtime.tabs ?? [],
          viewport: entry.runtime.viewportState ?? null,
          problems: entry.runtime.problemCounts ?? { errors: 0, warnings: 0 },
          agentActive: entry.runtime.agentActive === true,
          chromePid: entry.runtime.chromePid ?? null,
          handbacks: shared ? shared.handbacks(entry.id) : entry.handbacks,
          dialog: entry.runtime.dialog ?? null,
          fileChooser: entry.runtime.fileChooser ?? null,
          blocked: entry.runtime.blocked ?? null,
          blockedUrl: entry.runtime.blockedUrl ?? null,
          siteOrigin: entry.runtime.siteOrigin ?? null,
        })),
      };
    },
    // From the Work Status section, after the user confirmed. Not queued behind
    // an agent action: closing Chrome ends that action instead of waiting for it.
    closeScope(id) {
      const entry = scopes.get(id);
      if (!entry) return Promise.reject(new Error('This browser is already closed'));
      return Promise.all([removeScope(entry, true), selectLatest()]);
    },
    start() {
      if (!shared) return Promise.resolve();
      return shared.ensure().then(syncScopes);
    },
    get identity() {
      return shared?.identity ?? null;
    },
    handbackScope(id) {
      if (!shared) return null;
      if (!scopes.has(id) && shared.ready && !shared.owns(id)) return null;
      return { id, handbacks: shared.handbacks(id) };
    },
    closeSession(sessionId) {
      if (!shared) {
        return Promise.all([...scopes.values()].filter((entry) => entry.sessionId === sessionId).map((entry) => this.closeScope(entry.id)));
      }
      return enqueue(async () => {
        await shared.ensure().catch(() => {});
        await Promise.all([...scopes.values()].filter((entry) => entry.sessionId === sessionId).map((entry) => removeScope(entry, true)));
        await selectLatest();
        await shared.closeSession(sessionId);
      });
    },
    // A viewer opens the browser of the chat it is looking at, before any agent
    // action. The dock reports that chat; the host does not attest it per request.
    openScope(context, expectedGeneration, access) {
      return enqueue(async () => {
        if (closed) throw new Error('Browser manager is closed');
        requireDockAccess(access);
        requireGeneration(expectedGeneration);
        const entry = await ensureScope(context);
        touch(entry);
        if (selectedScopeId === entry.id) return;
        if (surfaceSize) await entry.runtime.surfaceResize(surfaceSize);
        requireDockAccess(access);
        select(entry);
        notice = null;
      });
    },
    selectScope(id, expectedGeneration, access) {
      return enqueue(async () => {
        requireDockAccess(access);
        requireGeneration(expectedGeneration);
        const entry = scopes.get(id);
        if (!entry) throw new Error('The selected browser scope no longer exists');
        if (surfaceSize) await entry.runtime.surfaceResize(surfaceSize);
        requireDockAccess(access);
        requireGeneration(expectedGeneration);
        select(entry);
        touch(entry);
        notice = null;
      });
    },
    navigate(url, expectedGeneration, access) {
      return dockCommand('navigate', { url }, expectedGeneration, access);
    },
    reload(expectedGeneration, access) {
      return dockCommand('reload', {}, expectedGeneration, access);
    },
    back(expectedGeneration, access) {
      return dockCommand('back', {}, expectedGeneration, access);
    },
    forward(expectedGeneration, access) {
      return dockCommand('forward', {}, expectedGeneration, access);
    },
    stop(expectedGeneration, access) {
      return dockCommand('stop', {}, expectedGeneration, access);
    },
    newTab(expectedGeneration, access) {
      return dockCommand('tab-new', {}, expectedGeneration, access);
    },
    selectTab(tabId, expectedGeneration, access) {
      return dockCommand('tab-select', { tabId }, expectedGeneration, access);
    },
    closeTab(tabId, expectedGeneration, access) {
      return dockCommand('tab-close', { tabId }, expectedGeneration, access);
    },
    setDevTools(open, expectedGeneration, access) {
      const colorScheme = viewerTheme ? (viewerTheme.dark ? 'dark' : 'light') : null;
      return dockCommand('devtools', { open, colorScheme }, expectedGeneration, access);
    },
    setViewport({ mode, width, height, mobile }, expectedGeneration, access) {
      return enqueue(async () => {
        requireDockAccess(access);
        requireGeneration(expectedGeneration);
        const entry = requireSelected();
        touch(entry);
        await entry.runtime.configureViewport({ mode, source: 'viewer', width, height, mobile });
      });
    },
    answerDialog(accept, promptText, expectedGeneration, access) {
      requireDockAccess(access);
      requireGeneration(expectedGeneration);
      const entry = requireSelected();
      touch(entry);
      return entry.runtime.answerDialog(accept, promptText);
    },
    downloads(id) {
      return downloadsOf(downloadScope(id));
    },
    async downloadOperation(operation, id, downloadId) {
      const entry = downloadScope(id);
      if (operation === 'save') return entry.runtime.downloads.save(downloadId);
      if (operation === 'remove') await entry.runtime.downloads.remove(downloadId);
      else await entry.runtime.downloads.cancel(downloadId);
      return { ok: true };
    },
    async upload(operation, parameters, access) {
      const requireUploader = () => {
        if (controller !== 'user' || access?.viewer == null || access.viewer !== controllingViewer) {
          throw new Error('Only the viewer in control of the page can upload files to it');
        }
        requireDockAccess(access);
        return requireSelected();
      };
      const entry = requireUploader();
      touch(entry);
      if (parameters.uploadId === undefined) {
        requireGeneration(parameters.generation);
        if (operation === 'cancel') return entry.runtime.uploadCancel({ chooserId: parameters.chooserId });
        const binding = { viewer: access.viewer, generation: viewGeneration, scopeId: entry.id };
        return entry.runtime.uploadStart(parameters.chooserId, parameters.files, binding);
      }
      const binding = entry.runtime.uploadBinding(parameters.uploadId);
      if (!binding) throw new Error('That upload is no longer open');
      const stillBound = () => {
        if (requireUploader() !== entry || binding.viewer !== access.viewer || binding.scopeId !== selectedScopeId) {
          throw new Error('Only the viewer in control of the page can upload files to it');
        }
        requireGeneration(binding.generation);
      };
      stillBound();
      if (operation === 'chunk') return entry.runtime.uploadChunk(parameters.uploadId, parameters.file, parameters.offset, parameters.bytes);
      if (operation === 'finish') return entry.runtime.uploadFinish(parameters.uploadId, stillBound);
      return entry.runtime.uploadCancel({ uploadId: parameters.uploadId });
    },
    permissions(origin) {
      return permissionsOf().view(origin);
    },
    async setPermission(origin, name, setting) {
      const store = permissionsOf();
      await store.set(origin, name, setting);
      return store.view(origin);
    },
    setViewerTheme(theme) {
      viewerTheme = theme;
    },
    setDevicePixelRatio(ratio) {
      return enqueue(async () => {
        if (ratio === devicePixelRatio) return;
        const measuredWithoutRatio = devicePixelRatio === null;
        devicePixelRatio = ratio;
        if (!measuredWithoutRatio || !surfaceViewport) return;
        surfaceSize = { ...cssSize(surfaceViewport, ratio), scale: ratio, device: surfaceViewport };
        const entry = selected();
        if (entry) await entry.runtime.surfaceResize(surfaceSize);
      });
    },
    setNativeSelectCompatibility(enabled, expectedGeneration, access) {
      return enqueue(async () => {
        requireDockAccess(access);
        requireGeneration(expectedGeneration);
        const entry = requireNoDialog(requireSelected());
        touch(entry);
        const previous = entry.runtime.nativeSelectCompatibility === true;
        await entry.runtime.setNativeSelectCompatibility(enabled);
        try {
          requireDockAccess(access);
          requireGeneration(expectedGeneration);
        } catch (error) {
          await entry.runtime.setNativeSelectCompatibility(previous);
          throw error;
        }
      });
    },
    async surfaceFrame({ after, wait, signal }) {
      const entry = selected();
      if (closed) return null;
      signal?.throwIfAborted();
      if (!entry) {
        if (wait === 0) return null;
        return new Promise((resolve, reject) => {
          const waiter = { signal, resolve, reject, timer: null, onAbort: null };
          waiter.onAbort = () => finishSelectionWaiter(
            waiter,
            signal.reason ?? new DOMException('Frame request cancelled', 'AbortError'),
          );
          waiter.timer = setTimeout(() => finishSelectionWaiter(waiter), wait);
          waiter.timer.unref?.();
          signal?.addEventListener('abort', waiter.onAbort, { once: true });
          selectionWaiters.add(waiter);
          if (signal?.aborted) waiter.onAbort();
        });
      }
      touch(entry);
      if (!viewerAttached() || shownScope.id !== entry.id) {
        shownScope = { id: entry.id, ready: entry.runtime.reopenSleeping?.().catch(() => {}) ?? null };
      }
      viewerSeen();
      await shownScope.ready;
      if (entry.panelReleased && surfaceSize) {
        entry.panelReleased = false;
        await entry.runtime.surfaceResize(surfaceSize).catch(() => {});
      }
      const generation = viewGeneration;
      const current = frameState?.scopeId === entry.id ? frameState : null;
      if (current?.frame && current.sequence > after) return current.frame;
      const switchController = new AbortController();
      frameControllers.add(switchController);
      const combinedSignal = signal
        ? AbortSignal.any([signal, switchController.signal])
        : switchController.signal;
      let frame;
      try {
        frame = await entry.runtime.surfaceFrame({
          after: current?.sourceSequence ?? 0,
          wait,
          signal: combinedSignal,
        });
      } catch (error) {
        if (switchController.signal.aborted) return null;
        throw error;
      } finally {
        frameControllers.delete(switchController);
        viewerSeen();
      }
      if (!frame || selectedScopeId !== entry.id || viewGeneration !== generation) return null;
      const published = frameState?.scopeId === entry.id ? frameState : null;
      if (published && frame.sequence <= published.sourceSequence) return null;
      observeView();
      frameSequence = Math.max(frameSequence + 1, after + 1);
      const wrapped = { ...frame, sequence: frameSequence };
      const scale = frame.inputScale ?? null;
      const last = scaleChanges.at(-1)?.scale;
      if (!scaleChanges.length || last?.x !== scale?.x || last?.y !== scale?.y) {
        scaleChanges.push({ sequence: frameSequence, scale });
        if (scaleChanges.length > 8) scaleChanges.shift();
      }
      frameState = {
        scopeId: entry.id,
        sourceSequence: frame.sequence,
        sequence: frameSequence,
        frame: wrapped,
      };
      return wrapped;
    },
    surfaceInput(events, { viewer = null, frameSeq = null } = {}) {
      viewerSeen();
      lastInputAt = now();
      controller = 'user';
      // The host sends input only from the viewer in control, ahead of its control notice.
      if (viewer) controllingViewer = viewer;
      return enqueue(async () => {
        const entry = requireSelected();
        const drawn = Number.isInteger(frameSeq) && frameSeq > 0;
        const change = drawn ? scaleAt(frameSeq) : null;
        if (shownEarlierView(frameSeq) || (drawn && !change)) {
          throw new Error('The browser view changed before this input arrived');
        }
        touch(entry);
        const { runtime } = entry;
        await runtime.surfaceControl('user');
        return runtime.surfaceInput(events, viewerTheme, change?.scale ?? null);
      });
    },
    // What the user types in the dock's own field, for a phone whose keyboard
    // the picture cannot open. It lands where the page's focus is, so only the
    // viewer holding control types; the tap that focused a field took it.
    typeText(events, expectedGeneration, access = {}) {
      lastInputAt = now();
      return enqueue(async () => {
        if (controller !== 'user' || !access.viewer || access.viewer !== controllingViewer) {
          throw new Error('Tap the page to take control, then type');
        }
        requireDockAccess(access);
        requireGeneration(expectedGeneration);
        const entry = requireSelected();
        touch(entry);
        await entry.runtime.surfaceInput(events, viewerTheme);
      });
    },
    pasteText(text, access = {}) {
      lastInputAt = now();
      return enqueue(async () => {
        if (controller !== 'user' || !access.viewer || access.viewer !== controllingViewer) {
          throw new Error(PASTE_NEEDS_FIELD);
        }
        const entry = requireSelected();
        touch(entry);
        await entry.runtime.surfacePaste(text);
      });
    },
    surfaceControl(nextController, viewer = null) {
      return enqueue(() => {
        if (controller === 'user' && nextController !== 'user') {
          const entry = selected();
          if (entry && shared) void shared.addHandback(entry.id).catch(() => {});
          else if (entry) entry.handbacks += 1;
        }
        controller = nextController;
        controllingViewer = nextController === 'user' ? viewer ?? controllingViewer : null;
        return selected()?.runtime.surfaceControl(nextController);
      });
    },
    surfaceResize(size) {
      viewerSeen();
      return enqueue(() => {
        surfaceViewport = size;
        surfaceSize = { ...cssSize(size, devicePixelRatio ?? 1), scale: devicePixelRatio ?? 1, device: size };
        return requireSelected().runtime.surfaceResize(surfaceSize);
      });
    },
    // The inspector page follows the visible scope. Its calls stay out of the
    // operation queue so polling never waits behind an agent action; a new
    // selection answers CAPTURE_GONE and the page starts a fresh capture.
    inspectorStart() {
      return requireNoDialog(requireInspectable(), new InspectorError('DIALOG_OPEN')).runtime.inspectorStart();
    },
    inspectorEvents(captureId, after) {
      return requireInspectable().runtime.inspector.events(captureId, after);
    },
    inspectorClear(captureId, scope) {
      requireInspectable().runtime.inspector.clear(captureId, scope);
    },
    inspectorStop(captureId) {
      selected()?.runtime.inspector.stop(captureId);
    },
    inspectorEvaluate(captureId, expression) {
      const entry = requireNoDialog(requireInspectable(), new InspectorError('DIALOG_OPEN'));
      if (controller === 'agent') throw new InspectorError('AGENT_ACTIVE');
      return entry.runtime.inspector.evaluate(captureId, expression);
    },
    inspectorRequest(captureId, entryId, includeBody) {
      return requireInspectable().runtime.inspector.request(captureId, entryId, includeBody);
    },
    viewerStatus() {
      return { attached: viewerAttached(), lastInputAt: lastInputAt === null ? null : new Date(lastInputAt).toISOString() };
    },
    surfaceClipboard() {
      // Nothing to copy while a dialog stops the page; the viewer's clipboard stays.
      return enqueue(() => {
        const { runtime } = requireSelected();
        return runtime.dialog ? null : runtime.surfaceClipboard();
      });
    },
    close({ deadline } = {}) {
      if (closed) return operationQueue;
      closed = true;
      if (sweepTimer) clearTimer(sweepTimer);
      sweepTimer = null;
      for (const pending of frameControllers) pending.abort();
      for (const waiter of selectionWaiters) finishSelectionWaiter(waiter);
      // Not behind queued work: a closing runtime stops its Chrome and fails
      // what is still waiting on it, and the host kills the service a few
      // seconds after asking it to stop.
      const closing = Promise.allSettled(Array.from(scopes.values(), (entry) => entry.runtime.close()));
      const sharedClosing = shared ? shared.close(deadline ? { deadline } : {}) : Promise.resolve();
      const cleared = enqueue(async () => {
        await closing;
        scopes.clear();
        selectedScopeId = null;
        frameState = null;
      });
      return Promise.all([cleared, sharedClosing]).then(() => {});
    },
  };
};
