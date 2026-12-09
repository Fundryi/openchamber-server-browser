import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { connectCdp } from './cdp-client.js';
import { macOsArgs, resolveChromePath, userAgentArgs } from './chrome-process.js';

const MINIMUM_CHROME_MAJOR_VERSION = 109;

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const waitUntilGone = async (pid, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) await wait(50);
  return !isProcessAlive(pid);
};

const readEndpoint = async (profileDir) => {
  try {
    const [portLine, socketPath] = (await fs.promises.readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
    const port = Number.parseInt(portLine?.trim() || '', 10);
    const suffix = socketPath?.trim() || '';
    if (!Number.isInteger(port) || port < 1 || port > 65_535 || !suffix.startsWith('/devtools/browser/')) return null;
    return `ws://127.0.0.1:${port}${suffix}`;
  } catch {
    return null;
  }
};

const probe = async (endpoint, timeoutMs) => {
  const cdp = await connectCdp(endpoint, { commandTimeoutMs: timeoutMs, handshakeTimeoutMs: timeoutMs });
  try {
    const version = await cdp.send('Browser.getVersion');
    const major = Number.parseInt(`${version.product ?? ''} ${version.userAgent ?? ''}`.match(/(?:Chrome|Chromium)\/(\d+)/i)?.[1] ?? '', 10);
    if (!(major >= MINIMUM_CHROME_MAJOR_VERSION)) {
      throw new Error(`Chrome ${MINIMUM_CHROME_MAJOR_VERSION}+ is required, but ${version.product ?? 'an unknown version'} was found`);
    }
    const info = await cdp.send('SystemInfo.getProcessInfo').catch(() => null);
    const pid = info?.processInfo?.find((entry) => entry.type === 'browser')?.id;
    return { version: { ...version, major }, pid: Number.isInteger(pid) ? pid : null };
  } finally {
    cdp.close();
  }
};

const runQuiet = (file, args) => promisify(execFile)(file, args, { timeout: 20_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });

const powershellJson = async (script) => {
  const { stdout } = await runQuiet('powershell', ['-NoProfile', '-NonInteractive', '-Command', `${script} | ConvertTo-Json -Compress`]);
  return stdout.trim() ? [JSON.parse(stdout)].flat() : [];
};

const commandLineOf = async (pid) => {
  if (process.platform === 'linux') {
    return (await fs.promises.readFile(`/proc/${pid}/cmdline`)).toString('utf8').split('\0').filter(Boolean);
  }
  if (process.platform === 'win32') {
    const [entry] = await powershellJson(`Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | Select-Object CommandLine`);
    return typeof entry?.CommandLine === 'string' ? entry.CommandLine : null;
  }
  const { stdout } = await runQuiet('ps', ['-ww', '-o', 'args=', '-p', String(pid)]);
  return stdout.trim() || null;
};

export const splitCommandLine = (line) => {
  const parts = [];
  let current = '';
  let started = false;
  let quoted = false;
  let slashes = 0;
  for (const character of line) {
    if (character === '\\') {
      slashes += 1;
      started = true;
      continue;
    }
    if (character === '"') {
      current += '\\'.repeat(Math.floor(slashes / 2));
      if (slashes % 2) current += '"';
      else quoted = !quoted;
      slashes = 0;
      started = true;
      continue;
    }
    if (slashes) {
      current += '\\'.repeat(slashes);
      slashes = 0;
    }
    if (!quoted && /\s/.test(character)) {
      if (started) parts.push(current);
      current = '';
      started = false;
      continue;
    }
    current += character;
    started = true;
  }
  if (slashes) current += '\\'.repeat(slashes);
  if (started) parts.push(current);
  return parts;
};

export const processBinary = async (pid, files = fs.promises) => {
  if (process.platform !== 'linux') return null;
  try {
    return (await files.readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, '');
  } catch {
    return null;
  }
};

const switchPattern = (name) => new RegExp(`^(?:--|-|/)${name}=([\\s\\S]*)$`, 'i');
const helperPattern = /^(?:--|-|\/)type=/i;

const switchValues = (argv, name) => {
  const pattern = switchPattern(name);
  const values = [];
  for (const part of argv.slice(1)) {
    if (part === '--') break;
    const match = pattern.exec(part);
    if (match) values.push(match[1]);
  }
  return values;
};

const countMatches = (line, pattern) => (line.match(pattern) ?? []).length;

const combinedHasSwitch = (line, name, value) => {
  const anySpelling = countMatches(line, new RegExp(`(?:^|\\s)(?:--|-|/)${name}=`, 'gi'));
  let exact = 0;
  const needle = ` --${name}=${value}`;
  for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) {
    const after = line[at + needle.length];
    if (after === undefined || after === ' ') exact += 1;
  }
  return anySpelling > 0 && exact === anySpelling;
};

export const browserHasSwitches = (commandLine, required) => {
  const entries = Object.entries(required);
  const combined = Array.isArray(commandLine)
    ? (commandLine.length === 1 ? commandLine[0] : null)
    : (process.platform === 'win32' ? null : commandLine);
  if (combined !== null) {
    if (/\s(?:--|-|\/)type=/i.test(combined)) return false;
    return entries.every(([name, value]) => combinedHasSwitch(combined, name, value));
  }
  const argv = Array.isArray(commandLine) ? commandLine : splitCommandLine(commandLine);
  if (argv.slice(1).some((part) => helperPattern.test(part))) return false;
  return entries.every(([name, value]) => {
    const values = switchValues(argv, name);
    return values.length > 0 && values.every((candidate) => candidate === value);
  });
};

const ownSwitches = ({ profileDir, proxyServer }) => ({ 'user-data-dir': profileDir, 'proxy-server': proxyServer });

export const isOwnChrome = async (pid, identity) => {
  try {
    const commandLine = await commandLineOf(pid);
    return commandLine ? browserHasSwitches(commandLine, ownSwitches(identity)) : false;
  } catch {
    return false;
  }
};

const forceStop = async (pid, { profileDir }, timeoutMs = 5_000) => {
  if (process.platform === 'win32') {
    const processes = await powershellJson(`Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*--user-data-dir=*' } | Select-Object ProcessId,CommandLine`).catch(() => []);
    const pids = processes
      .filter(({ CommandLine }) => typeof CommandLine === 'string' && browserHasSwitches(CommandLine, { 'user-data-dir': profileDir }))
      .map(({ ProcessId }) => ProcessId);
    if (pids.length > 0) await runQuiet('taskkill', ['/F', '/T', ...pids.flatMap((id) => ['/PID', String(id)])]).catch(() => {});
  } else {
    const commandLine = await commandLineOf(pid).catch(() => null);
    if (commandLine && browserHasSwitches(commandLine, { 'user-data-dir': profileDir })) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
  return waitUntilGone(pid, timeoutMs);
};

const FORCE_STOP_SHARE_MS = 1_500;

export const closeChrome = async ({ endpoint, pid, profileDir }, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(0, deadline - Date.now());
  const gracefulMs = Math.max(0, timeoutMs - FORCE_STOP_SHARE_MS);
  let closed = false;
  try {
    const cdp = await connectCdp(endpoint, { commandTimeoutMs: Math.max(1, Math.min(2_000, gracefulMs)), handshakeTimeoutMs: Math.max(1, Math.min(2_000, gracefulMs)) });
    closed = await cdp.send('Browser.close').then(() => true, () => false);
    cdp.close();
  } catch {}
  if (await waitUntilGone(pid, Math.max(0, left() - FORCE_STOP_SHARE_MS))) return closed ? 'closed through DevTools' : 'exited after DevTools did not answer';
  if (!await forceStop(pid, { profileDir }, left())) return false;
  return process.platform === 'win32' ? 'stopped with taskkill' : 'stopped with SIGKILL';
};

export const adoptChrome = async (identity, timeoutMs = 3_000) => {
  const endpoint = await readEndpoint(identity.profileDir);
  if (!endpoint) return null;
  const { port, pathname } = new URL(endpoint);
  let found = null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    const listed = await response.json();
    if (new URL(listed.webSocketDebuggerUrl).pathname !== pathname) return null;
    const result = await probe(endpoint, timeoutMs);
    if (result.pid === null) return null;
    found = { endpoint, version: result.version, pid: result.pid, profileDir: identity.profileDir, binary: await processBinary(result.pid) };
  } catch {
    return null;
  }
  if (identity.proxyServer && await isOwnChrome(found.pid, identity)) return found;
  await closeChrome(found);
  return null;
};

export const launchPersistentChrome = async ({ chromePath = null, profileDir, proxyServer, startupTimeoutMs = 30_000 }) => {
  const binary = resolveChromePath(chromePath);
  await fs.promises.mkdir(profileDir, { recursive: true, mode: 0o700 });
  await fs.promises.rm(path.join(profileDir, 'DevToolsActivePort'), { force: true });
  const userAgent = await userAgentArgs(binary);
  const child = spawn(binary, [
    '--headless=new',
    '--disable-blink-features=AutomationControlled',
    ...userAgent,
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--password-store=basic',
    ...macOsArgs(),
    `--proxy-server=${proxyServer}`,
    '--proxy-bypass-list=<-loopback>',
    '--restore-last-session',
  ], {
    env: { ...process.env },
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  let exitError = null;
  let ended = null;
  child.once('error', (error) => { exitError = new Error(`Chrome failed to spawn: ${error.message}`); });
  child.once('exit', (code, signal) => {
    ended = { code, signal };
    if (process.platform === 'win32' && code === 0) return;
    exitError ??= new Error(`Chrome exited during startup (code ${code ?? 'null'}, signal ${signal ?? 'none'})`);
  });
  const deadline = Date.now() + startupTimeoutMs;
  let endpoint = null;
  while (!endpoint && !exitError && Date.now() < deadline) {
    endpoint = await readEndpoint(profileDir);
    if (!endpoint) await wait(40);
  }
  try {
    if (exitError) throw exitError;
    if (!endpoint) throw new Error('Timed out waiting for Chrome DevTools readiness; another Chrome may be holding the saved profile');
    const result = await probe(endpoint, 5_000);
    const pid = result.pid ?? (child.exitCode === null && child.signalCode === null ? child.pid : null);
    if (pid === null) throw new Error('Chrome reported no browser process id');
    return { endpoint, version: result.version, pid, binary: await processBinary(pid) ?? fs.realpathSync(binary), exit: () => (child.pid === pid ? ended : null) };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    throw error;
  }
};
