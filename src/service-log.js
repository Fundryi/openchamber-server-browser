import fs from 'node:fs';
import path from 'node:path';

export const SERVICE_LOG_MAX_BYTES = 1024 * 1024;
const PENDING_MAX = 200;

export const createServiceLog = ({ dataDir, maxBytes = SERVICE_LOG_MAX_BYTES, now = Date.now }) => {
  const filePath = path.join(dataDir, 'service.log');
  let pending = [];
  let opened = false;
  let closed = false;

  const write = (line) => {
    try {
      let size = 0;
      try {
        size = fs.statSync(filePath).size;
      } catch {}
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) fs.renameSync(filePath, `${filePath}.1`);
      fs.appendFileSync(filePath, line, { mode: 0o600 });
    } catch {}
  };

  return {
    filePath,
    log(message) {
      if (closed) return;
      const line = `${new Date(now()).toISOString()} ${String(message).replace(/\s*\r?\n\s*/g, ' ')}\n`;
      if (opened) write(line);
      else if (pending.length < PENDING_MAX) pending.push(line);
    },
    open() {
      if (opened) return;
      opened = true;
      try {
        fs.mkdirSync(dataDir, { recursive: true });
      } catch {}
      for (const line of pending) write(line);
      pending = [];
    },
    close() {
      closed = true;
      pending = [];
    },
  };
};

export const DENIAL_WINDOW_MS = 60_000;
export const DENIAL_LINES_PER_WINDOW = 10;
export const DENIAL_ORIGINS_KEPT = 256;

export const createDenialLog = ({ log, now = Date.now, windowMs = DENIAL_WINDOW_MS, maxLines = DENIAL_LINES_PER_WINDOW, maxOrigins = DENIAL_ORIGINS_KEPT }) => {
  const loggedAt = new Map();
  let windowStart = -Infinity;
  let lines = 0;
  let suppressed = 0;

  const flush = () => {
    if (suppressed > 0) log(`${suppressed} more denials suppressed`);
    suppressed = 0;
  };

  return {
    get origins() {
      return loggedAt.size;
    },
    record(denial) {
      const at = now();
      if (at - windowStart >= windowMs) {
        flush();
        windowStart = at;
        lines = 0;
      }
      for (const [origin, time] of loggedAt) {
        if (at - time < windowMs) break;
        loggedAt.delete(origin);
      }
      if (loggedAt.has(denial.origin)) return;
      if (lines >= maxLines) {
        suppressed += 1;
        return;
      }
      lines += 1;
      loggedAt.set(denial.origin, at);
      if (loggedAt.size > maxOrigins) loggedAt.delete(loggedAt.keys().next().value);
      log(`proxy: denied ${denial.origin} (${denial.reason})`);
    },
    flush,
  };
};
