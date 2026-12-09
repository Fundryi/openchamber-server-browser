import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { connectCdp } from './cdp-client.js';

const MINIMUM_CHROME_MAJOR_VERSION = 109;
const SYSTEM_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
// The platform part of Chrome's reduced User-Agent is frozen per OS.
const USER_AGENT_PLATFORMS = Object.freeze({
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  linux: 'X11; Linux x86_64',
  win32: 'Windows NT 10.0; Win64; x64',
});
const PROFILE_PREFIX = 'openchamber-server-browser-';
const OWNER_FILE = 'openchamber-server-browser-owner';
const PROFILE_NAME = /^openchamber-server-browser-[A-Za-z0-9]{6}$/;
const VERSION_RESOURCE_KEY = Buffer.from('VS_VERSION_INFO\0', 'utf16le');
const FIXED_FILE_INFO_SIGNATURE = 0xfeef04bd;

const executable = (candidate) => {
  try {
    fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const MAC_OWN_CHROME_NOTE = 'On a Mac, Server Browser does not use your Google Chrome: macOS would send it to this hidden one. Install Chrome for Testing or Chromium, or set chromePath. Agents can use your Chrome via browse.';
const MAC_APPS = [
  'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  'Chromium.app/Contents/MacOS/Chromium',
];

const insideOwnMacChrome = (candidate) => {
  let real = candidate;
  try {
    real = fs.realpathSync(candidate);
  } catch {}
  return [candidate, real].some((entry) => /(^|\/)Google Chrome\.app(\/|$)/.test(entry));
};

const systemCandidates = (platform, home) => {
  if (platform === 'darwin') {
    return ['/Applications', path.posix.join(home, 'Applications')]
      .flatMap((root) => MAC_APPS.map((app) => path.posix.join(root, app)));
  }
  if (platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    return roots.map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  const entries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return [...entries, '/usr/bin', '/usr/sbin', '/usr/local/bin', '/snap/bin']
    .flatMap((entry) => SYSTEM_NAMES.map((name) => path.join(entry, name)));
};

export const resolveChromePath = (configuredPath, { platform = process.platform, home = os.homedir() } = {}) => {
  const mac = platform === 'darwin';
  if (configuredPath) {
    if (mac && insideOwnMacChrome(configuredPath)) {
      throw new Error(`config.chromePath is inside Google Chrome.app: ${configuredPath}. ${MAC_OWN_CHROME_NOTE}`);
    }
    if (executable(configuredPath)) return configuredPath;
    throw new Error(`config.chromePath is not an executable Chrome or Chromium binary: ${configuredPath}`);
  }
  const discovered = systemCandidates(platform, home).find((candidate) => executable(candidate) && !(mac && insideOwnMacChrome(candidate)));
  if (discovered) return discovered;
  throw new Error(`Chrome or Chromium was not found. ${mac ? MAC_OWN_CHROME_NOTE : 'Set chromePath in config.json.'}`);
};

export const macOsArgs = () => (process.platform === 'darwin' ? ['--use-mock-keychain'] : []);

const parseEndpoint = (contents) => {
  const [portLine, socketPath] = contents.split(/\r?\n/);
  const port = Number.parseInt(portLine?.trim() || '', 10);
  const suffix = socketPath?.trim() || '';
  if (!Number.isInteger(port) || !suffix.startsWith('/devtools/browser/')) return null;
  return `ws://127.0.0.1:${port}${suffix}`;
};

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// Headless Chrome calls itself HeadlessChrome, and Google then refuses sign-in
// ("This browser or app may not be secure"). The flag, unlike a per-page
// override, also covers popups and workers and keeps the Sec-CH-UA hints.
// In a VS_VERSIONINFO resource, VS_FIXEDFILEINFO starts 34 bytes after the key,
// and the major version is the high word of its dwFileVersionMS.
const fixedFileInfo = (image) => {
  for (let key = image.indexOf(VERSION_RESOURCE_KEY); key >= 0; key = image.indexOf(VERSION_RESOURCE_KEY, key + 1)) {
    const fixed = key + 34;
    if (fixed + 16 <= image.length && image.readUInt32LE(fixed) === FIXED_FILE_INFO_SIGNATURE) return fixed;
  }
  return null;
};

export const windowsChromeMajor = (image) => {
  const fixed = fixedFileInfo(image);
  return fixed === null ? null : image.readUInt16LE(fixed + 10);
};

export const windowsChromeVersion = (image) => {
  const fixed = fixedFileInfo(image);
  if (fixed === null) return null;
  return [10, 8, 14, 12].map((offset) => image.readUInt16LE(fixed + offset)).join('.');
};

// Chrome 156 handles --version only on POSIX: chrome.exe ignores it and opens a
// normal browser window, so on Windows the version comes from the executable.
const chromeMajorVersion = async (binary) => {
  if (process.platform === 'win32') return windowsChromeMajor(await fs.promises.readFile(binary));
  const { stdout } = await promisify(execFile)(binary, ['--version'], { timeout: 5_000 });
  return Number.parseInt(stdout.match(/(\d+)\.\d+\.\d+\.\d+/)?.[1] ?? '', 10);
};

const userAgentArgs = async (binary) => {
  const platform = USER_AGENT_PLATFORMS[process.platform];
  if (!platform) return [];
  try {
    const major = await chromeMajorVersion(binary);
    // Also rejects a launcher shim's own version standing in for Chrome's.
    if (!(major >= MINIMUM_CHROME_MAJOR_VERSION)) return [];
    return [`--user-agent=Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`];
  } catch {
    return [];
  }
};

const probeVersion = async (endpoint) => {
  const cdp = await connectCdp(endpoint, { commandTimeoutMs: 5_000 });
  try {
    const version = await cdp.send('Browser.getVersion');
    const match = `${version.product ?? ''} ${version.userAgent ?? ''}`.match(/(?:Chrome|Chromium)\/(\d+)/i);
    if (!match) throw new Error('Chrome returned no recognizable major version');
    const major = Number.parseInt(match[1], 10);
    if (major < MINIMUM_CHROME_MAJOR_VERSION) {
      throw new Error(`Chrome ${MINIMUM_CHROME_MAJOR_VERSION}+ is required, but Chrome ${major} was found`);
    }
    const info = await cdp.send('SystemInfo.getProcessInfo').catch(() => null);
    const pid = info?.processInfo?.find((entry) => entry.type === 'browser')?.id;
    return { version: { ...version, major }, pid: Number.isInteger(pid) ? pid : null };
  } finally {
    cdp.close();
  }
};

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const CLEANUP_BUDGET_MS = 10_000;

const STOP_PROFILE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$targets = @($env:OPENCHAMBER_BROWSER_PROFILES -split [char]10 | Where-Object { $_ })
$launcher = 0
[void][int]::TryParse($env:OPENCHAMBER_BROWSER_LAUNCHER, [ref]$launcher)
function Split-CommandLine([string]$line) {
  $list = New-Object System.Collections.Generic.List[string]
  $current = New-Object System.Text.StringBuilder
  $started = $false
  $quoted = $false
  $slashes = 0
  foreach ($char in $line.ToCharArray()) {
    if ($char -eq [char]92) { $slashes++; $started = $true; continue }
    if ($char -eq [char]34) {
      [void]$current.Append((New-Object string ([char]92), ([int][math]::Floor($slashes / 2))))
      if ($slashes % 2) { [void]$current.Append([char]34) } else { $quoted = -not $quoted }
      $slashes = 0
      $started = $true
      continue
    }
    if ($slashes) { [void]$current.Append((New-Object string ([char]92), $slashes)); $slashes = 0 }
    if (-not $quoted -and [char]::IsWhiteSpace($char)) {
      if ($started) { $list.Add($current.ToString()); [void]$current.Clear(); $started = $false }
      continue
    }
    [void]$current.Append($char)
    $started = $true
  }
  if ($slashes) { [void]$current.Append((New-Object string ([char]92), $slashes)) }
  if ($started) { $list.Add($current.ToString()) }
  return ,$list
}
function Get-ProfileDir([string]$line) {
  $argv = Split-CommandLine $line
  $values = @()
  for ($i = 1; $i -lt $argv.Count; $i++) {
    if ($argv[$i] -ceq '--') { break }
    if ($argv[$i] -match '^(--|-|/)user-data-dir=(.*)$') { $values += $Matches[2] }
  }
  if ($values.Count -eq 0) { return $null }
  $value = $values[0]
  foreach ($other in $values) { if ($other -cne $value) { return $null } }
  if (-not $value) { return $null }
  if ($value.StartsWith('\\?\')) { $value = $value.Substring(4) }
  if ($value -notmatch '^([A-Za-z]:[\\/]|\\\\[^\\/])') { return $null }
  return $value.TrimEnd([char]92, [char]47)
}
function Get-Matches {
  Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.IndexOf('openchamber-server-browser-', [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notmatch '\s"?(--|-|/)type=' -and $targets -ccontains (Get-ProfileDir $_.CommandLine)
  }
}
$rows = @(Get-Matches)
$ids = @($rows | ForEach-Object { $_.ProcessId })
$roots = @($rows | Where-Object { $ids -notcontains $_.ParentProcessId } | Sort-Object { $_.ProcessId -eq $launcher })
foreach ($row in $roots) {
  $fresh = Get-CimInstance Win32_Process -Filter "ProcessId=$($row.ProcessId)"
  if ($fresh -and $fresh.CreationDate -eq $row.CreationDate -and $fresh.CommandLine -ceq $row.CommandLine) {
    & cmd.exe /d /c "taskkill /F /T /PID $($row.ProcessId) >nul 2>&1"
  }
}
if ($roots.Count) { Start-Sleep -Milliseconds 200; $rows = @(Get-Matches) }
[Console]::Out.Write($rows.Count)
`;

const ENCODED_STOP_PROFILE_SCRIPT = Buffer.from(STOP_PROFILE_SCRIPT, 'utf16le').toString('base64');

const profileForms = (directory) => {
  const forms = new Set([directory]);
  try { forms.add(fs.realpathSync.native(directory)); } catch {}
  return [...forms]
    .map((form) => form.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, ''))
    .join('\n');
};

const stopProfileProcesses = async (directory, { quietMs, deadline, launcherPid = null }) => {
  const env = { ...process.env, OPENCHAMBER_BROWSER_PROFILES: profileForms(directory), OPENCHAMBER_BROWSER_LAUNCHER: String(launcherPid ?? 0) };
  let quietSince = null;
  while (Date.now() < deadline) {
    let found;
    try {
      const { stdout } = await promisify(execFile)('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED_STOP_PROFILE_SCRIPT], {
        env,
        timeout: Math.max(1, deadline - Date.now()),
        windowsHide: true,
      });
      found = Number.parseInt(stdout, 10);
    } catch {
      return false;
    }
    if (!Number.isInteger(found)) return false;
    if (found > 0) quietSince = null;
    else {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= quietMs) return true;
    }
    await wait(100);
  }
  return false;
};

const removeDirectory = async (directory, deadline) => {
  while (true) {
    try {
      await fs.promises.rm(directory, { recursive: true, force: true });
      return true;
    } catch {
      if (Date.now() >= deadline) return false;
      await wait(100);
    }
  }
};

const pendingProfiles = new Set();
let sweptTemporaryDirectory = false;
let sweeping = Promise.resolve();

const cleanProfile = async (directory, { quietMs = 0, launcherPid = null } = {}) => {
  const deadline = Date.now() + CLEANUP_BUDGET_MS;
  if (await stopProfileProcesses(directory, { quietMs, deadline, launcherPid }) && await removeDirectory(directory, deadline)) {
    pendingProfiles.delete(directory);
    return true;
  }
  pendingProfiles.add(directory);
  console.warn(`Chrome profile ${directory} could not be cleaned up yet; it will be retried`);
  return false;
};

const readOwner = async (directory) => {
  const ownerPath = path.join(directory, OWNER_FILE);
  if (!(await fs.promises.lstat(ownerPath)).isFile()) return null;
  const contents = await fs.promises.readFile(ownerPath, 'utf8');
  return /^\d+$/.test(contents) ? Number(contents) : null;
};

const orphanedProfiles = async () => {
  const root = os.tmpdir();
  const orphans = [];
  for (const name of await fs.promises.readdir(root)) {
    if (!PROFILE_NAME.test(name)) continue;
    const directory = path.join(root, name);
    try {
      const stats = await fs.promises.lstat(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
      const owner = await readOwner(directory);
      if (owner !== null && owner !== process.pid && !isAlive(owner)) orphans.push(directory);
    } catch {}
  }
  return orphans;
};

const sweepProfiles = () => {
  if (process.platform !== 'win32') return Promise.resolve();
  sweeping = sweeping.then(async () => {
    const directories = new Set(pendingProfiles);
    if (!sweptTemporaryDirectory) {
      sweptTemporaryDirectory = true;
      for (const directory of await orphanedProfiles().catch(() => [])) directories.add(directory);
    }
    for (const directory of directories) await cleanProfile(directory).catch(() => {});
  }).catch(() => {});
  return sweeping;
};

export const createChromeProcess = ({ chromePath = null, startupTimeoutMs = 15_000 } = {}) => {
  let launchPromise = null;
  let child = null;
  let profileDir = null;
  let browserPid = null;
  let exitPoll = null;
  let exitNotified = false;
  let result = null;
  let closed = false;
  const exitListeners = new Set();

  const notifyExit = (details) => {
    if (closed || exitNotified) return;
    exitNotified = true;
    clearInterval(exitPoll);
    for (const listener of exitListeners) listener(details);
  };

  const killChild = () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform !== 'win32' && Number.isInteger(child.pid)) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
    try { child.kill('SIGKILL'); } catch {}
  };

  const waitForExit = (processToWait) => {
    if (!processToWait || processToWait.exitCode !== null || processToWait.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        processToWait.off('exit', done);
        resolve();
      };
      const timer = setTimeout(done, 5_000);
      processToWait.once('exit', done);
    });
  };

  const stopLauncher = async () => {
    const exited = waitForExit(child);
    killChild();
    await exited;
  };

  const stop = async () => {
    clearInterval(exitPoll);
    const pid = browserPid;
    const directory = profileDir;
    browserPid = null;
    profileDir = null;
    if (process.platform !== 'win32') {
      await stopLauncher();
      if (directory) await fs.promises.rm(directory, { recursive: true, force: true });
      return;
    }
    const launcherRunning = child && child.exitCode === null && child.signalCode === null;
    if (directory) await cleanProfile(directory, { quietMs: pid === null ? 1_000 : 0, launcherPid: launcherRunning ? child.pid : null });
    await stopLauncher();
  };

  const launch = async () => {
    const binary = resolveChromePath(chromePath);
    void sweepProfiles();
    profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), PROFILE_PREFIX));
    await fs.promises.chmod(profileDir, 0o700);
    if (process.platform === 'win32') await fs.promises.writeFile(path.join(profileDir, OWNER_FILE), String(process.pid));
    const userAgent = await userAgentArgs(binary);
    if (closed) throw new Error('Chrome launch was cancelled');
    child = spawn(binary, [
      '--headless=new',
      // Headless mode sets navigator.webdriver, which Google sign-in also refuses.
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
      'about:blank',
    ], {
      env: { ...process.env },
      stdio: ['ignore', 'ignore', 'ignore'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let exitError = null;
    child.once('error', (error) => { exitError = new Error(`Chrome failed to spawn: ${error.message}`); });
    const launcher = child;
    child.once('exit', (code, signal) => {
      if (closed) return;
      if (!result) {
        if (process.platform === 'win32' && code === 0) return;
        exitError = new Error(`Chrome exited during startup (code ${code ?? 'null'}, signal ${signal ?? 'none'})`);
      } else if (browserPid === launcher.pid) notifyExit({ code, signal });
    });

    const deadline = Date.now() + startupTimeoutMs;
    const activePortPath = path.join(profileDir, 'DevToolsActivePort');
    let endpoint = null;
    while (!endpoint && Date.now() < deadline) {
      if (closed) throw new Error('Chrome launch was cancelled');
      if (exitError) throw exitError;
      try {
        endpoint = parseEndpoint(await fs.promises.readFile(activePortPath, 'utf8'));
      } catch {}
      if (!endpoint) await wait(40);
    }
    if (!endpoint) throw new Error('Timed out waiting for Chrome DevTools readiness');
    const probe = await probeVersion(endpoint);
    const launcherRunning = child.exitCode === null && child.signalCode === null;
    browserPid = probe.pid ?? (launcherRunning ? child.pid : null);
    if (closed) throw new Error('Chrome launch was cancelled');
    if (exitError) throw exitError;
    if (browserPid === null) throw new Error('Chrome started, but its browser process could not be identified');
    if (browserPid !== child.pid) {
      exitPoll = setInterval(() => {
        if (!isAlive(browserPid)) notifyExit({ code: null, signal: null });
      }, 1_000);
      exitPoll.unref?.();
    }
    result = { endpoint, version: probe.version, process: child, pid: browserPid, profileDir };
    return result;
  };

  return {
    ensure() {
      if (closed) return Promise.reject(new Error('Chrome process manager is closed'));
      if (result) return Promise.resolve(result);
      if (!launchPromise) {
        launchPromise = launch().catch(async (error) => {
          await stop();
          throw error;
        });
      }
      return launchPromise;
    },
    async close() {
      if (closed) return;
      closed = true;
      if (process.platform !== 'win32') killChild();
      await launchPromise?.catch(() => {});
      if (pendingProfiles.size > 0) await sweepProfiles();
      await stop();
      child = null;
      result = null;
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    get process() {
      return child;
    },
    get pid() {
      return browserPid;
    },
    get profileDir() {
      return profileDir;
    },
  };
};

export { userAgentArgs, isAlive as isProcessAlive };
