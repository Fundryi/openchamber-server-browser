import { SERVICE_STATUS_MESSAGE_MAX } from '@openchamber/sdk';
import { MAC_OWN_CHROME_NOTE } from './chrome-process.js';

const SHORT_CONFIG = 'the extension\'s config.json';

const describe = (text, where) => {
  if (text.endsWith(MAC_OWN_CHROME_NOTE)) return MAC_OWN_CHROME_NOTE;
  if (/^Chrome or Chromium was not found/.test(text)) {
    return `Chrome was not found. Install Google Chrome, or set chromePath in ${where}.`;
  }
  if (/^config\.chromePath is not an executable/.test(text)) {
    return `chromePath in ${where} does not point to Chrome. Fix it, or remove it to use the installed Chrome.`;
  }
  const tooOld = /^Chrome (\d+)\+ is required, but (.+) was found/.exec(text);
  if (tooOld) {
    return `${tooOld[2]} is too old. Install Chrome ${tooOld[1]} or newer, or set chromePath in ${where}.`;
  }
  if (/^(Chrome failed to spawn|Chrome exited during startup|Timed out waiting for Chrome DevTools readiness)/.test(text)) {
    return `Chrome did not start (${text.replace(/;.*$/, '')}). Start it once by hand to see why, or set chromePath in ${where}.`;
  }
  if (/^config\.profile( or config\.profileDir)? changed/.test(text)) return `Restart the extension to use the profile settings in ${where}.`;
  if (/^(Invalid JSON in |config\.)/.test(text)) return `Fix ${where}: ${text.replace(/^Invalid JSON in .*?\.json: /, 'invalid JSON, ')}`;
  return null;
};

export const setupMessage = (error, configPath) => {
  const text = error instanceof Error ? error.message : String(error);
  const full = describe(text, configPath);
  if (full === null || full.length <= SERVICE_STATUS_MESSAGE_MAX) return full;
  return describe(text, SHORT_CONFIG).slice(0, SERVICE_STATUS_MESSAGE_MAX);
};

export const createSetupNotice = ({ host, configPath, onChange = () => {} }) => {
  let wanted;
  let sent;
  let queue = Promise.resolve();
  const sync = async () => {
    while (wanted !== undefined && wanted !== sent) {
      const message = wanted;
      try {
        await host.needsConfiguration(message);
      } catch {
        return;
      }
      sent = message;
    }
  };
  const show = (message) => {
    if (message !== wanted && (message !== null || wanted !== undefined)) onChange(message);
    wanted = message;
    queue = queue.then(sync);
    return queue;
  };
  return {
    report(error) {
      const message = setupMessage(error, typeof configPath === 'function' ? configPath() : configPath);
      return message ? show(message) : queue;
    },
    clear() {
      return show(null);
    },
  };
};
