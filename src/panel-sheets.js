const SVG = 'http://www.w3.org/2000/svg';

export const icon = (paths) => {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of Object.entries({
    viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) svg.setAttribute(name, value);
  for (const d of paths) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
};

export const ICONS = Object.freeze({
  x: ['M7 7l10 10', 'M17 7 7 17'],
  site: ['M3 8h3.5M11.5 8H21M3 16h9.5M17.5 16H21', 'M9 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z', 'M15 13.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z'],
  download: ['M12 4v11', 'm7 10 5 5 5-5', 'M5 20h14'],
});

export const formatBytes = (bytes) => {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
};

export const siteHost = (origin) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin ?? '';
  }
};

const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const pill = (label) => {
  const button = element('button', 'dialog-button', label);
  button.type = 'button';
  return button;
};

const closeButton = (label) => {
  const button = element('button', 'page-tab-close');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(ICONS.x));
  return button;
};

const responseError = (result) => {
  try {
    const error = JSON.parse(result.body)?.error;
    if (typeof error === 'string' && error) return error;
  } catch {}
  return `Service returned ${result.status}`;
};

const call = async (host, method, path, payload, query) => {
  const result = await host.serviceRequest({
    method,
    path,
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    ...(query ? { query } : {}),
  });
  if (result.status < 200 || result.status >= 300) throw new Error(responseError(result));
  return JSON.parse(result.body);
};

const nameParts = (name) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 && name.length - dot <= 12 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
};

export const createDownloadsSheet = ({ host, scopeId, generation, keptFor, canOpenFiles = true, onChange = () => {} }) => {
  const container = element('div', 'sheet downloads-sheet');
  container.setAttribute('role', 'dialog');
  container.setAttribute('aria-label', 'Downloads');
  const header = element('p', 'sheet-header');
  const title = element('strong', '', 'Downloads');
  const kept = element('span');
  header.append(title, kept);
  const list = element('ul', 'sheet-list');
  const empty = element('p', 'sheet-empty', 'No downloads in this chat.');
  container.append(header, list, empty);
  const local = new Map();
  let items = [];
  let canCancel = false;
  let openFiles = canOpenFiles;
  let signature = '';

  const setKept = (days) => {
    kept.textContent = days ? `Kept on the server for ${days} ${days === 1 ? 'day' : 'days'}` : '';
  };
  setKept(keptFor);

  const row = (item) => {
    const mark = local.get(item.id) ?? null;
    const state = mark === 'saving' ? 'saving' : item.state;
    const entry = element('li', 'download');
    entry.dataset.state = item.state === 'done' && item.savedPath && mark !== 'saving' ? 'saved' : state === 'in_progress' ? 'progress' : state;
    const text = element('div', 'download-text');
    const name = element('span', 'download-name');
    name.title = item.name;
    const [stem, extension] = nameParts(item.name);
    name.append(element('span', 'stem', stem), element('span', 'ext', extension));
    const meta = element('span', 'download-meta');
    text.append(name, meta);
    entry.append(text);
    let action = null;
    let close = closeButton(`Remove ${item.name}`);
    close.dataset.action = 'remove';
    close.dataset.id = item.id;
    if (item.state === 'in_progress') {
      meta.textContent = item.totalBytes ? `${formatBytes(item.receivedBytes)} of ${formatBytes(item.totalBytes)}` : formatBytes(item.receivedBytes);
      close = closeButton('Cancel download');
      close.dataset.action = 'cancel';
      close.dataset.id = item.id;
      close.disabled = !canCancel;
    } else if (item.state === 'failed') {
      entry.dataset.state = 'failed';
      meta.textContent = item.error ? `Failed: ${item.error}` : 'Failed';
    } else if (item.state === 'canceled') {
      meta.textContent = 'Canceled';
    } else if (mark === 'saving') {
      meta.textContent = formatBytes(item.totalBytes ?? item.receivedBytes);
      action = pill('Saving…');
      action.disabled = true;
      close.disabled = true;
    } else if (mark?.error) {
      entry.dataset.state = 'failed';
      meta.textContent = `Could not save: ${mark.error}`;
      action = pill('Save to project');
      action.dataset.action = 'save';
    } else if (item.savedPath) {
      meta.textContent = item.savedPath;
      meta.classList.add('download-path');
      meta.title = item.savedPath;
      if (openFiles) {
        action = pill('Open Files');
        action.dataset.action = 'files';
      }
    } else {
      meta.textContent = formatBytes(item.totalBytes ?? item.receivedBytes);
      action = pill('Save to project');
      action.dataset.action = 'save';
    }
    if (action) {
      action.dataset.id = item.id;
      entry.append(action);
    } else {
      entry.append(element('span'));
    }
    entry.append(close);
    if (item.state === 'in_progress') {
      const bar = element('div', 'download-bar');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', `Downloading ${item.name}`);
      if (item.totalBytes) {
        const percent = Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100));
        bar.style.setProperty('--progress', `${percent}%`);
        bar.setAttribute('aria-valuenow', String(percent));
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
      } else {
        bar.dataset.indeterminate = 'true';
      }
      entry.append(bar);
    }
    if (item.savedPath && mark !== 'saving' && !mark?.error && item.state === 'done') {
      entry.append(element('p', 'download-hint', 'In Files, choose Download to get it on this device.'));
    }
    return entry;
  };

  const render = () => {
    const next = JSON.stringify([items, [...local], canCancel, openFiles]);
    if (next === signature) return;
    signature = next;
    const focused = list.contains(document.activeElement) ? [document.activeElement.dataset.action, document.activeElement.dataset.id] : null;
    list.replaceChildren(...items.map(row));
    empty.hidden = items.length > 0;
    if (focused) list.querySelector(`[data-action="${focused[0]}"][data-id="${CSS.escape(focused[1] ?? '')}"]`)?.focus();
    onChange();
  };

  const update = (value) => {
    items = Array.isArray(value?.items) ? value.items : [];
    canCancel = value?.canCancel === true;
    if (value?.keptForDays) setKept(value.keptForDays);
    for (const id of local.keys()) if (!items.some((item) => item.id === id)) local.delete(id);
    render();
  };

  let requested = 0;
  const refresh = async () => {
    const sequence = ++requested;
    try {
      const value = await call(host, 'GET', '/browser/downloads', null, { scopeId });
      if (sequence === requested) update(value);
    } catch {}
  };

  list.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button || button.disabled) return;
    const { action, id } = button.dataset;
    if (action === 'files') {
      void host.openSurface('files').catch(() => {
        openFiles = false;
        render();
      });
      return;
    }
    if (action === 'save') {
      local.set(id, 'saving');
      render();
      void call(host, 'POST', '/browser/downloads/save', { scopeId, id, generation }).then((result) => {
        local.delete(id);
        items = items.map((item) => (item.id === id ? { ...item, savedPath: result.path } : item));
        render();
      }, (error) => {
        local.set(id, { error: error.message });
        render();
      }).then(refresh);
      return;
    }
    button.disabled = true;
    void call(host, 'POST', `/browser/downloads/${action}`, { scopeId, id, generation }).then(() => {
      if (action === 'remove') items = items.filter((item) => item.id !== id);
      render();
    }, (error) => {
      void host.toast?.({ kind: 'error', message: error.message }).catch(() => {});
      button.disabled = false;
    }).then(refresh);
  });

  return { element: container, update, refresh };
};

const PERMISSION_ORDER = ['notifications', 'geolocation', 'camera', 'microphone', 'clipboard'];
const PERMISSION_LABELS = Object.freeze({
  notifications: 'Notifications', geolocation: 'Location', camera: 'Camera', microphone: 'Microphone', clipboard: 'Clipboard',
});
const SETTINGS = [['ask', 'Ask'], ['allow', 'Allow'], ['block', 'Block']];

export const permissionItems = (items) => {
  const byName = new Map((Array.isArray(items) ? items : []).map((item) => [item.name, item]));
  const known = PERMISSION_ORDER.map((name) => byName.get(name) ?? { name, label: PERMISSION_LABELS[name], setting: 'ask' });
  const extra = [...byName.values()].filter((item) => !PERMISSION_ORDER.includes(item.name) && item.setting !== 'ask');
  return [...known, ...extra].map((item) => ({ ...item, label: item.label || PERMISSION_LABELS[item.name] || item.name }));
};

export const hasDecision = (items) => (Array.isArray(items) ? items : []).some((item) => item.setting === 'allow' || item.setting === 'block');

export const createSiteSheet = ({ host, origin, items: initial, canChange, generation, onReload, onChange = () => {} }) => {
  const container = element('div', 'sheet site-sheet');
  container.setAttribute('role', 'dialog');
  container.setAttribute('aria-label', `Site permissions for ${siteHost(origin)}`);
  const header = element('p', 'sheet-header');
  const strong = element('strong', '', siteHost(origin));
  strong.title = origin;
  header.append(strong, element('span', '', 'Permissions in the server\'s browser'));
  const list = element('div', 'sheet-list');
  const footer = element('div', 'sheet-footer');
  footer.hidden = true;
  const reload = pill('Reload');
  footer.append(element('span', '', 'Reload the page to apply the change'), reload);
  container.append(header, list, footer);
  let items = permissionItems(initial ?? []);
  let loaded = Array.isArray(initial);
  let busy = false;
  let requested = 0;

  const render = () => {
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset : null;
    list.replaceChildren(...items.map((item) => {
      const entry = element('div', 'permission');
      const label = element('span', 'permission-name', item.label);
      label.id = `permission-${item.name}`;
      const group = element('div', 'choice-group');
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-labelledby', label.id);
      for (const [setting, text] of SETTINGS) {
        const button = element('button', '', text);
        button.type = 'button';
        button.setAttribute('role', 'radio');
        const checked = loaded && item.setting === setting;
        button.setAttribute('aria-checked', String(checked));
        button.tabIndex = checked || (!loaded && setting === 'ask') ? 0 : -1;
        button.dataset.name = item.name;
        button.dataset.setting = setting;
        button.disabled = !canChange || busy || !loaded;
        if (!canChange) button.title = 'Another viewer has control of the page';
        group.append(button);
      }
      entry.append(label, group);
      return entry;
    }));
    if (focused?.name) list.querySelector(`[data-name="${CSS.escape(focused.name)}"][aria-checked="true"]`)?.focus();
    onChange();
  };

  const choose = (name, setting) => {
    const current = items.find((item) => item.name === name);
    if (!current || current.setting === setting || busy || !loaded) return;
    busy = true;
    requested += 1;
    items = items.map((item) => (item.name === name ? { ...item, setting } : item));
    render();
    void call(host, 'POST', '/browser/permissions', { origin, name, setting }).then((value) => {
      items = permissionItems(value?.items ?? items);
      footer.hidden = false;
    }, (error) => {
      items = items.map((item) => (item.name === name ? current : item));
      void host.toast?.({ kind: 'error', message: error.message }).catch(() => {});
    }).finally(() => {
      busy = false;
      render();
    });
  };

  list.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-setting]');
    if (button && !button.disabled) choose(button.dataset.name, button.dataset.setting);
  });
  list.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const button = event.target.closest('button[data-setting]');
    if (!button) return;
    event.preventDefault();
    const index = SETTINGS.findIndex(([setting]) => setting === button.dataset.setting);
    const next = SETTINGS[(index + (event.key === 'ArrowRight' ? 1 : -1) + SETTINGS.length) % SETTINGS.length][0];
    choose(button.dataset.name, next);
  });
  reload.addEventListener('click', () => {
    reload.disabled = true;
    void call(host, 'POST', '/browser/reload', { generation }).catch(() => {}).finally(onReload);
  });

  const refresh = async () => {
    const sequence = ++requested;
    try {
      const value = await call(host, 'GET', '/browser/permissions', null, { origin });
      if (sequence !== requested || busy || value?.origin !== undefined && value.origin !== origin) return;
      items = permissionItems(value?.items);
      loaded = true;
      render();
    } catch {}
  };

  render();
  return { element: container, refresh };
};

export const mountPopover = (host, root, context) => {
  const data = context.popover?.data ?? {};
  const id = context.popover?.id ?? '';
  root.replaceChildren();
  root.dataset.surface = 'popover';
  let measured = null;
  const fit = () => {
    requestAnimationFrame(() => {
      const height = Math.min(480, Math.max(48, Math.ceil(root.firstElementChild?.getBoundingClientRect().height ?? 0) + 2));
      if (height === measured) return;
      measured = height;
      void host.setHeight(height).catch(() => { measured = null; });
    });
  };
  const focusFirst = () => root.querySelector('button:not(:disabled), [tabindex="0"]')?.focus();
  if (data.view === 'downloads') {
    const sheet = createDownloadsSheet({ host, scopeId: data.scopeId, generation: data.generation, keptFor: data.keptFor, canOpenFiles: false, onChange: fit });
    root.append(sheet.element);
    sheet.update({ items: data.items, canCancel: data.canCancel, keptForDays: data.keptFor });
    window.setInterval(() => { void sheet.refresh(); }, 1_000);
    void sheet.refresh();
  } else if (data.view === 'site') {
    const sheet = createSiteSheet({
      host,
      origin: data.origin,
      items: data.items,
      canChange: data.canChange !== false,
      generation: data.generation,
      onReload: () => { void host.closePopover(id).catch(() => {}); },
      onChange: fit,
    });
    root.append(sheet.element);
    void sheet.refresh();
  }
  fit();
  requestAnimationFrame(focusFirst);
};
