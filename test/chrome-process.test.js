import assert from 'node:assert/strict';
import test from 'node:test';
import { MAC_OWN_CHROME_NOTE, resolveChromePath, windowsChromeMajor, windowsChromeVersion } from '../src/chrome-process.js';
import { createSetupNotice, setupMessage } from '../src/setup-notice.js';

// A VS_VERSIONINFO resource as chrome.exe carries it: lengths and type, the key,
// padding to a 32-bit boundary, then VS_FIXEDFILEINFO.
const versionResource = (major, minor, build, patch) => {
  const fixed = Buffer.alloc(52);
  fixed.writeUInt32LE(0xfeef04bd, 0);
  fixed.writeUInt32LE(0x00010000, 4);
  fixed.writeUInt32LE(major * 0x10000 + minor, 8);
  fixed.writeUInt32LE(build * 0x10000 + patch, 12);
  return Buffer.concat([Buffer.alloc(6), Buffer.from('VS_VERSION_INFO\0', 'utf16le'), Buffer.alloc(2), fixed]);
};

test('reads Chrome\'s major version from a Windows executable', () => {
  // Given an executable whose version resource says 156.0.8078.73, after stray signature bytes and an
  // unrelated mention of the key, as in the real chrome.exe.
  const image = Buffer.concat([
    Buffer.from([0xbd, 0x04, 0xef, 0xfe, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x7c, 0x24]),
    Buffer.alloc(52),
    Buffer.from('VS_VERSION_INFO\0', 'utf16le'),
    Buffer.alloc(64),
    versionResource(156, 0, 8078, 73),
  ]);

  // Then the major version is 156, and an executable without the resource has none.
  assert.equal(windowsChromeMajor(image), 156);
  assert.equal(windowsChromeMajor(Buffer.alloc(256)), null);
  assert.equal(windowsChromeMajor(versionResource(156, 0, 8078, 73).subarray(0, 50)), null);
  assert.equal(windowsChromeVersion(image), '156.0.8078.73');
  assert.equal(windowsChromeVersion(Buffer.alloc(256)), null);
});

test('turns Chrome setup failures into one Needs setup sentence, and leaves other failures alone', async () => {
  const configPath = '~/data/config.json';
  const missing = (() => { try { resolveChromePath('/nonexistent/chrome'); } catch (error) { return error; } })();
  assert.match(setupMessage(missing, configPath), /^chromePath in ~\/data\/config\.json does not point to Chrome\./);
  assert.match(setupMessage(new Error('Chrome or Chromium was not found. Set chromePath in config.json.'), configPath), /^Chrome was not found\. Install Google Chrome, or set chromePath in ~\/data\/config\.json\.$/);
  assert.match(setupMessage(new Error('Chrome 120+ is required, but HeadlessChrome/110.0.0.0 was found'), configPath), /^HeadlessChrome\/110\.0\.0\.0 is too old\. Install Chrome 120 or newer/);
  assert.match(setupMessage(new Error('Chrome exited during startup (code 1, signal none)'), configPath), /^Chrome did not start \(Chrome exited during startup \(code 1, signal none\)\)\. /);
  assert.match(setupMessage(new Error('config.maxTabs must be an integer from 1 to 500'), configPath), /^Fix ~\/data\/config\.json: config\.maxTabs/);
  assert.equal(setupMessage(new Error('config.profile or config.profileDir changed; restart the extension to use the new profile'), configPath), 'Restart the extension to use the profile settings in ~/data/config.json.');
  assert.match(setupMessage(new Error('Invalid JSON in ~/data/config.json: Unexpected token'), configPath), /^Fix ~\/data\/config\.json: invalid JSON, Unexpected token$/);
  assert.equal(setupMessage(new Error('The browser is shutting down'), configPath), null);
  const ownMacChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const refused = (() => { try { resolveChromePath(ownMacChrome, { platform: 'darwin', home: '/Users/test' }); } catch (error) { return error; } })();
  assert.match(refused.message, /^config\.chromePath is inside Google Chrome\.app/);
  assert.equal(setupMessage(refused, configPath), MAC_OWN_CHROME_NOTE);
  const notFound = (() => { try { return resolveChromePath(null, { platform: 'darwin', home: '/nonexistent-home' }); } catch (error) { return error; } })();
  assert.ok(notFound instanceof Error);
  assert.equal(setupMessage(notFound, configPath), MAC_OWN_CHROME_NOTE);
  assert.ok(MAC_OWN_CHROME_NOTE.length <= 200);
  const longPath = `~/${'deep/'.repeat(40)}config.json`;
  const short = setupMessage(new Error('Chrome or Chromium was not found.'), longPath);
  assert.ok(short.length <= 200);
  assert.match(short, /set chromePath in the extension's config\.json\.$/);

  const calls = [];
  const notice = createSetupNotice({
    host: {
      needsConfiguration: async (message) => {
        await new Promise((resolve) => setTimeout(resolve, message === null ? 0 : 20));
        calls.push(message);
      },
    },
    configPath,
  });
  notice.report(missing);
  await new Promise((resolve) => setImmediate(resolve));
  notice.report(missing);
  notice.clear();
  await notice.clear();
  assert.deepEqual(calls.map((message) => message === null ? null : 'shown'), ['shown', null]);
});
