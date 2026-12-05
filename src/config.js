import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePermissionDefaults } from './permissions.js';
import { isPrivateAddress } from './policy-proxy.js';
import { DEFAULT_MAX_UPLOAD_BYTES } from './upload-limits.js';

const HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const PROFILE_MODES = new Set(['persistent', 'temporary']);
export const DEFAULT_IDLE_FREEZE_MINUTES = 60;
export const DEFAULT_IDLE_CLOSE_HOURS = 24;

const parseIdle = (value, key, max, unit) => {
  if (value[key] === undefined) return null;
  if (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] < 0 || value[key] > max) {
    throw new Error(`config.${key} must be a number of ${unit} from 0 (off) to ${max}`);
  }
  return value[key];
};

const parseAllowedOrigin = (value, index) => {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) {
    throw new Error(`config.allowedOrigins[${index}] must be a non-empty origin`);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`config.allowedOrigins[${index}] is not a valid URL origin`);
  }
  if (!HTTP_PROTOCOLS.has(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`config.allowedOrigins[${index}] must be an http(s) origin without credentials, path, query, or hash`);
  }
  return url.origin;
};

const parsePorts = (value, label) => {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label}.ports must be a non-empty array`);
  return Object.freeze(value.map((entry, index) => {
    const range = typeof entry === 'string' ? /^(\d+)(?:-(\d+))?$/.exec(entry) : null;
    const [first, last] = range ? [Number(range[1]), Number(range[2] ?? range[1])] : [entry, entry];
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > 65_535 || first > last) {
      throw new Error(`${label}.ports[${index}] must be a port or a "first-last" range`);
    }
    return Object.freeze([first, last]);
  }));
};

const parseAllowedNetwork = (value, index) => {
  const label = `config.allowedNetworks[${index}]`;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object with cidr and ports`);
  }
  const cidr = typeof value.cidr === 'string' ? /^([\d.]+)\/(\d+)$/.exec(value.cidr) : null;
  const prefix = Number(cidr?.[2]);
  if (!cidr || !net.isIPv4(cidr[1]) || prefix < 8 || prefix > 32 || !isPrivateAddress(cidr[1])) {
    throw new Error(`${label}.cidr must be a private or loopback IPv4 block from /8 to /32, such as 192.168.1.0/24`);
  }
  return Object.freeze({ cidr: value.cidr, address: cidr[1], prefix, ports: parsePorts(value.ports, label) });
};

export const extensionRootFrom = (entryUrl) => path.resolve(path.dirname(fileURLToPath(entryUrl)), '..');

export const DEFAULT_DOWNLOADS_MAX_AGE_DAYS = 7;
export const DEFAULT_DOWNLOADS_MAX_BYTES = 2 * 1024 ** 3;

const parseDownloadLimits = (value) => {
  if (value.downloadsMaxAgeDays !== undefined && (typeof value.downloadsMaxAgeDays !== 'number' || !(value.downloadsMaxAgeDays > 0) || !Number.isFinite(value.downloadsMaxAgeDays))) {
    throw new Error('config.downloadsMaxAgeDays must be a positive number of days');
  }
  if (value.downloadsMaxBytes !== undefined && (!Number.isSafeInteger(value.downloadsMaxBytes) || value.downloadsMaxBytes < 1)) {
    throw new Error('config.downloadsMaxBytes must be a positive whole number of bytes');
  }
  return {
    downloadsMaxAgeDays: value.downloadsMaxAgeDays ?? DEFAULT_DOWNLOADS_MAX_AGE_DAYS,
    downloadsMaxBytes: value.downloadsMaxBytes ?? DEFAULT_DOWNLOADS_MAX_BYTES,
  };
};

const parseProfileDir = (value) => {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error('config.profileDir must be a non-empty path');
  const trimmed = value.trim();
  const expanded = /^~(?=$|[\\/])/.test(trimmed) ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
  if (!path.isAbsolute(expanded)) throw new Error('config.profileDir must be an absolute path or start with ~');
  return path.resolve(expanded);
};

export const parseConfig = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('config.json must contain an object');
  }
  const chromePath = value.chromePath;
  if (chromePath !== undefined && (typeof chromePath !== 'string' || chromePath.trim().length === 0)) {
    throw new Error('config.chromePath must be a non-empty string when provided');
  }
  if (value.allowedOrigins !== undefined && !Array.isArray(value.allowedOrigins)) {
    throw new Error('config.allowedOrigins must be an array');
  }
  if (value.allowedNetworks !== undefined && !Array.isArray(value.allowedNetworks)) {
    throw new Error('config.allowedNetworks must be an array');
  }
  if (value.discoverDevServers !== undefined && typeof value.discoverDevServers !== 'boolean') {
    throw new Error('config.discoverDevServers must be true or false');
  }
  if (value.profile !== undefined && !PROFILE_MODES.has(value.profile)) {
    throw new Error('config.profile must be "persistent" or "temporary"');
  }
  if (value.maxTabs !== undefined && (!Number.isInteger(value.maxTabs) || value.maxTabs < 1 || value.maxTabs > 500)) {
    throw new Error('config.maxTabs must be an integer from 1 to 500');
  }
  if (value.maxUploadBytes !== undefined && (!Number.isSafeInteger(value.maxUploadBytes) || value.maxUploadBytes < 1)) {
    throw new Error('config.maxUploadBytes must be a positive whole number of bytes');
  }
  const idleFreezeMinutes = parseIdle(value, 'idleFreezeMinutes', 10_080, 'minutes') ?? DEFAULT_IDLE_FREEZE_MINUTES;
  const idleCloseHours = parseIdle(value, 'idleCloseHours', 8_760, 'hours') ?? DEFAULT_IDLE_CLOSE_HOURS;
  const profileDir = value.profileDir === undefined ? null : parseProfileDir(value.profileDir);
  const allowedOrigins = (value.allowedOrigins ?? []).map(parseAllowedOrigin);
  const downloads = parseDownloadLimits(value);
  return Object.freeze({
    ...downloads,
    chromePath: chromePath?.trim() ?? null,
    allowedOrigins: Object.freeze([...new Set(allowedOrigins)]),
    allowedNetworks: Object.freeze((value.allowedNetworks ?? []).map(parseAllowedNetwork)),
    discoverDevServers: value.discoverDevServers === true,
    profile: value.profile ?? 'persistent',
    profileDir,
    maxTabs: value.maxTabs ?? null,
    idleFreezeMinutes,
    idleCloseHours,
    maxUploadBytes: value.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES,
    permissions: parsePermissionDefaults(value.permissions),
  });
};

export const resolveConfigPath = ({ entryUrl = import.meta.url, dataDir = null } = {}) => {
  const extensionPath = path.join(extensionRootFrom(entryUrl), 'config.json');
  if (!dataDir) return extensionPath;
  const dataPath = path.join(dataDir, 'config.json');
  if (fs.existsSync(dataPath) || !fs.existsSync(extensionPath)) return dataPath;
  return extensionPath;
};

export const loadConfig = ({ entryUrl = import.meta.url, configPath, dataDir = null } = {}) => {
  const resolvedPath = configPath ?? resolveConfigPath({ entryUrl, dataDir });
  let value = {};
  try {
    value = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${resolvedPath}: ${error.message}`);
    if (error?.code !== 'ENOENT') throw error;
  }
  return Object.freeze({ ...parseConfig(value), configPath: resolvedPath });
};

export const addAllowedOrigin = (configPath, origin) => {
  let value = {};
  try {
    value = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`${configPath} is not valid (${error.message}). Fix it first; nothing was changed.`);
  }
  try {
    parseConfig(value);
  } catch (error) {
    throw new Error(`${configPath} is not valid (${error.message}). Fix it first; nothing was changed.`);
  }
  const allowedOrigins = value.allowedOrigins ?? [];
  if (allowedOrigins.includes(origin)) return;
  const next = { ...value, allowedOrigins: [...allowedOrigins, origin] };
  parseConfig(next);
  const temporary = `${configPath}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(temporary, configPath);
};

export const originGrants = (allowedOrigins) => allowedOrigins.map((origin) => {
  const url = new URL(origin);
  return {
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    protocol: url.protocol,
  };
});

export const networkGrants = (allowedNetworks) => allowedNetworks.map(({ address, prefix, ports }) => {
  const block = new net.BlockList();
  block.addSubnet(address, prefix, 'ipv4');
  return { block, ports };
});
