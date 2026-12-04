import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { windowsChromeVersion } from './chrome-process.js';

export const UPGRADE_CHECK_MS = 60_000;
export const UPGRADE_POLL_MS = 5_000;
export const UPGRADE_SETTLE_MS = 30_000;
export const UPGRADE_MAX_WAIT_MS = 10 * 60_000;
const PACKAGE_MANAGERS = new Set(['dpkg', 'apt', 'apt-get', 'unattended-upgr']);

export const versionOf = (text) => /(\d+\.\d+\.\d+\.\d+)/.exec(String(text ?? ''))?.[1] ?? null;

export const createUpgradeProbes = ({
  platform = process.platform,
  files = fs.promises,
  run = promisify(execFile),
} = {}) => ({
  async exeDeleted(pid) {
    if (platform !== 'linux') return false;
    try {
      return (await files.readlink(`/proc/${pid}/exe`)).endsWith(' (deleted)');
    } catch {
      return false;
    }
  },
  async stamp(binary) {
    try {
      const stat = await files.stat(binary);
      return `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
    } catch {
      return null;
    }
  },
  async diskVersion(binary) {
    try {
      if (platform === 'win32') return windowsChromeVersion(await files.readFile(binary));
      const { stdout } = await run(binary, ['--version'], { timeout: 5_000, windowsHide: true });
      return versionOf(stdout);
    } catch {
      return null;
    }
  },
  async packageManagerBusy() {
    if (platform !== 'linux') return false;
    let entries;
    try {
      entries = await files.readdir('/proc');
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const name = (await files.readFile(`/proc/${entry}/comm`, 'utf8').catch(() => '')).trim();
      if (!PACKAGE_MANAGERS.has(name)) continue;
      if (name !== 'unattended-upgr') return true;
      const commandLine = await files.readFile(`/proc/${entry}/cmdline`, 'utf8').catch(() => '');
      if (!commandLine.includes('unattended-upgrade-shutdown')) return true;
    }
    return false;
  },
});

export const createUpgradeWatcher = ({
  current,
  restart,
  probes = createUpgradeProbes(),
  log = () => {},
  onChange = () => {},
  now = Date.now,
  checkMs = UPGRADE_CHECK_MS,
  pollMs = UPGRADE_POLL_MS,
  settleMs = UPGRADE_SETTLE_MS,
  maxWaitMs = UPGRADE_MAX_WAIT_MS,
} = {}) => {
  let baseline = null;
  let pending = null;
  let state = null;
  let timer = null;
  let stopped = true;
  let checking = null;
  const iso = () => new Date(now()).toISOString();

  const detect = async (info) => {
    const stamp = await probes.stamp(info.binary);
    if (await probes.exeDeleted(info.pid)) return { stamp, to: await probes.diskVersion(info.binary) };
    const fresh = !baseline || baseline.pid !== info.pid;
    if (fresh) baseline = { pid: info.pid, stamp };
    if (!fresh && (stamp === null || stamp === baseline.stamp)) return null;
    const onDisk = await probes.diskVersion(info.binary);
    if (onDisk && info.version && onDisk !== info.version) return { stamp, to: onDisk };
    if (onDisk || fresh) baseline.stamp = stamp;
    return null;
  };

  const check = async () => {
    const info = current();
    if (!info?.binary || !info.pid) return;
    if (!pending) {
      const found = await detect(info);
      if (!found) return;
      pending = { pid: info.pid, detectedAt: now(), stamp: found.stamp, stableSince: now() };
      state = { detectedAt: iso(), restartedAt: null, from: info.version ?? null, to: found.to };
      log(`Chrome ${info.version ?? ''} at ${info.binary} changed on disk${found.to ? ` (now ${found.to})` : ''}; it restarts once the update has finished`);
      onChange();
      return;
    }
    if (info.pid !== pending.pid) {
      pending = null;
      baseline = null;
      state = { ...state, restartedAt: iso(), to: info.version ?? state.to };
      onChange();
      return;
    }
    const stamp = await probes.stamp(info.binary);
    if (stamp !== pending.stamp) {
      pending.stamp = stamp;
      pending.stableSince = now();
    }
    if (pending.retryAt && now() < pending.retryAt) return;
    const ready = stamp !== null && !await probes.packageManagerBusy();
    const overdue = now() - pending.detectedAt >= maxWaitMs;
    if (!ready || (!overdue && now() - pending.stableSince < settleMs)) {
      if (overdue && !pending.overdueLogged) {
        pending.overdueLogged = true;
        log(`Chrome still restarts after the update: ${stamp === null ? 'its binary is missing' : 'the package manager is still running'}`);
      }
      return;
    }
    state = { ...state, to: await probes.diskVersion(info.binary) ?? state.to };
    onChange();
    pending.retryAt = now() + checkMs;
    const restartedPid = await restart({ from: state.from, to: state.to });
    if (!pending) return;
    if (!restartedPid || restartedPid === pending.pid) {
      log('Chrome did not restart after the update; trying again later');
      return;
    }
    pending = null;
    baseline = null;
    state = { ...state, restartedAt: iso() };
    onChange();
  };

  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void tick(); }, pending ? pollMs : checkMs);
    timer.unref?.();
  };

  const tick = async () => {
    timer = null;
    if (checking) return checking;
    checking = check().catch((error) => {
      log(`Chrome upgrade check failed: ${error?.message ?? error}`);
    }).finally(() => {
      checking = null;
      schedule();
    });
    return checking;
  };

  return {
    get state() {
      return state;
    },
    get pending() {
      return pending !== null;
    },
    start() {
      if (!stopped) return;
      stopped = false;
      schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = null;
    },
    check: tick,
  };
};
