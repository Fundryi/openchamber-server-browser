import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SURFACE_VIEWER_CONTROLS_HEADER, SURFACE_VIEWER_HEADER } from '@openchamber/sdk';
import { WebSocket } from 'ws';
import { createBrowserManager } from '../src/browser-manager.js';
import { createBrowserRuntime } from '../src/browser-runtime.js';
import { connectCdp } from '../src/cdp-client.js';
import { createChromeProcess, resolveChromePath } from '../src/chrome-process.js';
import { adoptChrome, isProcessAlive, launchPersistentChrome } from '../src/persistent-chrome.js';
import { connectSharedDownloads, createDownloads, downloadOwnerKey } from '../src/downloads.js';
import { createService } from '../src/service.js';
import { createSharedBrowser } from '../src/shared-browser.js';
import { createStatusSection, treeBytes } from '../src/status-section.js';
import { createPermissionStore } from '../src/permissions.js';
import { createUploads } from '../src/uploads.js';

const modifiers = Object.freeze({ alt: false, ctrl: false, meta: false, shift: false });

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

const close = (server) => new Promise((resolve) => server.close(resolve));

const waitFor = async (predicate, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const html = (body, title) => `<!doctype html>
<html><head><title>${title}</title><style>
body { margin: 0; font-family: sans-serif; min-height: 2400px; }
#surface { position: absolute; left: 10px; top: 10px; width: 130px; height: 44px; }
#name { position: absolute; left: 10px; top: 70px; }
#mark { position: absolute; left: 10px; top: 120px; }
#output { position: absolute; left: 10px; top: 180px; }
#hash { position: absolute; left: 10px; top: 230px; }
</style></head><body>${body}</body></html>`;

const DOWNLOAD_BYTES = Buffer.from('%PDF fixture bytes for the download test\n');
const slowResponses = new Set();

const startWebFixture = async () => {
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url === '/selects') {
      response.setHeader('content-security-policy', "default-src 'self'; style-src 'none'; script-src 'unsafe-inline'");
      response.end(html(`
        <input id="name" aria-label="Name" value="initial">
        <select id="native"><option>One</option><option>Two</option></select>
        <select id="listbox" size="2"><option>One</option><option>Two</option></select>
        <button id="custom" role="combobox">Custom menu</button>
      `, 'Select compatibility'));
      return;
    }
    if (request.url === '/form') {
      response.end(html(`
        <section id="dialog"><p>Inside the dialog</p>
          <select id="country" aria-label="Country">
            <option value="">Choose</option>
            <option value="ca">  Canada
              (CA) </option>
            <option value="us" label="United States">US</option>
            <option value="mx" disabled>Mexico</option>
            <optgroup label="Closed" disabled><option value="xx">Nowhere</option></optgroup>
            <option value="t1">Twin</option>
            <option value="t2">Twin</option>
          </select>
        </section>
        <p>Outside the dialog</p>
        <select id="many" multiple><option>A</option></select>
        <select id="long"></select>
        <button id="custom" role="combobox">Custom</button>
        <script>
          window.changes = 0;
          document.querySelector('#country').addEventListener('change', () => { window.changes += 1; });
          const long = document.querySelector('#long');
          for (let i = 0; i < 40; i += 1) long.add(new Option(i === 0 ? 'x'.repeat(100) : 'Option ' + i, String(i)));
        </script>
      `, 'Form'));
      return;
    }
    if (request.url === '/splash') {
      response.end(html(`
        <h1 id="status">Loading splash</h1>
        <script>
          addEventListener('load', () => setTimeout(() => fetch('/api/chunk').then(() => {
            document.querySelector('#status').textContent = 'App ready';
          }), 300));
        </script>
      `, 'Splash'));
      return;
    }
    if (request.url === '/busy') {
      response.end(html(`
        <output id="ticks">0</output>
        <script>setInterval(() => { const t = document.querySelector('#ticks'); t.textContent = String(Number(t.textContent) + 1); }, 100);</script>
      `, 'Busy'));
      return;
    }
    if (request.url === '/next') {
      response.end(html('<h1>Next page</h1><a href="/">Home</a>', 'Next'));
      return;
    }
    if (request.url.startsWith('/api')) {
      request.resume();
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ token: 'abc', ok: true }));
      return;
    }
    if (request.url === '/inspect') {
      response.end(html(`
        <button id="surface" onclick="console.error('boom from page'); fetch('/api?token=secret', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'hunter2', name: 'ada' }) })">Run</button>
      `, 'Inspect'));
      return;
    }
    if (request.url === '/menu') {
      response.end(html(`
        <div id="surface">Plain area</div>
        <div id="custom" style="position:absolute;left:10px;top:300px;width:130px;height:44px">Custom</div>
        <p id="words" style="position:absolute;left:10px;top:400px">Copy these words</p>
        <script>
          window.clicks = 0;
          window.escapes = 0;
          addEventListener('click', () => { window.clicks += 1; });
          addEventListener('keydown', (event) => { if (event.key === 'Escape') window.escapes += 1; });
          document.querySelector('#custom').addEventListener('contextmenu', (event) => {
            event.preventDefault();
            document.title = 'Custom menu';
          });
        </script>
      `, 'Menu'));
      return;
    }
    if (request.url === '/tabs') {
      response.end(html(`
        <a id="surface" href="/next" target="_blank">Open next</a>
        <button id="mark" onclick="window.open('/next', 'popup')">Open popup</button>
      `, 'Tabs'));
      return;
    }
    if (request.url === '/headers') {
      const sent = { userAgent: request.headers['user-agent'], hints: request.headers['sec-ch-ua'] ?? null };
      response.end(html(`<pre id="headers">${JSON.stringify(sent)}</pre>`, 'Headers'));
      return;
    }
    if (request.url === '/title') {
      response.end(html('<button id="surface" onclick="document.title = \'Renamed by the page\'">Rename</button>', 'Title before'));
      return;
    }
    if (request.url === '/slow') {
      response.write('<!doctype html><title>Slow</title><p>Still loading');
      const timer = setTimeout(() => response.end('</p>'), 10_000);
      response.once('close', () => clearTimeout(timer));
      return;
    }
    if (request.url === '/hang') {
      response.end(html('<button id="hang" onclick="for (;;) {}">Hang</button>', 'Hang'));
      return;
    }
    if (request.url === '/copy') {
      response.end(html(`
        <input id="secret" type="password" value="hunter2">
        <div id="host"></div>
        <iframe id="frame" srcdoc="<textarea id='inner'>frame text</textarea>"></iframe>
        <script>
          document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<input id="shadowed" value="shadow text">';
        </script>
      `, 'Copy'));
      return;
    }
    if (request.url === '/keys') {
      response.end(html(`
        <textarea id="notes"></textarea>
        <form id="form"><input id="field" value="hello world"></form>
        <output id="submits">0</output>
        <script>
          document.querySelector('#form').addEventListener('submit', (event) => {
            event.preventDefault();
            const submits = document.querySelector('#submits');
            submits.textContent = String(Number(submits.textContent) + 1);
          });
        </script>
      `, 'Keys'));
      return;
    }
    if (request.url === '/dialogs') {
      response.end(html(`
        <button id="surface" onclick="document.querySelector('#output').textContent = String(confirm('Delete the draft?'))">Delete</button>
        <button id="mark" onclick="alert('Saved'); document.querySelector('#output').textContent = 'after alert'">Save</button>
        <button id="name" onclick="document.querySelector('#output').textContent = String(prompt('Your name?', 'Ada'))">Name</button>
        <div id="output">Waiting</div>
      `, 'Dialogs'));
      return;
    }
    if (request.url === '/upload') {
      response.end(html(`
        <input id="surface" type="file">
        <input id="mark" type="file" multiple>
        <div id="output">Waiting</div>
        <script>
          const show = async (event) => {
            const files = await Promise.all(Array.from(event.target.files, async (file) => {
              const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
              return file.name + ':' + file.size + ':' + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
            }));
            document.querySelector('#output').textContent = files.join(' ');
          };
          for (const input of document.querySelectorAll('input')) input.addEventListener('change', show);
        </script>
      `, 'Upload'));
      return;
    }
    if (request.url === '/downloads') {
      response.end(html(`
        <a id="surface" href="/report.pdf">Report</a>
        <a id="mark" href="/slow.bin">Slow</a>
      `, 'Downloads'));
      return;
    }
    if (request.url === '/framed') {
      response.end(html('<iframe id="frame" src="/downloads" width="400" height="200"></iframe>', 'Framed'));
      return;
    }
    if (request.url === '/report.pdf') {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.pdf"' });
      response.end(DOWNLOAD_BYTES);
      return;
    }
    if (request.url === '/slow.bin') {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.bin"', 'content-length': '10000000' });
      response.write(Buffer.alloc(4096, 1));
      slowResponses.add(response);
      response.on('close', () => slowResponses.delete(response));
      return;
    }
    if (request.url === '/trusted') {
      response.end(html(`
        <button id="surface" onclick="document.querySelector('#output').textContent = 'trusted ' + event.isTrusted">Trusted</button>
        <button id="mark" onclick="document.querySelector('#output').textContent = 'clicked through'">Covered</button>
        <div id="banner" style="position:absolute; left:0; top:100px; width:400px; height:80px; background:#fff">Cookie banner</div>
        <div id="output">Waiting</div>
      `, 'Trusted'));
      return;
    }
    response.end(html(`
      <button id="surface" onclick="this.textContent='Surface clicked'">Surface</button>
      <input id="name" aria-label="Name" value="initial">
      <button id="mark" onclick="document.querySelector('#output').textContent=document.querySelector('#name').value">Mark</button>
      <div id="output">Waiting</div>
      <a id="hash" href="#section">Section</a>
      <h1 id="section" style="margin-top:320px">Browser fixture</h1>
    `, 'Fixture'));
  });
  const port = await listen(server);
  return { server, origin: `http://127.0.0.1:${port}` };
};

let chromePath = null;
try {
  chromePath = resolveChromePath();
} catch {}

test('runs every browser action and the shared surface against real Chrome', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());

  const opened = await runtime.perform('browser.open', { url: `${web.origin}/`, viewport: 'desktop' });
  const initial = await runtime.perform('browser.snapshot', {});
  const inspected = await runtime.perform('browser.inspect', { selector: '#name' });
  await runtime.perform('browser.type', { selector: '#name', value: 'Ada', submit: false });
  await runtime.perform('browser.click', { selector: '#mark' });
  const marked = await runtime.perform('browser.snapshot', {});
  const scrolled = await runtime.perform('browser.scroll', { direction: 'bottom' });
  const capture = await runtime.perform('browser.capture', { label: 'fixture' });
  const resized = await runtime.perform('browser.resize', { viewport: 'mobile' });
  await runtime.perform('browser.open', { url: `${web.origin}/next`, tabId: opened.tabId });
  const back = await runtime.perform('browser.back', {});
  const forward = await runtime.perform('browser.forward', {});

  assert.equal(opened.opened, true);
  assert.equal(opened.url, `${web.origin}/`);
  assert.match(initial.text, /Browser fixture/);
  assert.equal(inspected.tag, 'input');
  assert.match(marked.text, /Ada/);
  assert.equal(scrolled.atBottom, true);
  assert.equal(Buffer.from(capture.base64, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual(resized.viewport, { mode: 'mobile', width: 390, height: 844 });
  assert.equal(back.title, 'Fixture');
  assert.equal(forward.title, 'Next');

  await runtime.perform('browser.back', {});
  await runtime.perform('browser.scroll', { direction: 'top' });
  const frame = await runtime.surfaceFrame({ after: 0, wait: 10_000 });
  await runtime.surfaceInput([
    { type: 'pointer', action: 'down', x: 30, y: 30, button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', x: 30, y: 30, button: 0, buttons: 0, modifiers },
  ]);
  const afterPointer = await runtime.perform('browser.snapshot', {});
  const page = await runtime.ensurePage();
  const withinDocument = Promise.withResolvers();
  const stopWatchingNavigation = page.cdp.onEvent((event) => {
    if (event.sessionId === page.sessionId && event.method === 'Page.navigatedWithinDocument') withinDocument.resolve();
  });
  await runtime.surfaceInput([
    { type: 'pointer', action: 'down', x: 30, y: 240, button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', x: 30, y: 240, button: 0, buttons: 0, modifiers },
  ]);
  await withinDocument.promise;
  stopWatchingNavigation();
  assert.equal(runtime.url, `${web.origin}/#section`);
  await runtime.surfaceResize({ width: 700, height: 500 });
  const afterSurfaceResize = await runtime.perform('browser.snapshot', {});
  const filled = await runtime.perform('browser.resize', { viewport: 'fill' });

  assert.equal(frame.mime, 'image/jpeg');
  assert.ok(frame.bytes.length > 100);
  assert.match(afterPointer.text, /Surface clicked/);
  assert.deepEqual(afterSurfaceResize.viewport, { mode: 'mobile', width: 390, height: 844 });
  assert.deepEqual(filled.viewport, { mode: 'custom', width: 700, height: 500 });

  runtime.surfaceControl('user');
  await assert.rejects(
    runtime.perform('browser.snapshot', {}),
    /user controls the browser/i,
  );
  runtime.surfaceControl('agent');
  assert.match((await runtime.perform('browser.snapshot', {})).text, /Browser fixture/);
});

test('clicks like a user, and refuses an element something else covers', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/trusted` });

  const clicked = await runtime.perform('browser.click', { selector: '#surface' });
  const trusted = await runtime.perform('browser.snapshot', {});
  await assert.rejects(runtime.perform('browser.click', { selector: '#mark' }), /covered by #banner \("Cookie banner"\)/);
  const after = await runtime.perform('browser.snapshot', {});

  assert.equal(clicked.clicked, '#surface');
  assert.equal('x' in clicked, false);
  assert.match(trusted.text, /trusted true/);
  assert.doesNotMatch(after.text, /clicked through/);
});

test('answers page dialogs for the agent and leaves the viewer\'s for the dock', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/dialogs`, viewport: 'desktop' });
  const output = async () => (await runtime.perform('browser.snapshot', { selector: '#output' })).text.trim();

  // An agent's alert is accepted and its confirm dismissed, and the action says so.
  const saved = await runtime.perform('browser.click', { selector: '#mark' });
  const deleted = await runtime.perform('browser.click', { selector: '#surface' });
  assert.deepEqual(saved.dialogs, [{ type: 'alert', message: 'Saved', answer: 'accepted' }]);
  assert.deepEqual(deleted.dialogs, [{ type: 'confirm', message: 'Delete the draft?', answer: 'dismissed' }]);
  assert.equal(await output(), 'false');

  // The viewer's prompt waits for the dock, and its answer reaches the page.
  await runtime.configureViewport({ mode: 'auto', source: 'viewer', mobile: false });
  await runtime.surfaceResize({ width: 800, height: 600, scale: 1 });
  await runtime.surfaceFrame({ after: 0, wait: 10_000 });
  const page = await runtime.ensurePage();
  const innerWidth = async () => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression: 'innerWidth', returnByValue: true })).result.value;
  const point = await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', {
    expression: 'JSON.stringify(document.querySelector("#name").getBoundingClientRect())', returnByValue: true,
  });
  const box = JSON.parse(point.result.value);
  const press = (action, buttons) => ({ type: 'pointer', action, x: (box.left + 5) * runtime.scale, y: (box.top + 5) * runtime.scale, button: 0, buttons, modifiers });
  // The input returns once the dialog opens, since OpenChamber restarts a
  // service whose request outlives its timeout, and input it sends while the
  // dialog waits is dropped.
  await runtime.surfaceInput([press('down', 1), press('up', 0)]);
  assert.deepEqual(runtime.dialog, { type: 'prompt', message: 'Your name?', defaultPrompt: 'Ada' });
  await runtime.surfaceInput([press('down', 1), press('up', 0)]);
  // The dock grows for the dialog and the panel shrinks; the page takes the
  // size once it is answered.
  const resized = await Promise.race([
    runtime.surfaceResize({ width: 700, height: 500, scale: 1 }).then(() => 'resized'),
    new Promise((resolve) => setTimeout(resolve, 3_000, 'stalled')),
  ]);
  assert.equal(resized, 'resized');
  await runtime.answerDialog(true, 'Grace');
  assert.equal(runtime.dialog, null);
  assert.equal(await output(), 'Grace');
  await waitFor(async () => await innerWidth() === 700);

  // One left open is answered for the agent before its next action.
  await runtime.surfaceInput([press('down', 1), press('up', 0)]);
  assert.notEqual(runtime.dialog, null);
  const next = await runtime.perform('browser.snapshot', {});
  assert.deepEqual(next.dialogs, [{ type: 'prompt', message: 'Your name?', answer: 'dismissed' }]);
  assert.equal(await output(), 'null');
});

test('uploads the viewer\'s files in chunks to the page\'s file chooser and tells an agent it cannot', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const dataDir = fs.mkdtempSync(`${os.tmpdir()}/openchamber-server-browser-upload-test-`);
  context.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const uploads = createUploads({ dataDir, maxBytes: 120_000 });
  context.after(() => uploads.close());
  const runtimes = [];
  const manager = createBrowserManager({
    createRuntime: () => {
      const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin], uploads });
      runtimes.push(runtime);
      return runtime;
    },
  });
  const service = createService({ runtime: manager, token: 'upload-token', port: 0 });
  const { port } = await service.listen();
  context.after(() => service.close());
  const post = async (path, body, viewer = 'viewer-a') => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer upload-token', [SURFACE_VIEWER_HEADER]: viewer, [SURFACE_VIEWER_CONTROLS_HEADER]: '1' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const chat = { directory: '/repo', sessionId: 'ses_upload' };
  await manager.perform('browser.open', { url: `${web.origin}/upload`, viewport: 'desktop' }, undefined, chat);
  const [runtime] = runtimes;
  const page = await runtime.ensurePage();
  const evaluate = async (expression) => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const output = () => evaluate('document.querySelector("#output").textContent');
  const chooser = () => manager.state().scopes[0].fileChooser;
  const generation = () => manager.state().generation;
  const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

  await manager.perform('browser.click', { selector: '#surface' }, undefined, chat);
  const snapshot = await manager.perform('browser.snapshot', {}, undefined, chat);
  assert.equal(snapshot.fileChooser, 'A file chooser is open on this page; agents cannot upload files; ask the person to take over and choose one.');
  const single = chooser();
  assert.equal(single.multiple, false);
  const file = { name: '../../notes report.bin', size: 100_000 };
  assert.equal((await post('/browser/upload/start', { chooserId: single.id, generation: generation(), files: [file] })).status, 400);

  await runtime.configureViewport({ mode: 'auto', source: 'viewer', mobile: false });
  await runtime.surfaceResize({ width: 800, height: 600, scale: 1 });
  await runtime.surfaceFrame({ after: 0, wait: 10_000 });
  await manager.surfaceControl('user', 'viewer-a');
  const clickInput = async (selector) => {
    const before = chooser()?.id;
    const box = JSON.parse(await evaluate(`JSON.stringify(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`));
    const press = (action, buttons) => ({ type: 'pointer', action, x: (box.left + 5) * runtime.scale, y: (box.top + 5) * runtime.scale, button: 0, buttons, modifiers });
    await manager.surfaceInput([press('down', 1), press('up', 0)], { viewer: 'viewer-a', frameSeq: 0 });
    await waitFor(() => chooser() !== null && chooser().id !== before);
    return chooser();
  };

  const bytes = crypto.randomBytes(100_000);
  assert.equal((await post('/browser/upload/start', { chooserId: single.id, generation: generation(), files: [file] }, 'viewer-b')).status, 400);
  assert.equal((await post('/browser/upload/start', { chooserId: single.id, generation: generation(), files: [file, file] })).status, 400);
  const started = await post('/browser/upload/start', { chooserId: single.id, generation: generation(), files: [file] });
  assert.equal(started.status, 200);
  const { uploadId } = started.body;
  const chunk = (offset, length = 45_000) => ({ uploadId, file: 0, offset, data: bytes.subarray(offset, offset + length).toString('base64') });
  assert.equal((await post('/browser/upload/chunk', chunk(0), 'viewer-b')).status, 400);
  assert.equal((await post('/browser/upload/chunk', chunk(1_000))).status, 400);
  assert.equal((await post('/browser/upload/chunk', chunk(90_000, 9_000))).status, 400);
  assert.equal((await post('/browser/upload/finish', { uploadId })).status, 400);
  const sent = await Promise.all([chunk(90_000, 10_000), chunk(0), chunk(45_000)].map((body) => post('/browser/upload/chunk', body)));
  assert.deepEqual(sent.map(({ status }) => status), [200, 200, 200]);
  assert.equal((await post('/browser/upload/chunk', chunk(0))).status, 400);
  const finished = await post('/browser/upload/finish', { uploadId });
  assert.equal(finished.status, 200);
  assert.equal(finished.body.scopes[0].fileChooser, null);
  await waitFor(async () => await output() !== 'Waiting');
  assert.equal(await output(), `notes report.bin:100000:${digest(bytes)}`);
  assert.equal(fs.existsSync(`${dataDir}/uploads/${uploadId}`), true);

  const multiple = await clickInput('#mark');
  assert.equal(multiple.multiple, true);
  const overCap = await post('/browser/upload/start', { chooserId: multiple.id, generation: generation(), files: [{ name: 'a.bin', size: 100_000 }, { name: 'b.bin', size: 30_000 }] });
  assert.equal(overCap.status, 400);
  assert.match(overCap.body.error, /at most/);
  const small = Buffer.from('second file');
  const many = await post('/browser/upload/start', { chooserId: multiple.id, generation: generation(), files: [{ name: 'one.txt', size: small.length }, { name: 'empty.txt', size: 0 }] });
  await post('/browser/upload/chunk', { uploadId: many.body.uploadId, file: 0, offset: 0, data: small.toString('base64') });
  assert.equal((await post('/browser/upload/finish', { uploadId: many.body.uploadId })).status, 200);
  await waitFor(async () => (await output()).startsWith('one.txt'));
  assert.equal(await output(), `one.txt:${small.length}:${digest(small)} empty.txt:0:${digest(Buffer.alloc(0))}`);

  const replaced = await clickInput('#surface');
  const late = await post('/browser/upload/start', { chooserId: replaced.id, generation: generation(), files: [{ name: 'late.txt', size: 4 }] });
  await post('/browser/upload/chunk', { uploadId: late.body.uploadId, file: 0, offset: 0, data: Buffer.from('late').toString('base64') });
  let replacement = null;
  await assert.rejects(
    runtime.uploadFinish(late.body.uploadId, async () => { replacement = await clickInput('#mark'); }),
    /no longer open/,
  );
  assert.equal(await evaluate('document.querySelector("#mark").files.length + document.querySelector("#surface").files.length'), 3);
  assert.equal(chooser().id, replacement.id);
  assert.equal(uploads.get(late.body.uploadId), null);

  const failed = await post('/browser/upload/start', { chooserId: replacement.id, generation: generation(), files: [{ name: 'x.txt', size: 1 }] });
  assert.equal((await post('/browser/upload/cancel', { uploadId: failed.body.uploadId })).status, 200);
  assert.equal(uploads.get(failed.body.uploadId), null);
  assert.equal(chooser().id, replacement.id);
  assert.equal((await post('/browser/upload/cancel', { chooserId: replacement.id, generation: generation() })).status, 200);
  assert.equal(chooser(), null);
  assert.equal((await post('/browser/upload/start', { chooserId: replacement.id, generation: generation(), files: [{ name: 'gone.txt', size: 1 }] })).status, 404);

  await manager.surfaceControl('none');
  await manager.perform('browser.open', { url: `${web.origin}/next`, tabId: runtime.tabs[0].id }, undefined, chat);
  await waitFor(() => !fs.existsSync(`${dataDir}/uploads/${uploadId}`));
});

test('downloads a link into the runtime\'s own folder, notes it for the agent, and saves it into the chat\'s project', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 60_000 }, async (context) => {
  const web = await startWebFixture();
  context.after(() => {
    for (const response of slowResponses) response.destroy();
    return close(web.server);
  });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-download-test-'));
  context.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const project = path.join(work, 'project');
  const outside = path.join(work, 'outside');
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  const manager = createBrowserManager({
    createRuntime: (owner) => createBrowserRuntime({ chromePath, allowedOrigins: [web.origin], owner }),
  });
  const service = createService({ runtime: manager, token: 'download-token', port: 0 });
  const { port } = await service.listen();
  let closed = false;
  context.after(() => (closed ? null : service.close()));
  const call = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { authorization: 'Bearer download-token' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
  };
  const chat = { directory: project, sessionId: 'ses_download' };
  await manager.perform('browser.open', { url: `${web.origin}/downloads` }, undefined, chat);
  const scopeId = manager.state().scopes[0].id;
  const list = async () => (await call('GET', `/browser/downloads?scopeId=${encodeURIComponent(scopeId)}`)).body;

  const clicked = await manager.perform('browser.click', { selector: '#surface' }, undefined, chat);
  assert.equal(clicked.downloadsStarted[0].name, 'report.pdf');
  await waitFor(async () => (await list()).items[0]?.state === 'done', 10_000);
  const listed = await list();
  assert.equal(listed.keptForDays, 7);
  assert.equal(listed.items[0].totalBytes, DOWNLOAD_BYTES.length);
  assert.equal(manager.state().downloads.items[0].name, 'report.pdf');
  const snapshot = await manager.perform('browser.snapshot', {}, undefined, chat);
  const note = snapshot.downloads[0];
  assert.equal(note.state, 'done');
  assert.deepEqual(fs.readFileSync(note.path), DOWNLOAD_BYTES);
  const id = listed.items[0].id;

  assert.equal(fs.existsSync(path.join(project, 'downloads')), false);
  const first = await call('POST', '/browser/downloads/save', { scopeId, id });
  const second = await call('POST', '/browser/downloads/save', { scopeId, id });
  assert.deepEqual([first.body.path, second.body.path], ['downloads/report.pdf', 'downloads/report (1).pdf']);
  assert.deepEqual(fs.readFileSync(path.join(project, 'downloads', 'report (1).pdf')), DOWNLOAD_BYTES);
  assert.equal((await list()).items[0].savedPath, 'downloads/report (1).pdf');
  fs.rmSync(path.join(project, 'downloads'), { recursive: true });
  fs.symlinkSync(outside, path.join(project, 'downloads'), 'junction');
  const escaped = await call('POST', '/browser/downloads/save', { scopeId, id });
  assert.equal(escaped.status, 400);
  assert.match(escaped.body.error, /outside the project/);
  assert.deepEqual(fs.readdirSync(outside), []);

  await manager.perform('browser.click', { selector: '#mark' }, undefined, chat);
  const running = (await list()).items.find((item) => item.name === 'slow.bin');
  assert.equal(running.state, 'in_progress');
  assert.equal((await call('POST', '/browser/downloads/remove', { scopeId, id: running.id })).status, 400);
  assert.equal((await call('POST', '/browser/downloads/cancel', { scopeId, id: running.id })).status, 200);
  await waitFor(async () => (await list()).items.find((item) => item.id === running.id).state === 'canceled', 10_000);
  assert.equal((await call('POST', '/browser/downloads/remove', { scopeId, id: running.id })).status, 200);
  assert.equal((await call('POST', '/browser/downloads/remove', { scopeId, id })).status, 200);
  assert.equal(fs.existsSync(note.path), false);
  assert.deepEqual((await list()).items, []);
  assert.equal((await call('POST', '/browser/downloads/save', { scopeId, id })).status, 404);

  closed = true;
  await service.close();
  assert.equal(fs.existsSync(path.dirname(note.path)), false);
});

test('downloads in the saved browser belong to the chat whose tab or frame started them, and stop as interrupted when Chrome goes', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 90_000 }, async (context) => {
  const web = await startWebFixture();
  context.after(() => {
    for (const response of slowResponses) response.destroy();
    return close(web.server);
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-'));
  const profileDir = path.join(dataDir, 'chrome-profile');
  let manager = null;
  let downloads = null;
  let shared = null;
  context.after(async () => {
    await manager?.close();
    await downloads?.close();
    await adoptChrome({ profileDir, proxyServer: null });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const start = async () => {
    downloads = createDownloads({ dataDir, deferred: true });
    shared = createSharedBrowser({
      chromePath, dataDir, allowedOrigins: [web.origin], downloadPath: path.join(dataDir, 'downloads'),
      onProxyBound: () => downloads.open(), beforeProxyClose: (finalization) => downloads.finalize(finalization),
    });
    connectSharedDownloads(shared, downloads);
    manager = createBrowserManager({ shared, createRuntime: (owner) => createBrowserRuntime({ chromePath, shared, owner, downloads }) });
    assert.equal(downloads.opened, false);
    await manager.start();
    assert.equal(downloads.opened, true);
  };
  await start();
  const chatA = { directory: '/repo', sessionId: 'ses_plain' };
  const chatB = { directory: '/repo', sessionId: 'ses_framed' };
  await manager.perform('browser.open', { url: `${web.origin}/downloads` }, undefined, chatA);
  await manager.perform('browser.open', { url: `${web.origin}/framed` }, undefined, chatB);
  assert.equal(manager.state().scopes.length, 2);
  const listOf = (chat) => downloads.list(downloadOwnerKey(chat));
  const framed = await manager.perform('browser.snapshot', {}, undefined, chatB);
  const frameTab = framed.tabs.find((tab) => tab.url.endsWith('/framed')).id;
  const clickInFrame = (selector) => shared.ensure().then(async ({ endpoint }) => {
    const cdp = await connectCdp(endpoint);
    try {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: frameTab, flatten: true });
      await cdp.sendSession(sessionId, 'Runtime.evaluate', { expression: `document.querySelector('#frame').contentDocument.querySelector('${selector}').click()` });
    } finally {
      cdp.close();
    }
  });
  await clickInFrame('#surface');
  await waitFor(() => listOf(chatB)[0]?.state === 'done', 10_000);
  assert.equal(listOf(chatB)[0].name, 'report.pdf');
  assert.deepEqual(listOf(chatA), []);
  assert.deepEqual(downloads.list(downloadOwnerKey(null)), []);
  const [item] = listOf(chatB);
  assert.deepEqual(fs.readFileSync(path.join(dataDir, 'downloads', item.id)), DOWNLOAD_BYTES);

  await clickInFrame('#mark');
  await waitFor(() => listOf(chatB).some((entry) => entry.name === 'slow.bin' && entry.state === 'in_progress'), 10_000);
  await shared.stopBrowser();
  const slow = listOf(chatB).find((entry) => entry.name === 'slow.bin');
  assert.equal(slow.state, 'failed');
  assert.equal(slow.error, 'interrupted');

  await manager.close();
  await downloads.close();
  await start();
  await manager.perform('browser.snapshot', {}, undefined, chatB);
  assert.deepEqual(listOf(chatB).map(({ name, state }) => [name, state]), [['slow.bin', 'failed'], ['report.pdf', 'done']]);

  await manager.perform('browser.open', { url: `${web.origin}/downloads` }, undefined, chatA);
  await manager.perform('browser.click', { selector: '#mark' }, undefined, chatA);
  await waitFor(() => listOf(chatA).some((entry) => entry.name === 'slow.bin' && entry.state === 'in_progress'), 10_000);
  await manager.close();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'downloads', 'index.json'), 'utf8')).items;
  assert.deepEqual(saved.filter((entry) => entry.owner.sessionId === chatA.sessionId).map(({ state, error }) => [state, error]), [['failed', 'interrupted']]);
  await downloads.close();
  await start();
  assert.deepEqual(listOf(chatA).map(({ name, state, error }) => [name, state, error]), [['slow.bin', 'failed', 'interrupted']]);
});

test('removes the temporary Chrome profile on shutdown', { skip: chromePath ? false : 'Chrome is unavailable' }, async () => {
  const chrome = createChromeProcess({ chromePath });
  const running = await chrome.ensure();
  const profileDir = running.profileDir;
  assert.ok(Number.isInteger(running.pid));
  assert.equal(chrome.pid, running.pid);
  process.kill(running.pid, 0);

  await chrome.close();

  assert.equal(fs.existsSync(profileDir), false);
  assert.notEqual(running.process.exitCode === null && running.process.signalCode === null, true);
  assert.throws(() => process.kill(running.pid, 0), { code: 'ESRCH' });
});

const chromeCommandLines = () => (process.platform === 'win32'
  ? execFileSync('powershell', ['-NoProfile', '-Command', "(Get-CimInstance Win32_Process -Filter 'Name=''chrome.exe''').CommandLine"], { encoding: 'utf8' })
  : execFileSync('ps', ['-A', '-ww', '-o', 'args='], { encoding: 'utf8' })).split(/\r?\n/);

test('leaves no Chrome and no profile behind when Chrome does not get ready in time', { skip: chromePath ? false : 'Chrome is unavailable' }, async () => {
  const chrome = createChromeProcess({ chromePath, startupTimeoutMs: 1 });
  const failed = assert.rejects(chrome.ensure(), /Timed out/);
  let profileDir = null;
  const deadline = Date.now() + 10_000;
  while (!profileDir && Date.now() < deadline) {
    profileDir = chrome.profileDir;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(profileDir, 'the launch never created its profile');

  await failed;

  assert.equal(fs.existsSync(profileDir), false);
  const flag = new RegExp(`--user-data-dir=${profileDir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?=["\\s]|$)`, 'i');
  assert.deepEqual(chromeCommandLines().filter((line) => flag.test(line)), []);
  await chrome.close();
});

test('presents itself as regular Chrome, which Google sign-in requires', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page that shows the headers its request came with.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());

  // When the browser opens it.
  await runtime.perform('browser.open', { url: `${web.origin}/headers` });
  const page = await runtime.ensurePage();
  const evaluate = async (expression) => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
  })).result.value;

  // Then neither the request nor the page says the browser is headless or automated, and the client hints stay.
  const sent = JSON.parse(await evaluate('document.querySelector("#headers").textContent'));
  assert.match(sent.userAgent, / Chrome\/\d+\.0\.0\.0 /);
  assert.doesNotMatch(sent.userAgent, /Headless/);
  assert.match(sent.hints ?? '', /Chromium/);
  assert.equal(await evaluate('navigator.userAgent'), sent.userAgent);
  assert.equal(await evaluate('navigator.webdriver'), false);
});

test('measures a real Chrome for Work Status as the system counts it, and closes it from there', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a chat's browser on a page.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const manager = createBrowserManager({ createRuntime: () => createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] }) });
  context.after(() => manager.close());
  await manager.perform('browser.open', { url: `${web.origin}/form` }, undefined, { directory: '/repo', sessionId: 'ses_status' });
  const pid = manager.state().scopes[0].chromePid;
  const section = createStatusSection({ runtime: manager });

  // When the section reads, then its figure stays under the resident sizes of
  // the same processes added up, which count shared Chromium code once per process.
  const rows = (await section.view('/repo')).rows;
  const browser = rows.at(-1);
  if (process.platform !== 'win32') {
    const [chrome] = rows;
    const resident = new Map(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map((line) => {
      const [processId, parent, kib] = line.trim().split(/\s+/).map(Number);
      return [processId, { parent, bytes: kib * 1024 }];
    }));
    const residentTotal = treeBytes(resident, [pid]).get(pid);
    assert.equal(chrome.id, 'chrome');
    assert.ok(chrome.content.values[0] > 0 && chrome.content.values[0] < 0.8 * residentTotal, `${chrome.content.values[0]} bytes counted, ${residentTotal} resident`);
  }

  // When its Close button is used, then Chrome is gone.
  await section.act(browser.actions[0].id);
  assert.deepEqual(manager.state().scopes, []);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('stops Chrome at once on close even when its page no longer answers', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page stuck in an endless loop, with native select styles that a graceful close would try to undo there.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/hang` });
  await runtime.setNativeSelectCompatibility(true);
  const page = await runtime.ensurePage();
  void page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression: 'document.querySelector("#hang").click()' }).catch(() => {});

  // When the runtime closes, then it finishes well inside the five seconds the host waits before killing the service.
  const started = Date.now();
  await runtime.close();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2_500, `closing took ${elapsed} ms`);
});


test('reload reloads the document even when its URL contains a fragment', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/#section` });
  await runtime.perform('browser.type', { selector: '#name', value: 'Before reload', submit: false });
  await runtime.perform('browser.click', { selector: '#mark' });
  assert.match((await runtime.perform('browser.snapshot', {})).text, /Before reload/);
  await runtime.command('reload');
  const snapshotText = () => runtime.perform('browser.snapshot', {}).then((snapshot) => snapshot.text, () => '');
  await waitFor(async () => /Waiting/.test(await snapshotText()));
  assert.equal(runtime.url, `${web.origin}/#section`);
  assert.doesNotMatch(await snapshotText(), /Before reload/);
});

test('applies and removes native select compatibility without reloading page state', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a CSP-protected page with native, listbox, and custom dropdown controls.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/selects` });
  await runtime.perform('browser.type', { selector: '#name', value: 'Preserved', submit: false });
  const page = await runtime.ensurePage();
  const appearances = async () => {
    const result = await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', {
      expression: `JSON.stringify({
        native: getComputedStyle(document.querySelector('#native')).appearance,
        listbox: getComputedStyle(document.querySelector('#listbox')).appearance,
        custom: getComputedStyle(document.querySelector('#custom')).appearance,
        value: document.querySelector('#name').value,
      })`,
      returnByValue: true,
    });
    return JSON.parse(result.result.value);
  };
  const before = await appearances();

  // When compatibility is enabled, then only the single-choice native select opts in.
  await runtime.setNativeSelectCompatibility(true);
  const enabled = await appearances();
  assert.equal(enabled.native, 'base-select');
  assert.equal(enabled.listbox, before.listbox);
  assert.equal(enabled.custom, before.custom);
  assert.equal(enabled.value, 'Preserved');

  // When the page navigates and compatibility is disabled, then it follows navigation and reverses without reload.
  await runtime.command('reload');
  let afterReload = null;
  await waitFor(async () => {
    afterReload = await appearances().catch(() => null);
    return afterReload?.value === 'initial' && afterReload.native === 'base-select';
  });
  assert.equal(afterReload.native, 'base-select');
  await runtime.perform('browser.type', { selector: '#name', value: 'Still here', submit: false });
  await runtime.setNativeSelectCompatibility(false);
  const disabled = await appearances();
  assert.equal(disabled.native, before.native);
  assert.equal(disabled.value, 'Still here');
});


test('types editing keys, Enter, select-all, and composed characters like a local keyboard', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page with a textarea and a single-field form.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/keys` });
  const page = await runtime.ensurePage();
  const evaluate = async (expression) => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
  })).result.value;
  const press = (key, code, pressed = {}) => runtime.surfaceInput(['down', 'up'].map((action) => ({
    type: 'key', action, key, code, modifiers: { ...modifiers, ...pressed },
  })));

  // When the viewer types text, Enter, AltGr and Option characters, two shortcuts, and punctuation.
  await evaluate('document.querySelector("#notes").focus()');
  await press('a', 'KeyA');
  await press('Enter', 'Enter');
  await press('b', 'KeyB');
  await press('@', 'KeyQ', { ctrl: true, alt: true });
  await press('@', 'Digit2', { alt: true });
  await press('c', 'KeyC', { ctrl: true });
  await press('d', 'KeyD', { alt: true });
  // Punctuation whose character codes match editing keys: '.' is Delete, "'" is ArrowRight, '!' is PageUp.
  await press('.', 'Period');
  await press('-', 'Minus');
  await press("'", 'Quote');
  await press('!', 'Digit1', { shift: true });
  await press('(', 'Digit9', { shift: true });

  // Then Enter adds a line, composed characters and punctuation are typed, and shortcuts type nothing.
  assert.equal(await evaluate('document.querySelector("#notes").value'), "a\nb@@.-'!(");

  // When a German keyboard's '-', on the US Slash key, arrives with the keyCode the viewer's browser reported, and then without one.
  await evaluate('window.keyCodes = []; document.addEventListener("keydown", (event) => window.keyCodes.push(event.keyCode))');
  await runtime.surfaceInput(['down', 'up'].map((action) => ({ type: 'key', action, key: '-', code: 'Slash', keyCode: 189, modifiers })));
  await press('-', 'Slash');

  // Then the page sees the viewer's code, and the US code of the key without it.
  assert.equal(await evaluate('JSON.stringify(window.keyCodes)'), '[189,191]');

  // When the caret moves with End and Home, and Meta+A selects the field.
  await evaluate('document.querySelector("#field").focus(); document.querySelector("#field").setSelectionRange(5, 5)');
  const selection = 'JSON.stringify([document.querySelector("#field").selectionStart, document.querySelector("#field").selectionEnd])';
  await press('End', 'End');
  const afterEnd = await evaluate(selection);
  await press('Home', 'Home');
  const afterHome = await evaluate(selection);
  await press('a', 'KeyA', { meta: true });
  const afterSelectAll = await evaluate(selection);
  await press('Enter', 'Enter');

  // Then each key runs Chrome's default action, and Enter submits the form.
  assert.equal(afterEnd, '[11,11]');
  assert.equal(afterHome, '[0,0]');
  assert.equal(afterSelectAll, '[0,11]');
  assert.equal(await evaluate('document.querySelector("#submits").textContent'), '1');
});

test('copies the focused selection through shadow roots and same-origin frames but never a password', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page with a password field, an open shadow root, and a same-origin frame.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/copy` });
  const page = await runtime.ensurePage();
  const select = (expression) => page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression });

  // When text is selected in each place, then only readable selections are copied.
  await select('const s = document.querySelector("#host").shadowRoot.querySelector("#shadowed"); s.focus(); s.setSelectionRange(0, 6)');
  assert.equal(await runtime.surfaceClipboard(), 'shadow');
  await select('const t = document.querySelector("#frame").contentDocument.querySelector("#inner"); t.focus(); t.setSelectionRange(0, 5)');
  assert.equal(await runtime.surfaceClipboard(), 'frame');
  await select('const p = document.querySelector("#secret"); p.focus(); p.select()');
  assert.equal(await runtime.surfaceClipboard(), '');
});

test('drags across page text to select it like a held mouse button', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page with a heading.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/next` });

  // When the viewer moves with the button held, as hosts report moves, then the text is selected.
  await runtime.surfaceInput([
    { type: 'pointer', action: 'down', x: 2, y: 40, button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'move', x: 80, y: 40, button: -1, buttons: 1, modifiers },
    { type: 'pointer', action: 'move', x: 200, y: 40, button: -1, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', x: 200, y: 40, button: 0, buttons: 0, modifiers },
  ]);
  assert.equal(await runtime.surfaceClipboard(), 'Next page');

  // When the viewer double-clicks a word and triple-clicks the line, then they are selected, as hosts send no click count.
  const click = (x) => [
    { type: 'pointer', action: 'down', x, y: 40, button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', x, y: 40, button: 0, buttons: 0, modifiers },
  ];
  await runtime.surfaceInput([...click(80), ...click(80)]);
  assert.equal(await runtime.surfaceClipboard(), 'page');
  // A press after the double click's window starts a new count.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await runtime.surfaceInput([...click(80), ...click(80), ...click(81)]);
  assert.equal((await runtime.surfaceClipboard()).trim(), 'Next page');
});

test('replaces a scope whose Chrome stopped with a fresh browser on the next action', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a chat whose scope runs a real Chrome.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtimes = [];
  const manager = createBrowserManager({
    createRuntime: () => {
      const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
      runtimes.push(runtime);
      return runtime;
    },
  });
  context.after(() => manager.close());
  const chat = { directory: '/repo', sessionId: 'ses_crash' };
  await manager.perform('browser.open', { url: `${web.origin}/` }, undefined, chat);
  const page = await runtimes[0].ensurePage();

  // When that Chrome exits.
  await page.cdp.send('Browser.close').catch(() => {});
  await waitFor(() => manager.state().notice !== null);

  // Then the old runtime refuses work, and the chat's next action starts a new browser.
  assert.deepEqual(manager.state().scopes, []);
  await assert.rejects(runtimes[0].perform('browser.snapshot', {}), /stopped unexpectedly|closed/);
  const reopened = await manager.perform('browser.open', { url: `${web.origin}/next` }, undefined, chat);
  assert.equal(reopened.title, 'Next');
  assert.equal(runtimes.length, 2);
});

test('tracks title, loading, and history for the dock, and stops a slow load', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page whose title changes when the user clicks it.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/title` });

  // When the user clicks it, then the title follows the page rather than the last agent action.
  await runtime.surfaceInput([
    { type: 'pointer', action: 'down', x: 30, y: 30, button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', x: 30, y: 30, button: 0, buttons: 0, modifiers },
  ]);
  await waitFor(() => runtime.title === 'Renamed by the page');

  // When the dock navigates and goes back, then history availability follows.
  await runtime.command('navigate', { url: `${web.origin}/next` });
  await waitFor(() => runtime.title === 'Next' && runtime.canGoBack && !runtime.isLoading);
  assert.equal(runtime.canGoForward, false);
  await runtime.command('back');
  await waitFor(() => runtime.url === `${web.origin}/title` && runtime.canGoForward);

  // When a slow page is stopped, then loading ends without waiting for the server.
  await runtime.command('navigate', { url: `${web.origin}/slow` });
  await waitFor(() => runtime.isLoading);
  await runtime.command('stop');
  await waitFor(() => !runtime.isLoading, 2_000);

  // Then the dock still refuses anything but http(s).
  await assert.rejects(runtime.command('navigate', { url: 'file:///etc/passwd' }), /http\(s\)/);
});

test('follows pages the site opens as tabs and returns to the opener when they close', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page with a target=_blank link and a window.open button.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/tabs` });
  const opener = runtime.tabs[0].id;
  const click = (x, y) => runtime.surfaceInput([
    { type: 'pointer', action: 'down', x, y, button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', x, y, button: 0, buttons: 0, modifiers },
  ]);

  // When the user follows the link, then the new page becomes the active tab, and the agent stays in its own until it names the new one.
  await click(30, 30);
  await waitFor(() => runtime.tabs.length === 2 && runtime.url === `${web.origin}/next`);
  assert.equal((await runtime.perform('browser.snapshot', {})).title, 'Tabs');
  const followed = runtime.tabs.find((tab) => tab.active).id;
  assert.equal((await runtime.perform('browser.snapshot', { tabId: followed })).title, 'Next');

  // When that tab closes, then its opener comes back.
  await runtime.command('tab-close', { tabId: runtime.tabs.find((tab) => tab.active).id });
  assert.deepEqual(runtime.tabs.map((tab) => [tab.id, tab.active]), [[opener, true]]);

  // When the page opens a window from script, then it is tracked and brought forward too.
  await click(30, 128);
  await waitFor(() => runtime.tabs.length === 2 && runtime.url === `${web.origin}/next`);

  // When the dock opens a blank tab and selects the opener again, then the viewer follows the dock, and the
  // agent, whose last tab closed, works in the newest tab it opened.
  await runtime.command('tab-new');
  assert.equal(runtime.tabs.length, 3);
  assert.equal(runtime.url, 'about:blank');
  assert.equal((await runtime.perform('browser.snapshot', {})).title, 'Tabs');
  await runtime.command('tab-select', { tabId: opener });
  assert.equal(runtime.url, `${web.origin}/tabs`);
});

test('lets the agent name tabs by id without moving the viewer off its tab', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a new browser, whose first page loads in the blank tab the viewer sees.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  const first = await runtime.perform('browser.open', { url: `${web.origin}/next` });
  const shown = first.tabId;
  assert.deepEqual(runtime.tabs.map((tab) => [tab.id, tab.active]), [[shown, true]]);
  const before = await runtime.surfaceFrame({ after: 0, wait: 10_000 });
  assert.ok(before, 'the viewer got no frame of its page');

  // When the agent opens another page, then it gets a background tab, the viewer stays put, and actions
  // without a tab id follow the agent there.
  const opened = await runtime.perform('browser.open', { url: `${web.origin}/` });
  assert.notEqual(opened.tabId, shown);
  assert.equal(opened.title, 'Fixture');
  const snapshot = await runtime.perform('browser.snapshot', {});
  assert.equal(snapshot.title, 'Fixture');
  assert.deepEqual(snapshot.tabs, [
    { id: shown, title: 'Next', url: `${web.origin}/next`, active: true },
    { id: opened.tabId, title: 'Fixture', url: `${web.origin}/`, active: false },
  ]);

  // When actions name the background tab, then they run there, and it keeps painting so a capture cannot stall.
  const background = await runtime.agentPage(opened.tabId);
  const visibility = await background.cdp.sendSession(background.sessionId, 'Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true });
  assert.equal(visibility.result.value, 'visible');
  await runtime.perform('browser.type', { tabId: opened.tabId, selector: '#name', value: 'from the agent', submit: false });
  await runtime.perform('browser.click', { tabId: opened.tabId, selector: '#mark' });
  assert.match((await runtime.perform('browser.snapshot', { tabId: opened.tabId })).text, /from the agent/);
  const capture = await runtime.perform('browser.capture', { tabId: opened.tabId });
  assert.equal(capture.title, 'Fixture');
  assert.ok(capture.base64.length > 100);
  await runtime.perform('browser.open', { tabId: opened.tabId, url: `${web.origin}/title` });
  await runtime.perform('browser.back', { tabId: opened.tabId });
  assert.equal((await runtime.perform('browser.snapshot', { tabId: opened.tabId })).title, 'Fixture');
  assert.equal(runtime.url, `${web.origin}/next`);
  assert.equal(runtime.tabs.find((tab) => tab.active).id, shown);

  // When the agent names the viewer's tab, then its later actions without an id stay there.
  await runtime.perform('browser.snapshot', { tabId: shown });
  assert.equal((await runtime.perform('browser.snapshot', {})).title, 'Next');

  // When an id is not one this browser issued, then the action is refused instead of running elsewhere.
  await assert.rejects(runtime.perform('browser.click', { tabId: 'missing', selector: '#mark' }), /no tab "missing"/);

  // Then the viewer's page stayed in front and kept streaming the whole time.
  const page = await runtime.ensurePage();
  const evaluate = async (expression) => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;
  assert.equal(await evaluate('document.visibilityState'), 'visible');
  const next = runtime.surfaceFrame({ after: before.sequence, wait: 10_000 });
  await evaluate('document.body.style.background = "rgb(10, 120, 200)"');
  assert.ok(await next, 'the viewer stopped getting frames of its page');
});

test('closes only the tabs the agent opened, newest first', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given the agent's first page, a tab the viewer opened and navigated, and the agent's background tab.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  const first = await runtime.perform('browser.open', { url: `${web.origin}/next` });
  await runtime.command('tab-new');
  await runtime.command('navigate', { url: `${web.origin}/title` });
  await waitFor(() => runtime.url === `${web.origin}/title` && runtime.canGoBack);
  const viewerTab = runtime.tabs.find((tab) => tab.active).id;
  const background = await runtime.perform('browser.open', { url: `${web.origin}/` });

  // When the agent names the viewer's tab or one that does not exist, then nothing closes.
  await assert.rejects(runtime.perform('browser.close', { tabId: viewerTab }), /not opened by the agent/);
  await assert.rejects(runtime.perform('browser.close', { tabId: 'missing' }), /no tab "missing"/);
  assert.equal(runtime.tabs.length, 3);

  // When it closes without a tab id, then its newest tab goes first, then its older one.
  assert.deepEqual(await runtime.perform('browser.close', {}), { closed: true, tabId: background.tabId });
  assert.deepEqual(await runtime.perform('browser.close', {}), { closed: true, tabId: first.tabId });
  await assert.rejects(runtime.perform('browser.close', {}), /no tab of its own/);

  // Then the viewer's tab is the one left, still in front.
  assert.deepEqual(runtime.tabs.map((tab) => [tab.id, tab.active]), [[viewerTab, true]]);
});

test('says a blocked https site is blocked, closes the tab that open created, and follows a live allowlist without a Chrome restart', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const policy = { grants: [], configPath: '/data/config.json', devServerGrants: null };
  const runtime = createBrowserRuntime({ chromePath, policy });
  context.after(() => runtime.close());
  const target = `https://127.0.0.1:${new URL(web.origin).port}`;

  await assert.rejects(runtime.perform('browser.open', { url: `${target}/` }), /The tab this open created was closed\.$/);
  assert.deepEqual(runtime.tabs, []);

  const refused = await runtime.perform('browser.open', { url: `${web.origin}/next` });
  assert.match(refused.title, /^Blocked: /);
  const pid = runtime.chromePid;

  policy.grants = [{ host: '127.0.0.1', port: Number(new URL(web.origin).port), protocol: 'http:' }];
  const allowed = await runtime.perform('browser.open', { url: `${web.origin}/next`, tabId: refused.tabId });
  assert.doesNotMatch(allowed.title, /^Blocked: /);
  assert.equal(allowed.url, `${web.origin}/next`);
  assert.equal(runtime.chromePid, pid);

  const before = runtime.tabs.map((tab) => tab.id);
  const failure = await runtime.perform('browser.open', { url: `${target}/` }).then(() => null, (error) => error);
  assert.equal(failure?.message, `blocked: ${target} is a loopback address (127.0.0.1). Add "${target}" to allowedOrigins in /data/config.json. The tab this open created was closed.`);
  assert.equal(failure.kind, 'blocked');
  assert.deepEqual(runtime.tabs.map((tab) => tab.id), before);

  await runtime.command('navigate', { url: `${target}/` }).catch(() => {});
  await waitFor(() => runtime.blocked !== null);
  assert.equal(runtime.blocked, `blocked: ${target} is a loopback address (127.0.0.1). Add "${target}" to allowedOrigins in /data/config.json.`);
  await runtime.command('navigate', { url: `${web.origin}/next` });
  await waitFor(() => runtime.blocked === null);

  const tunnel = 'net::ERR_TUNNEL_CONNECTION_FAILED';
  assert.match(runtime.blockedFor(`${target}/`, tunnel, 0) ?? '', /^blocked: /);
  assert.equal(runtime.blockedFor(`${target}/`, tunnel, Date.now() + 1), null);
  assert.equal(runtime.blockedFor(`${target}/`, 'net::ERR_NAME_NOT_RESOLVED', 0), null);
  assert.equal(runtime.blockedFor(`${target}/`, tunnel, undefined), null);
  policy.grantsChangedAt = Date.now() + 1;
  assert.equal(runtime.blockedFor(`${target}/`, tunnel, 0), null);
});

test('selects native options by exact label or value and lists them in a scoped snapshot', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page with a native select inside a dialog, a multiple select, a long select, and a custom control.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/form` });
  const page = await runtime.ensurePage();
  const evaluate = async (expression) => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;

  // When the agent reads the page, then each select lists its options, capped and flagged when cut.
  const snapshot = await runtime.perform('browser.snapshot', {});
  const country = snapshot.elements.find((element) => element.selector === '#country');
  const long = snapshot.elements.find((element) => element.selector === '#long');
  assert.equal(country.multiple, false);
  assert.deepEqual(country.options.slice(1, 5), [
    { label: 'Canada (CA)', value: 'ca', selected: false, disabled: false },
    { label: 'United States', value: 'us', selected: false, disabled: false },
    { label: 'Mexico', value: 'mx', selected: false, disabled: true },
    { label: 'Nowhere', value: 'xx', selected: false, disabled: true },
  ]);
  assert.equal(country.optionsTruncated, undefined);
  assert.equal(snapshot.elements.find((element) => element.selector === '#many').multiple, true);
  assert.equal(long.options.length, 32);
  assert.equal(long.options[0].label.length, 80);
  assert.equal(long.optionsTruncated, true);

  // When the snapshot is scoped, then its text comes from that element alone.
  const scoped = await runtime.perform('browser.snapshot', { selector: '#dialog' });
  assert.match(scoped.text, /Inside the dialog/);
  assert.doesNotMatch(scoped.text, /Outside the dialog/);

  // When it selects by label and then by value, then the page sees each change.
  assert.deepEqual(await runtime.perform('browser.select', { selector: '#country', label: 'Canada (CA)' }), {
    selector: '#country', label: 'Canada (CA)', value: 'ca', url: `${web.origin}/form`,
  });
  assert.equal((await runtime.perform('browser.select', { selector: '#country', value: 'us' })).label, 'United States');
  assert.equal(await evaluate('window.changes'), 2);

  // When a request is ambiguous, disabled, missing, or for another kind of control, then the page is left as it was.
  const refusals = [
    [{ selector: '#country', label: 'Twin' }, /More than one option/],
    [{ selector: '#country', value: 'mx' }, /disabled/],
    [{ selector: '#country', value: 'xx' }, /disabled/],
    [{ selector: '#country', label: 'Atlantis' }, /No option/],
    [{ selector: '#country', label: 'US', value: 'us' }, /exactly one of label or value/],
    [{ selector: '#many', label: 'A' }, /Multiple selects/],
    [{ selector: '#custom', label: 'Custom' }, /not a native HTML select/],
  ];
  for (const [parameters, error] of refusals) await assert.rejects(runtime.perform('browser.select', parameters), error);
  assert.equal(await evaluate('document.querySelector("#country").value'), 'us');
  assert.equal(await evaluate('window.changes'), 2);
});

test('reports a page as settled only once it stops changing after its load', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given an app that replaces its splash after a lazy fetch, and a page that never stops ticking.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());

  // When the agent opens the app, then the answer waits for it and a snapshot right after shows it.
  const app = await runtime.perform('browser.open', { url: `${web.origin}/splash` });
  assert.equal(app.settled, true);
  assert.match((await runtime.perform('browser.snapshot', {})).text, /App ready/);

  // When the page keeps changing, then the open gives up waiting and says it has not settled.
  const started = Date.now();
  const busy = await runtime.perform('browser.open', { url: `${web.origin}/busy`, tabId: app.tabId });
  assert.equal(busy.settled, false);
  assert.ok(Date.now() - started < 8_000, `opening took ${Date.now() - started} ms`);
});

test('streams frames when the viewer\'s first frame request opens the page', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a scope with no page yet, like one opened from the dock for a chat.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());

  // When the viewer asks for a frame first and the page then loads, then frames arrive.
  const frame = runtime.surfaceFrame({ after: 0, wait: 10_000 });
  await runtime.perform('browser.open', { url: web.origin });
  assert.ok(await frame, 'the stream opened with the page never delivered a frame');
});

test('sizes pages in CSS pixels for the viewer and keeps a chosen size fixed', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a visible scope in a panel measured at twice the CSS pixel density.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtimes = [];
  const manager = createBrowserManager({
    createRuntime: () => {
      const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
      runtimes.push(runtime);
      return runtime;
    },
  });
  context.after(() => manager.close());
  await manager.setDevicePixelRatio(2);
  await assert.rejects(manager.surfaceResize({ width: 1400, height: 1000 }), /no browser scope/i);
  await manager.perform('browser.open', { url: `${web.origin}/` }, undefined, { directory: '/repo', sessionId: 'ses_view' });
  const page = await runtimes[0].ensurePage();
  const innerSize = async () => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', {
    expression: 'JSON.stringify([innerWidth, innerHeight])',
    returnByValue: true,
  })).result.value;

  // Then the page lays out at the panel's CSS size and renders at its ratio, on a screen of the same CSS size as before.
  assert.equal(await innerSize(), '[700,500]');
  const screen = await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression: 'JSON.stringify([devicePixelRatio, screen.width, screen.height])', returnByValue: true });
  assert.equal(screen.result.value, '[2,800,600]');

  // When the dock fixes a size, then a later panel resize keeps it.
  await manager.setViewport({ mode: 'fixed', width: 500, height: 400, mobile: false }, manager.state().generation);
  await manager.surfaceResize({ width: 1200, height: 800 });
  assert.equal(await innerSize(), '[500,400]');
  assert.deepEqual(manager.state().scopes[0].viewport, { mode: 'fixed', source: 'viewer', width: 500, height: 400, mobile: false });

  // When the dock returns to Auto, then the page follows the latest panel size again.
  await manager.setViewport({ mode: 'auto', mobile: false }, manager.state().generation);
  assert.equal(await innerSize(), '[600,400]');
});

test('shows the viewer menu only for right clicks the page leaves alone', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page with history, a plain area, and an element with its own menu.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  // Viewer input goes through the manager, as the service sends it.
  let runtime;
  const manager = createBrowserManager({
    createRuntime: () => (runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] })),
  });
  context.after(() => manager.close());
  const chat = { directory: '/repo', sessionId: 'ses_menu' };
  const first = await manager.perform('browser.open', { url: `${web.origin}/next` }, undefined, chat);
  await manager.perform('browser.open', { url: `${web.origin}/menu`, tabId: first.tabId }, undefined, chat);
  const page = await runtime.ensurePage();
  const evaluate = async (expression) => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
  })).result.value;
  const menuShown = () => evaluate('document.querySelector("openchamber-menu") !== null');
  const pointer = (action, x, y, button, buttons) => ({ type: 'pointer', action, x, y, button, buttons, modifiers });
  const rightClick = (x, y) => manager.surfaceInput([pointer('down', x, y, 2, 2), pointer('up', x, y, 2, 0)]);
  const leftClick = (x, y) => manager.surfaceInput([pointer('down', x, y, 0, 1), pointer('up', x, y, 0, 0)]);

  // When the page handles its own context menu, then the viewer menu stays away.
  await rightClick(30, 320);
  assert.equal(await menuShown(), false);
  assert.equal(await evaluate('document.title'), 'Custom menu');

  // When the page leaves a right click alone, then the menu appears, and Escape closes it without reaching the page.
  await rightClick(30, 30);
  assert.equal(await menuShown(), true);
  await manager.surfaceInput(['down', 'up'].map((action) => ({ type: 'key', action, key: 'Escape', code: 'Escape', modifiers })));
  assert.equal(await menuShown(), false);
  assert.equal(await evaluate('window.escapes'), 0);

  // When the user clicks outside the menu, then it closes and the page never sees that click.
  await rightClick(30, 30);
  await leftClick(600, 500);
  assert.equal(await menuShown(), false);
  assert.equal(await evaluate('window.clicks'), 0);
  assert.equal(await evaluate('typeof window.openchamberMenu'), 'undefined');

  // When Copy is chosen with text selected, then the text waits for the dock's toast.
  await evaluate('getSelection().selectAllChildren(document.querySelector("#words"))');
  await rightClick(30, 30);
  await leftClick(60, 142);
  await waitFor(() => runtime.copyRequest?.text === 'Copy these words');

  // When Back is chosen, then the tab goes back.
  await rightClick(30, 30);
  await leftClick(60, 49);
  await waitFor(() => runtime.url === `${web.origin}/next`);
});

test('captures console and network for the inspector and runs JavaScript in the page', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a capture on a page that logs and posts when clicked.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/inspect` });
  const { captureId } = await runtime.inspectorStart();

  // When the user clicks, then the console error and the finished request are captured.
  await runtime.surfaceInput([
    { type: 'pointer', action: 'down', x: 30, y: 30, button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', x: 30, y: 30, button: 0, buttons: 0, modifiers },
  ]);
  const consoleRows = [];
  const networkRows = new Map();
  let cursor = 0;
  await waitFor(() => {
    const batch = runtime.inspector.events(captureId, cursor);
    cursor = batch.cursor;
    consoleRows.push(...batch.console);
    for (const row of batch.network) networkRows.set(row.id, row);
    return consoleRows.some((row) => row.text === 'boom from page' && row.level === 'error')
      && [...networkRows.values()].some((row) => row.url.includes('/api') && row.state === 'complete');
  });
  const api = [...networkRows.values()].find((row) => row.url.includes('/api'));
  assert.match(api.url, /token=%5BREDACTED%5D/);
  assert.equal(runtime.problemCounts.errors, 1);

  // Then its details redact credentials in both bodies.
  const details = await runtime.inspector.request(captureId, api.id, true);
  assert.equal(details.bodyState, 'available');
  assert.deepEqual(JSON.parse(details.requestBody), { password: '[REDACTED]', name: 'ada' });
  assert.deepEqual(JSON.parse(details.responseBody), { token: '[REDACTED]', ok: true });

  // When JavaScript runs in the page, then promises resolve and exceptions come back as errors.
  assert.deepEqual(await runtime.inspector.evaluate(captureId, 'await Promise.resolve(document.title)'), { text: 'Inspect', truncated: false, isError: false });
  assert.equal((await runtime.inspector.evaluate(captureId, 'missingName')).isError, true);

  // When the page itself loads another document, then its problems start over, like the DevTools console.
  await runtime.inspector.evaluate(captureId, 'location.href = "/next"');
  await waitFor(() => runtime.url === `${web.origin}/next`);
  assert.deepEqual(runtime.problemCounts, { errors: 0, warnings: 0 });

  // When another tab comes forward, then this capture is gone.
  await runtime.command('tab-new');
  assert.throws(() => runtime.inspector.events(captureId, cursor), (error) => error.code === 'CAPTURE_GONE');
});

// Width and height from the JPEG's start-of-frame segment.
const jpegSize = (bytes) => {
  for (let offset = 2; offset < bytes.length; offset += 2 + bytes.readUInt16BE(offset + 2)) {
    if (bytes[offset + 1] >= 0xc0 && bytes[offset + 1] <= 0xc2) return [bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5)];
  }
  return null;
};

const openSocket = (url, options) => new Promise((resolve, reject) => {
  const socket = new WebSocket(url, options);
  socket.once('open', () => resolve(socket));
  socket.once('error', reject);
});

test('shows Chrome DevTools for the visible tab, reaching it only through the relay\'s policy', { skip: chromePath ? false : 'Chrome is unavailable' }, async (context) => {
  // Given a page at a fixed mobile size in a wider panel on a 2x display.
  const web = await startWebFixture();
  context.after(() => close(web.server));
  const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin] });
  context.after(() => runtime.close());
  await runtime.perform('browser.open', { url: `${web.origin}/`, viewport: 'mobile' });
  await runtime.surfaceResize({ width: 1000, height: 700, scale: 2 });
  const page = await runtime.ensurePage();
  const pageEval = async (expression) => (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;

  // Then the loaded page renders at the viewer's ratio with its layout kept (a page without a
  // viewport tag lays out 980px wide on a phone), and the agent's capture stays in CSS pixels.
  let pageFrame = null;
  await waitFor(async () => {
    pageFrame = (await runtime.surfaceFrame({ after: pageFrame?.sequence ?? 0, wait: 2_000 })) ?? pageFrame;
    return pageFrame?.width === 780 && pageFrame.height === 1688 && JSON.stringify(jpegSize(pageFrame.bytes)) === '[780,1688]';
  }, 10_000);
  assert.equal(await pageEval('JSON.stringify([devicePixelRatio, innerWidth])'), '[2,980]');
  const capture = Buffer.from((await runtime.perform('browser.capture', {})).base64, 'base64');
  assert.deepEqual([capture.readUInt32BE(16), capture.readUInt32BE(20)], [390, 844]);

  // When the host reports a smaller panel in device pixels at 1.5x, then frames shrink to fit it, report their real size, and a click on a 14px target lands.
  await pageEval('document.body.insertAdjacentHTML("beforeend", "<div id=dot style=\\"position:fixed;left:300px;top:700px;width:14px;height:14px\\" onclick=\\"window.dotHits = (window.dotHits || 0) + 1\\"></div>"); true');
  await runtime.surfaceResize({ width: 667, height: 467, scale: 1.5, device: { width: 1000, height: 700 } });
  let bounded = null;
  await waitFor(async () => {
    bounded = (await runtime.surfaceFrame({ after: bounded?.sequence ?? pageFrame.sequence, wait: 2_000 })) ?? bounded;
    return bounded?.height === 700;
  }, 10_000);
  assert.deepEqual(jpegSize(bounded.bytes), [bounded.width, bounded.height]);
  assert.ok(bounded.width < 780);
  const at = (x, y) => ({ x: x * bounded.width / 390, y: y * bounded.height / 844 });
  const clickDot = (scale) => runtime.surfaceInput([
    { type: 'pointer', action: 'down', ...at(307, 707), button: 0, buttons: 1, modifiers },
    { type: 'pointer', action: 'up', ...at(307, 707), button: 0, buttons: 0, modifiers },
  ], null, scale);
  await clickDot();
  assert.equal(await pageEval('window.dotHits'), 1);

  // When the panel grows again while the viewer still shows the smaller frame, then a click made on that frame keeps its mapping.
  await runtime.surfaceResize({ width: 1000, height: 700, scale: 2 });
  pageFrame = bounded;
  await waitFor(async () => {
    pageFrame = (await runtime.surfaceFrame({ after: pageFrame.sequence, wait: 2_000 })) ?? pageFrame;
    return pageFrame.width === 780;
  }, 10_000);
  await clickDot(bounded.inputScale);
  assert.equal(await pageEval('window.dotHits'), 2);

  // When the dock opens DevTools, then the surface shows Chrome's frontend at the panel's size and the viewer's ratio, connected to the page.
  await runtime.command('devtools', { open: true, colorScheme: 'dark' });
  assert.equal(runtime.devtoolsOpen, true);
  const frontend = await runtime.surfacePage();
  assert.notEqual(frontend.targetId, page.targetId);
  const frontendInfo = async () => (await page.cdp.send('Target.getTargetInfo', { targetId: frontend.targetId })).targetInfo;
  await waitFor(async () => /^DevTools - /.test((await frontendInfo()).title), 15_000);
  const devtoolsFrame = await runtime.surfaceFrame({ after: pageFrame.sequence, wait: 10_000 });
  assert.deepEqual([devtoolsFrame.width, devtoolsFrame.height], [2000, 1400]);
  assert.deepEqual(jpegSize(devtoolsFrame.bytes), [2000, 1400]);

  // Then the host's frame pixels reach DevTools as CSS pixels.
  const frontendEval = async (expression) => (await frontend.cdp.sendSession(frontend.sessionId, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;
  await frontendEval('window.lastMove = null; addEventListener("mousemove", (event) => { window.lastMove = [event.clientX, event.clientY]; }, true); true');
  await runtime.surfaceInput([{ type: 'pointer', action: 'move', x: 400, y: 300, button: 0, buttons: 0, modifiers }]);
  await waitFor(async () => JSON.stringify(await frontendEval('window.lastMove')) === '[200,150]');

  // When the viewer right-clicks an element, then DevTools draw their own menu, which headless Chrome would not.
  const findInFrontend = (test) => `(() => {
    const walk = (root) => {
      for (const element of root.querySelectorAll('*')) {
        if (${test}) return element;
        const found = element.shadowRoot && walk(element.shadowRoot);
        if (found) return found;
      }
      return null;
    };
    return walk(document);
  })()`;
  let bodyRow = null;
  await waitFor(async () => {
    bodyRow = await frontendEval(`(() => { const tag = ${findInFrontend('element.classList.contains("webkit-html-tag-name") && element.textContent === "body"')}; const box = tag?.getBoundingClientRect(); return box ? [box.left + box.width / 2, box.top + box.height / 2] : null; })()`);
    return bodyRow !== null;
  });
  await runtime.surfaceInput(['down', 'up'].map((action) => ({ type: 'pointer', action, x: bodyRow[0] * 2, y: bodyRow[1] * 2, button: 2, buttons: action === 'down' ? 2 : 0, modifiers })));
  await waitFor(async () => await frontendEval(`${findInFrontend('element.classList.contains("soft-context-menu")')} !== null`));
  await runtime.surfaceInput(['down', 'up'].map((action) => ({ type: 'key', action, key: 'Escape', code: 'Escape', modifiers })));

  // When DevTools copy something, then the viewer's copy chord gets it rather than the server's clipboard.
  await frontendEval('import("./core/host/host.js").then((m) => { m.InspectorFrontendHost.InspectorFrontendHostInstance.copyText("<body>copied</body>"); return true; })');
  await waitFor(() => runtime.copyRequest?.text === '<body>copied</body>');
  assert.equal(await runtime.surfaceClipboard(), '<body>copied</body>');
  assert.equal(runtime.copyRequest, null);

  // Then the relay takes only the frontend, and the frontend gets only what the policy allows.
  const relayUrl = `ws://${new URL((await frontendInfo()).url).searchParams.get('ws')}`;
  await assert.rejects(openSocket(relayUrl), /401/);
  const client = await openSocket(relayUrl, { origin: 'devtools://devtools' });
  context.after(() => client.terminate());
  const replies = new Map();
  client.on('message', (data) => {
    const message = JSON.parse(data.toString());
    replies.get(message.id)?.(message);
  });
  const call = (id, method, params = {}) => new Promise((resolve) => {
    replies.set(id, resolve);
    client.send(JSON.stringify({ id, method, params }));
  });
  assert.equal((await call(1, 'Runtime.evaluate', { expression: 'document.title', returnByValue: true })).result.result.value, 'Fixture');
  assert.match((await call(2, 'Browser.close')).error.message, /not available/);
  const disconnected = once(client, 'close');
  client.send(JSON.stringify({ id: 3, method: 'Page.navigate', params: { url: 'file:///etc/passwd' } }));
  await disconnected;

  // When the frontend opens a page, then it is closed instead of sitting in a window nobody sees.
  const stray = { id: null, created: Promise.withResolvers(), destroyed: Promise.withResolvers() };
  const stopWatching = page.cdp.onEvent((event) => {
    const info = event.params.targetInfo;
    if (event.method === 'Target.targetCreated' && info?.type === 'page' && info.openerId === frontend.targetId) {
      stray.id = info.targetId;
      stray.created.resolve();
    }
    if (event.method === 'Target.targetDestroyed' && event.params.targetId === stray.id) stray.destroyed.resolve();
  });
  context.after(stopWatching);
  await frontend.cdp.sendSession(frontend.sessionId, 'Runtime.evaluate', { expression: 'void window.open("about:blank")', userGesture: true });
  await stray.created.promise;
  await stray.destroyed.promise;

  // When the dock closes DevTools, then the page shows again at its own size and the frontend is gone.
  await runtime.command('devtools', { open: false });
  assert.equal(runtime.devtoolsOpen, false);
  assert.equal((await runtime.surfaceFrame({ after: devtoolsFrame.sequence, wait: 10_000 })).width, 780);
  await waitFor(async () => !(await page.cdp.send('Target.getTargets')).targetInfos.some((info) => info.targetId === frontend.targetId));

  // When the viewer moves to a 1x display with DevTools open, then frames come at CSS pixels, not enlarged, and the page is back at 1x.
  await runtime.command('devtools', { open: true });
  await runtime.surfaceResize({ width: 1000, height: 700, scale: 1 });
  let latest = null;
  await waitFor(async () => {
    latest = (await runtime.surfaceFrame({ after: latest?.sequence ?? 0, wait: 2_000 })) ?? latest;
    return latest?.width === 1000 && JSON.stringify(jpegSize(latest.bytes)) === '[1000,700]';
  }, 10_000);
  assert.equal(await pageEval('devicePixelRatio'), 1);

  // When another tab comes forward while DevTools are open, then they close.
  await runtime.command('tab-new');
  assert.equal(runtime.devtoolsOpen, false);
});
const startLoginFixture = async () => {
  const fixture = { delayMs: 0 };
  const server = http.createServer(async (request, response) => {
    if (fixture.delayMs && !request.url.endsWith('?now')) await new Promise((resolve) => setTimeout(resolve, fixture.delayMs));
    response.setHeader('content-type', 'text/html; charset=utf-8');
    const sid = /sid=(\w+)/.exec(request.headers.cookie ?? '')?.[1] ?? 'none';
    if (request.url === '/login') {
      response.setHeader('set-cookie', 'sid=alice; Max-Age=3600; Path=/');
      response.end('<title>Login</title><script>localStorage.setItem("user", "alice")</script>');
      return;
    }
    if (request.url === '/counter') {
      response.end('<title>Counter</title><script>window.n = 0; setInterval(() => { n += 1; document.body.textContent = n; }, 20)</script>');
      return;
    }
    if (request.url === '/dialog') {
      response.end('<title>Dialog</title><script>setTimeout(() => confirm("Stay?"), 1_500)</script>');
      return;
    }
    if (request.url === '/popup') {
      response.end('<title>Popup</title><button id="open" style="width:300px;height:200px" onclick="window.open(\'/child\')">Open</button>');
      return;
    }
    response.end(`<title>pending</title><script>document.title = "sid=${sid} user=" + localStorage.getItem("user")</script>`);
  });
  const port = await listen(server);
  return Object.assign(fixture, { server, origin: `http://127.0.0.1:${port}` });
};

test('keeps one saved Chrome for every chat, each with its own tabs, across service and Chrome restarts', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 240_000 }, async (context) => {
  // Given a site that signs in with a cookie and localStorage, a site nobody granted, and a saved profile in a data dir.
  const web = await startLoginFixture();
  context.after(() => close(web.server));
  let foreignHits = 0;
  const foreign = http.createServer((request, response) => {
    foreignHits += 1;
    response.end('<title>Secret</title>');
  });
  const foreignPort = await listen(foreign);
  context.after(() => close(foreign));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-'));
  const profileDir = path.join(dataDir, 'chrome-profile');
  let manager = null;
  context.after(async () => {
    await manager?.close();
    await adoptChrome({ profileDir, proxyServer: null });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const runtimes = new Map();
  let shared = null;
  const startManager = () => {
    shared = createSharedBrowser({ chromePath, dataDir, allowedOrigins: [web.origin] });
    manager = createBrowserManager({
      shared,
      createRuntime: (owner) => {
        const runtime = createBrowserRuntime({ chromePath, allowedOrigins: [web.origin], shared, owner });
        runtimes.set(owner?.sessionId ?? '', runtime);
        return runtime;
      },
    });
  };
  const chatA = { directory: '/repo-a', sessionId: 'ses_a' };
  const chatB = { directory: '/repo-b', sessionId: 'ses_b' };
  const open = (chat, url) => manager.perform('browser.open', { url: `${web.origin}${url}` }, undefined, chat);
  const urlsOf = (chat) => (manager.state().scopes.find((scope) => scope.sessionId === chat.sessionId)?.tabs ?? []).map((tab) => tab.url.replace(web.origin, '')).sort();
  const idsOf = (chat) => (manager.state().scopes.find((scope) => scope.sessionId === chat.sessionId)?.tabs ?? []).map((tab) => tab.id).sort();
  startManager();

  // When chat A signs in and both chats open the site in parallel.
  await open(chatA, '/login');
  const [pageA, pageB] = await Promise.all([open(chatA, '/a'), open(chatB, '/b')]);

  // Then both share the sign-in in one Chrome, and each sees only its own tabs.
  assert.equal(pageA.title, 'sid=alice user=alice');
  assert.equal(pageB.title, 'sid=alice user=alice');
  assert.deepEqual(urlsOf(chatA), ['/a', '/login']);
  assert.deepEqual(urlsOf(chatB), ['/b']);
  await assert.rejects(manager.perform('browser.snapshot', { tabId: pageA.tabId }, undefined, chatB), /has no tab/);
  const pid = shared.pid;
  assert.ok(Number.isInteger(pid));
  assert.deepEqual([...new Set(manager.state().scopes.map((scope) => scope.chromePid))], [pid]);

  // When a page in chat B opens a popup, then the popup belongs to chat B.
  await open(chatB, '/popup');
  await manager.perform('browser.click', { selector: '#open' }, undefined, chatB);
  await waitFor(() => urlsOf(chatB).includes('/child'), 10_000);
  assert.deepEqual(urlsOf(chatB), ['/b', '/child', '/popup']);
  assert.deepEqual(urlsOf(chatA), ['/a', '/login']);

  // When an ungranted loopback site opens, then it goes through the policy proxy and is blocked.
  const blocked = await manager.perform('browser.open', { url: `http://127.0.0.1:${foreignPort}/` }, undefined, chatA).catch((error) => error);
  assert.notEqual(blocked.title, 'Secret');
  assert.equal(foreignHits, 0);
  await manager.perform('browser.close', {}, undefined, chatA);

  // When the service dies abruptly and starts again, then it adopts the same Chrome with the same tabs and owners.
  const before = { a: idsOf(chatA), b: idsOf(chatB) };
  await shared.close({ stopBrowser: false });
  await manager.close();
  assert.ok(isProcessAlive(pid));
  startManager();
  await manager.start();
  assert.equal(shared.pid, pid);
  await waitFor(() => idsOf(chatA).length === 2 && idsOf(chatB).length === 3, 10_000);
  assert.deepEqual({ a: idsOf(chatA), b: idsOf(chatB) }, before);

  // When the service stops gracefully, then Chrome closes with it; the next start brings every tab back under its chat, still signed in.
  await manager.close();
  assert.equal(isProcessAlive(pid), false);
  startManager();
  await manager.start();
  await waitFor(() => JSON.stringify([urlsOf(chatA), urlsOf(chatB)]) === JSON.stringify([['/a', '/login'], ['/b', '/child', '/popup']]), 30_000);
  assert.notEqual(shared.pid, pid);
  assert.deepEqual(urlsOf(chatA), ['/a', '/login']);
  assert.deepEqual(urlsOf(chatB), ['/b', '/child', '/popup']);
  assert.equal((await open(chatA, '/check')).title, 'sid=alice user=alice');
  const status = manager.state().browser;
  assert.equal(status.pid, shared.pid);
  assert.equal(status.tabs, 6);

  // When chat B closes, then only its tabs close.
  await manager.closeScope(manager.state().scopes.find((scope) => scope.sessionId === chatB.sessionId).id);
  assert.deepEqual(shared.owners().owners.map((owner) => [owner.sessionId, owner.tabs]), [['ses_a', 3]]);
  assert.deepEqual(urlsOf(chatA), ['/a', '/check', '/login']);
});

const createSavedBrowser = async (context, web) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-'));
  const profileDir = path.join(dataDir, 'chrome-profile');
  const saved = { dataDir, profileDir, statePath: path.join(dataDir, 'browser-state.json'), shared: null, manager: null };
  context.after(async () => {
    await saved.manager?.close();
    await adoptChrome({ profileDir, proxyServer: null });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  saved.start = async (options = {}) => {
    saved.shared = createSharedBrowser({ chromePath, dataDir, allowedOrigins: [web.origin], ...options });
    saved.manager = createBrowserManager({ shared: saved.shared, createRuntime: (owner) => createBrowserRuntime({ chromePath, shared: saved.shared, owner }) });
    await saved.manager.start();
  };
  saved.scope = (sessionId) => saved.manager.state().scopes.find((candidate) => candidate.sessionId === sessionId);
  saved.urls = (sessionId) => (saved.scope(sessionId)?.tabs ?? []).map((tab) => tab.url.replace(web.origin, '')).sort();
  saved.open = (sessionId, url) => saved.manager.perform('browser.open', { url: `${web.origin}${url}` }, undefined, { directory: '/repo', sessionId });
  return saved;
};

test('restarts the saved Chrome for a new chromePath and after an upgrade on disk, with every tab back under its chat', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 180_000 }, async (context) => {
  const web = await startLoginFixture();
  context.after(() => close(web.server));
  const saved = await createSavedBrowser(context, web);
  const probe = { deletedPid: null };
  const lines = [];
  const relaunch = { forgetSession: false, beforeLaunch: null, paths: [] };
  await saved.start({
    log: (line) => lines.push(line),
    restoreWindowMs: 1_500,
    launch: async (options) => {
      if (relaunch.forgetSession) fs.rmSync(path.join(options.profileDir, 'Default', 'Sessions'), { recursive: true, force: true });
      const hook = relaunch.beforeLaunch;
      relaunch.beforeLaunch = null;
      await hook?.();
      relaunch.paths.push(options.chromePath);
      return launchPersistentChrome(options);
    },
    upgrade: {
      checkMs: 50,
      pollMs: 50,
      settleMs: 0,
      probes: { exeDeleted: async (pid) => pid === probe.deletedPid, stamp: async () => 'same', diskVersion: async () => null, packageManagerBusy: async () => false },
    },
  });
  await saved.open('ses_a', '/login');
  await saved.open('ses_a', '/a');
  await saved.open('ses_b', '/b');
  const expected = JSON.stringify([['/a', '/login'], ['/b']]);
  const tabsBack = () => JSON.stringify([saved.urls('ses_a'), saved.urls('ses_b')]) === expected;
  const firstPid = saved.shared.pid;

  const alias = `${path.dirname(chromePath)}${path.sep}.${path.sep}${path.basename(chromePath)}`;
  await saved.shared.setChromePath(alias);
  await waitFor(tabsBack, 30_000);
  const secondPid = saved.shared.pid;
  assert.notEqual(secondPid, firstPid);
  assert.equal(isProcessAlive(firstPid), false);
  assert.equal(saved.shared.chromeStatus().binary, fs.realpathSync(chromePath));
  assert.equal(saved.shared.chromeStatus().state, 'running');
  assert.match(saved.shared.chromeStatus().cdpUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

  await saved.manager.selectScope(saved.scope('ses_a').id, saved.manager.state().generation);
  const tabLists = () => JSON.stringify(saved.manager.state().scopes.map((scope) => [scope.sessionId, saved.urls(scope.sessionId)]));
  const tabsBefore = tabLists();
  let viewing = true;
  const viewer = (async () => {
    while (viewing) {
      await saved.manager.surfaceFrame({ after: 0, wait: 200 }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  const latePath = `${path.dirname(chromePath)}${path.sep}.${path.sep}.${path.sep}${path.basename(chromePath)}`;
  relaunch.forgetSession = true;
  relaunch.beforeLaunch = () => { void saved.shared.setChromePath(latePath); };
  await assert.rejects(saved.manager.perform('browser.open', { url: `${web.origin.replace('http:', 'https:')}/denied` }, undefined, { directory: '/repo', sessionId: 'ses_a' }), /The tab this open created was closed\.$/);
  probe.deletedPid = secondPid;
  await waitFor(() => relaunch.paths.at(-1) === latePath && saved.shared.pid !== secondPid && saved.shared.ready && tabsBack(), 60_000);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  viewing = false;
  await viewer;
  assert.equal(tabLists(), tabsBefore);
  assert.deepEqual(relaunch.paths.slice(-2), [alias, latePath]);
  assert.ok(saved.shared.chromeStatus().upgrade?.restartedAt);
  assert.equal(isProcessAlive(secondPid), false);
  assert.equal((await saved.open('ses_a', '/check')).title, 'sid=alice user=alice');
  assert.equal(lines.filter((line) => /^Restarting Chrome: chromePath changed/.test(line)).length, 2);
  assert.ok(lines.some((line) => /^Restarting Chrome: Chrome was upgraded on disk/.test(line)));
  const launches = lines.flatMap((line, index) => (/^Chrome .* launched from /.test(line) ? [lines[index - 1]] : []));
  assert.deepEqual(launches, ['chrome: previous exit null', ...Array(launches.length - 1).fill('chrome: previous exit Normal')]);
  const stops = lines.filter((line) => / stopped/.test(line));
  assert.equal(stops.length, 3);
  for (const line of stops) assert.match(line, /^Chrome \(PID \d+\) stopped \(closed through DevTools(, exit code 0)?\)$/);
});

test('at the tab limit, a chat closes only its own least recently used hidden tab, and is refused when it has none', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 120_000 }, async (context) => {
  // Given a saved browser limited to three tabs, where chat A has one tab and chat B two.
  const web = await startLoginFixture();
  context.after(() => close(web.server));
  const saved = await createSavedBrowser(context, web);
  await saved.start({ maxTabs: 3 });
  await saved.open('ses_a', '/a');
  await saved.open('ses_b', '/b1');
  await saved.open('ses_b', '/b2');

  // When chat B's open fails at the limit, then the tab it created closes and no existing tab goes.
  const blockedHttps = web.origin.replace('http:', 'https:');
  await assert.rejects(saved.open('ses_b', '/b3').then(() => saved.manager.perform('browser.open', { url: `${blockedHttps}/` }, undefined, { directory: '/repo', sessionId: 'ses_b' })), /The tab this open created was closed\.$/);
  assert.deepEqual(saved.urls('ses_a'), ['/a']);
  assert.deepEqual(saved.urls('ses_b'), ['/b2', '/b3']);
  assert.equal(saved.manager.state().browser.tabs, 3);

  // When chat B opens another tab, then its own oldest hidden tab closes for it only after the page loaded, and chat A keeps its tab.
  await saved.open('ses_b', '/b4');
  assert.deepEqual(saved.urls('ses_a'), ['/a']);
  assert.equal(saved.urls('ses_b').length, 2);
  assert.ok(saved.urls('ses_b').includes('/b4'));
  assert.equal(saved.manager.state().browser.tabs, 3);
  const bTabs = saved.urls('ses_b');

  // When chat A, whose only tab the viewer shows, opens another, then it is refused and nobody's tab closes.
  await saved.manager.selectScope(saved.scope('ses_a').id, saved.manager.state().generation);
  await saved.manager.selectTab(saved.scope('ses_a').tabs[0].id, saved.manager.state().generation);
  await saved.manager.surfaceFrame({ after: 0, wait: 3_000 });
  await assert.rejects(saved.open('ses_a', '/a2'), /tab limit \(3\) is reached; close tabs in this chat or ask the person/);
  assert.deepEqual(saved.urls('ses_a'), ['/a']);
  assert.deepEqual(saved.urls('ses_b'), bTabs);
  assert.equal(saved.manager.state().browser.tabs, 3);
});

test('freezes a tab unused past idleFreezeMinutes and wakes it intact, closes it past idleCloseHours and reopens it by URL on the chat\'s next action, and archive forgets it', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 120_000 }, async (context) => {
  // Given a saved browser with no tab limit and a clock the test moves: chat A has a counting page and a page that
  // opens a dialog, chat B has a page the viewer shows.
  const web = await startLoginFixture();
  context.after(() => close(web.server));
  const saved = await createSavedBrowser(context, web);
  let clock = Date.now();
  const lines = [];
  await saved.start({ now: () => clock, idleSweepMs: 3_600_000, log: (line) => lines.push(line) });
  assert.equal(saved.shared.maxTabs, null);
  const chatA = { directory: '/repo', sessionId: 'ses_a' };
  const counter = await saved.open('ses_a', '/counter');
  await saved.open('ses_a', '/dialog');
  await saved.open('ses_b', '/b');
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  const show = async (sessionId) => {
    if (!saved.scope(sessionId).selected) await saved.manager.selectScope(saved.scope(sessionId).id, saved.manager.state().generation);
    return saved.manager.surfaceFrame({ after: 0, wait: 3_000 });
  };
  const counts = (sessionId) => {
    const owner = saved.shared.owners().owners.find((entry) => entry.sessionId === sessionId);
    return owner ? [owner.tabs, owner.frozen, owner.sleeping] : null;
  };
  const read = async () => {
    const cdp = await connectCdp((await saved.shared.ensure()).endpoint);
    try {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: counter.tabId, flatten: true });
      return (await cdp.sendSession(sessionId, 'Runtime.evaluate', { expression: 'n', returnByValue: true })).result.value;
    } finally {
      cdp.close();
    }
  };
  const counting = async () => {
    const first = await read();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return [first, await read()];
  };
  const idleFor = async (minutes, sessionId = 'ses_b') => {
    await show(sessionId);
    clock += minutes * 60_000;
    await saved.shared.sweepIdle();
  };

  // When an hour passes, then the counting page freezes with its count kept; the dialog page and the shown page stay awake.
  await idleFor(61);
  assert.deepEqual(counts('ses_a'), [2, 1, 0]);
  assert.deepEqual(counts('ses_b'), [1, 0, 0]);
  const [frozenAt, frozenLater] = await counting();
  assert.ok(frozenAt > 0);
  assert.equal(frozenLater, frozenAt);
  assert.ok(lines.some((line) => /^Froze a tab unused for 61 min \(http:\/\/127\.0\.0\.1:\d+\)$/.test(line)));

  // When the agent acts on it, then it wakes and counts on from where it stopped.
  await saved.manager.perform('browser.snapshot', { tabId: counter.tabId }, undefined, chatA);
  assert.deepEqual(counts('ses_a'), [2, 0, 0]);
  const [wokenAt, wokenLater] = await counting();
  assert.ok(wokenAt >= frozenAt && wokenLater > wokenAt, `${frozenAt} → ${wokenAt} → ${wokenLater}`);

  // When both freeze (the agent's action answered the dialog) and the panel shows that chat, then its shown tab wakes and the live view moves.
  await idleFor(61);
  assert.deepEqual(counts('ses_a'), [2, 2, 0]);
  const frame = await show('ses_a');
  assert.deepEqual(counts('ses_a'), [2, 1, 0]);
  assert.ok((await saved.manager.surfaceFrame({ after: frame.sequence, wait: 3_000 }))?.sequence > frame.sequence);

  // When a day passes, then both pages close and are remembered in order.
  await idleFor(25 * 60);
  assert.deepEqual(counts('ses_a'), [0, 0, 2]);
  assert.deepEqual(saved.urls('ses_a'), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.statePath, 'utf8')).sleeping.map((tab) => [tab.owner.sessionId, tab.url.replace(web.origin, ''), tab.position]), [['ses_a', '/counter', 0], ['ses_a', '/dialog', 1]]);
  assert.ok(lines.some((line) => /^Closed a tab unused for 25(\.\d)? h \(http:\/\/127\.0\.0\.1:\d+\); it reopens when its chat uses the browser$/.test(line)));

  // When the chat uses the browser again while the site answers slowly, then the pages reopen from their addresses under new ids
  // and the snapshot that reopened them already lists their addresses.
  web.delayMs = 1_500;
  const snapshot = await saved.manager.perform('browser.snapshot', {}, undefined, chatA);
  web.delayMs = 0;
  assert.deepEqual(snapshot.tabs.map((tab) => tab.url.replace(web.origin, '')).sort(), ['/counter', '/dialog']);
  assert.deepEqual(saved.urls('ses_a'), ['/counter', '/dialog']);
  assert.deepEqual(counts('ses_a'), [2, 0, 0]);
  assert.ok(snapshot.tabs.some((tab) => tab.url.endsWith('/counter') && tab.id !== counter.tabId));

  // When they sleep again and the chat is archived, then its tabs close and nothing is remembered for it.
  await idleFor(25 * 60);
  assert.ok(counts('ses_a')[2] >= 1);
  await saved.manager.closeSession('ses_a');
  assert.equal(counts('ses_a'), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.statePath, 'utf8')).sleeping, []);
  assert.deepEqual(counts('ses_b'), [1, 0, 0]);

  // When chat B's background tab sleeps while the panel keeps showing its first tab, then frame polling does not reopen it.
  const chatB = { directory: '/repo', sessionId: 'ses_b' };
  const background = await saved.open('ses_b', '/counter');
  await idleFor(25 * 60);
  assert.deepEqual(counts('ses_b'), [1, 0, 1]);
  let polled = await show('ses_b');
  for (let index = 0; index < 3; index += 1) polled = (await saved.manager.surfaceFrame({ after: polled?.sequence ?? 0, wait: 500 })) ?? polled;
  assert.deepEqual(counts('ses_b'), [1, 0, 1]);

  // When the agent brings it back and it freezes in the background, then switching the panel to it streams it continuously.
  await saved.manager.perform('browser.snapshot', {}, undefined, chatB);
  assert.deepEqual(counts('ses_b'), [2, 0, 0]);
  const reopened = saved.scope('ses_b').tabs.find((entry) => entry.url.endsWith('/counter'));
  assert.notEqual(reopened.id, background.tabId);
  await idleFor(61);
  assert.deepEqual(counts('ses_b'), [2, 1, 0]);
  await saved.manager.selectTab(reopened.id, saved.manager.state().generation);
  assert.deepEqual(counts('ses_b'), [2, 0, 0]);
  let streamed = await saved.manager.surfaceFrame({ after: 0, wait: 3_000 });
  for (let index = 0; index < 3; index += 1) {
    const next = await saved.manager.surfaceFrame({ after: streamed.sequence, wait: 3_000 });
    assert.ok(next?.sequence > streamed.sequence, `frame ${index + 1} after the switch`);
    streamed = next;
  }

  // When the panel switches to a chat whose tab sleeps while the site answers slowly, then the first frame comes without
  // waiting for the page, and the panel lists the tab's remembered address.
  await saved.open('ses_d', '/counter');
  await idleFor(25 * 60);
  assert.deepEqual(counts('ses_d'), [0, 0, 1]);
  web.delayMs = 6_000;
  const switchedAt = Date.now();
  await show('ses_d');
  const switchMs = Date.now() - switchedAt;
  web.delayMs = 0;
  assert.ok(switchMs < 4_000, `first frame after ${switchMs} ms`);
  assert.deepEqual(counts('ses_d'), [1, 0, 0]);
  assert.ok(saved.scope('ses_d').tabs.some((entry) => entry.url.endsWith('/counter')));

  // When an agent action reopens a sleeping tab whose site answers 8 s late, then it stops waiting after about 5 s and
  // lists the remembered address.
  await saved.open('ses_e', '/counter');
  await idleFor(25 * 60);
  assert.deepEqual(counts('ses_e'), [0, 0, 1]);
  web.delayMs = 8_000;
  const actedAt = Date.now();
  const late = await saved.manager.perform('browser.snapshot', {}, undefined, { directory: '/repo', sessionId: 'ses_e' });
  const actMs = Date.now() - actedAt;
  web.delayMs = 0;
  assert.ok(actMs < 6_500, `snapshot after ${actMs} ms`);
  assert.deepEqual(late.tabs.map((tab) => tab.url.replace(web.origin, '')), ['/counter']);

  // When browser.open reopens a sleeping tab whose site answers 8 s late, then it does not wait for that page and opens at once.
  await saved.open('ses_f', '/counter');
  await idleFor(25 * 60);
  assert.deepEqual(counts('ses_f'), [0, 0, 1]);
  web.delayMs = 8_000;
  const openedAt = Date.now();
  const quick = await saved.open('ses_f', '/quick?now');
  const openMs = Date.now() - openedAt;
  web.delayMs = 0;
  assert.ok(openMs < 4_000, `open after ${openMs} ms`);
  assert.ok(quick.url.endsWith('/quick?now'));
  assert.deepEqual(counts('ses_f'), [2, 0, 0]);

  // When every tab of a chat sleeps, then browser.close still closes the agent's tab and it does not come back.
  await saved.open('ses_c', '/counter');
  await idleFor(25 * 60);
  assert.deepEqual(counts('ses_c'), [0, 0, 1]);
  await saved.manager.perform('browser.close', {}, undefined, { directory: '/repo', sessionId: 'ses_c' });
  await waitFor(() => counts('ses_c') === null, 5_000);
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.statePath, 'utf8')).sleeping.filter((tab) => tab.owner.sessionId === 'ses_c'), []);
  await saved.manager.perform('browser.snapshot', {}, undefined, { directory: '/repo', sessionId: 'ses_c' });
  assert.ok(!saved.urls('ses_c').includes('/counter'));
});

test('a second service on the saved browser stops with the port error, and tabs come back after a hard kill', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 180_000 }, async (context) => {
  // Given a saved browser with a signed-in chat.
  const web = await startLoginFixture();
  context.after(() => close(web.server));
  const saved = await createSavedBrowser(context, web);
  await saved.start({ restoreWindowMs: 1_500 });
  await saved.open('ses_a', '/login');
  await saved.open('ses_a', '/a');
  const firstPid = saved.shared.pid;

  // When a second service starts on the same profile, then it names the busy proxy port and touches neither Chrome, the state file, nor the first one's staged uploads.
  const stateBefore = fs.readFileSync(saved.statePath, 'utf8');
  const staged = path.join(saved.dataDir, 'uploads', 'staged-by-first', '0', 'file.bin');
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, 'still uploading');
  const second = createSharedBrowser({ chromePath, dataDir: saved.dataDir, portRetryMs: 500 });
  context.after(() => second.close());
  await assert.rejects(second.ensure(), /proxy port \d+ is still in use/);
  await second.close();
  assert.equal(fs.readFileSync(saved.statePath, 'utf8'), stateBefore);
  assert.equal(fs.readFileSync(staged, 'utf8'), 'still uploading');
  assert.equal(saved.shared.pid, firstPid);
  assert.ok(isProcessAlive(firstPid));

  // When the service and Chrome are killed hard together, then the next start brings the chat's tabs back, still signed in.
  await saved.shared.close({ stopBrowser: false });
  await saved.manager.close();
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/F', '/T', '/PID', String(firstPid)], { stdio: 'ignore' }); } catch {}
  }
  else process.kill(firstPid, 'SIGKILL');
  await waitFor(() => !isProcessAlive(firstPid), 10_000);
  await saved.start({ restoreWindowMs: 1_500 });
  await waitFor(() => JSON.stringify(saved.urls('ses_a')) === JSON.stringify(['/a', '/login']), 20_000);
  assert.equal((await saved.open('ses_a', '/check')).title, 'sid=alice user=alice');

});

test('archiving a chat cancels its pending reopen; a graceful stop confirms within the deadline', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 120_000 }, async (context) => {
  // Given a data folder from a first start.
  const web = await startLoginFixture();
  context.after(() => close(web.server));
  const saved = await createSavedBrowser(context, web);
  const first = createSharedBrowser({ chromePath, dataDir: saved.dataDir });
  context.after(() => first.close());
  await first.ensure();
  await first.close();

  // Given saved tabs of two chats that this fresh profile cannot restore.
  const state = JSON.parse(fs.readFileSync(saved.statePath, 'utf8'));
  const owned = (sessionId, url) => ({ targetId: `old-${sessionId}-${url}`, owner: { directory: '/repo', sessionId }, agentOpened: true, url: `${web.origin}${url}`, lastUsed: 1 });
  fs.writeFileSync(saved.statePath, JSON.stringify({ ...state, tabs: [owned('ses_x', '/x1'), owned('ses_x', '/x2'), owned('ses_y', '/y1'), owned('ses_y', '/y2')] }));

  // When the service starts and the archive of chat X arrives at once, then only chat Y's tabs come back.
  const shared = createSharedBrowser({ chromePath, dataDir: saved.dataDir, allowedOrigins: [web.origin] });
  await Promise.all([shared.ensure(), shared.closeSession('ses_x')]);
  await waitFor(() => shared.owners().owners.some((owner) => owner.sessionId === 'ses_y' && owner.tabs === 2), 10_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.deepEqual(shared.owners().owners.map((owner) => [owner.sessionId, owner.tabs]), [['ses_y', 2]]);
  const after = JSON.parse(fs.readFileSync(saved.statePath, 'utf8'));
  assert.deepEqual(after.tabs.map((entry) => entry.owner.sessionId), ['ses_y', 'ses_y']);
  assert.deepEqual(after.closing, []);

  // When the service stops gracefully, then Chrome is confirmed gone within the shutdown deadline.
  const pid = shared.pid;
  const stopping = Date.now();
  await shared.close();
  assert.ok(Date.now() - stopping < 4_500, `stop took ${Date.now() - stopping} ms`);
  assert.equal(isProcessAlive(pid), false);
});

test('keeps a tab opened while the saved browser is still starting under the chat that opened it', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 60_000 }, async (context) => {
  // Given a saved browser that is still settling the tabs of its launch.
  const web = await startLoginFixture();
  context.after(() => close(web.server));
  const saved = await createSavedBrowser(context, web);
  const shared = createSharedBrowser({ chromePath, dataDir: saved.dataDir, allowedOrigins: [web.origin] });
  context.after(() => shared.close());
  const starting = shared.ensure();
  await waitFor(() => shared.pid !== null, 15_000);

  // When a chat opens a tab in that moment, then the tab still belongs to the chat once the start finishes, on disk too.
  await shared.createTarget({ directory: '/repo', sessionId: 'ses_early' });
  await starting;
  assert.deepEqual(shared.owners().owners.map((owner) => [owner.sessionId, owner.tabs]), [['ses_early', 1]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.statePath, 'utf8')).tabs.map((entry) => entry.owner.sessionId), ['ses_early']);
  await shared.close();
});

test('keeps the viewer\'s site permissions across reloads, service and Chrome restarts, and injects nothing into pages', { skip: chromePath ? false : 'Chrome is unavailable', timeout: 180_000 }, async (context) => {
  // Given a page that reads its notification permission and its location, and a saved browser whose config allows the clipboard there.
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<title>Permissions</title><script>
window.results = { notifications: Notification.permission, location: null };
navigator.geolocation.getCurrentPosition((position) => { results.location = 'at ' + position.coords.latitude; }, (error) => { results.location = 'error ' + error.code; });
</script>`);
  });
  const origin = `http://127.0.0.1:${await listen(server)}`;
  context.after(() => close(server));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-server-browser-'));
  const profileDir = path.join(dataDir, 'chrome-profile');
  let manager = null;
  let shared = null;
  const runtimes = new Map();
  context.after(async () => {
    await manager?.close();
    await adoptChrome({ profileDir, proxyServer: null });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const start = async () => {
    const permissionStore = createPermissionStore({ filePath: path.join(dataDir, 'permissions.json'), defaults: { [origin]: ['clipboard'] }, deferred: true });
    shared = createSharedBrowser({ chromePath, dataDir, allowedOrigins: [origin], permissionStore, onProxyBound: () => permissionStore.open() });
    manager = createBrowserManager({
      shared,
      permissionStore,
      createRuntime: (owner) => {
        const runtime = createBrowserRuntime({ chromePath, shared, owner, permissionStore });
        runtimes.set(owner?.sessionId ?? '', runtime);
        return runtime;
      },
    });
    assert.throws(() => manager.permissions(origin), (error) => error.code === 'NOT_READY');
    await manager.start();
  };
  const chat = { directory: '/repo', sessionId: 'ses_permissions' };
  const scope = () => manager.state().scopes.find((candidate) => candidate.sessionId === chat.sessionId);
  const evaluate = async (expression) => {
    const page = await runtimes.get(chat.sessionId).ensurePage();
    return (await page.cdp.sendSession(page.sessionId, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
  };
  const reloadAndRead = async () => {
    const page = await runtimes.get(chat.sessionId).ensurePage();
    await page.cdp.sendSession(page.sessionId, 'Emulation.setGeolocationOverride', { latitude: 48.1, longitude: 11.5, accuracy: 10 });
    await evaluate('window.results = null; 0');
    await page.cdp.sendSession(page.sessionId, 'Page.reload');
    let read = null;
    await waitFor(async () => {
      read = await evaluate('window.results && results.location !== null ? results.notifications + " " + results.location : null').catch(() => null);
      return read !== null;
    }, 10_000);
    return read;
  };
  const settings = () => manager.permissions(origin).items.map(({ name, setting, applied }) => `${name}:${setting}:${applied}`).join(' ');
  const clipboardState = () => evaluate("navigator.permissions.query({ name: 'clipboard-read' }).then((status) => status.state)");
  await start();
  await manager.perform('browser.open', { url: `${origin}/` }, undefined, chat);
  assert.equal(scope().siteOrigin, origin);

  // Then the page is exactly what a clean Chrome of the same build shows: nothing injected.
  const fingerprint = `(() => {
    const apis = [[Notification, 'requestPermission'], [Geolocation.prototype, 'getCurrentPosition'], [MediaDevices.prototype, 'getUserMedia'], [Clipboard.prototype, 'readText'], [Function.prototype, 'toString'], [Permissions.prototype, 'query']];
    return JSON.stringify({
      apis: apis.map(([owner, key]) => {
        const descriptor = Object.getOwnPropertyDescriptor(owner, key);
        return [key, descriptor.writable, descriptor.enumerable, descriptor.configurable, Function.prototype.toString.call(descriptor.value)];
      }),
      windowNames: Object.getOwnPropertyNames(window).length,
      functionPrototypeNames: Object.getOwnPropertyNames(Function.prototype).length,
      navigatorNames: Object.getOwnPropertyNames(Object.getPrototypeOf(navigator)).length,
    });
  })()`;
  const clean = createChromeProcess({ chromePath });
  context.after(() => clean.close());
  const cleanCdp = await connectCdp((await clean.ensure()).endpoint);
  const { targetId: cleanTarget } = await cleanCdp.send('Target.createTarget', { url: 'about:blank' });
  const cleanSession = await cleanCdp.attach(cleanTarget);
  await cleanCdp.sendSession(cleanSession, 'Page.enable');
  await cleanCdp.sendSession(cleanSession, 'Page.navigate', { url: `${origin}/` });
  await waitFor(async () => (await cleanCdp.sendSession(cleanSession, 'Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })).result.value === 'complete');
  const cleanPrint = (await cleanCdp.sendSession(cleanSession, 'Runtime.evaluate', { expression: fingerprint, returnByValue: true })).result.value;
  cleanCdp.close();
  await clean.close();
  assert.equal(await evaluate(fingerprint), cleanPrint);

  // When the viewer allows notifications and blocks location, then a reload sees both, and the config default allows the clipboard.
  await manager.setPermission(origin, 'notifications', 'allow');
  await manager.setPermission(origin, 'geolocation', 'block');
  assert.equal(settings(), 'notifications:allow:true geolocation:block:true camera:ask:true microphone:ask:true clipboard:allow:true');
  assert.equal(await reloadAndRead(), 'granted error 1');
  assert.equal(await clipboardState(), 'granted');

  // When a second service finds the proxy port in use, then its permissions stay unread and unwritable.
  const secondStore = createPermissionStore({ filePath: path.join(dataDir, 'permissions.json'), deferred: true });
  const second = createSharedBrowser({ chromePath, dataDir, allowedOrigins: [origin], permissionStore: secondStore, onProxyBound: () => secondStore.open(), portRetryMs: 300 });
  await assert.rejects(second.ensure(), /still in use/);
  await second.close({ stopBrowser: false });
  assert.throws(() => secondStore.view(origin), (error) => error.code === 'NOT_READY');
  assert.throws(() => secondStore.set(origin, 'camera', 'block'), (error) => error.code === 'NOT_READY');

  // When the viewer allows location, then the next reload gets the position.
  await manager.setPermission(origin, 'geolocation', 'allow');
  assert.equal(await reloadAndRead(), 'granted at 48.1');
  await manager.setPermission(origin, 'geolocation', 'block');

  // When the service restarts with Chrome left running, then the answers are replayed.
  const pid = shared.pid;
  await shared.close({ stopBrowser: false });
  await manager.close();
  await start();
  assert.equal(shared.pid, pid);
  await waitFor(() => scope()?.tabs.length === 1, 10_000);
  assert.equal(await reloadAndRead(), 'granted error 1');
  assert.equal(await clipboardState(), 'granted');

  // When Chrome restarts too, then they still hold.
  await manager.close();
  await start();
  assert.notEqual(shared.pid, pid);
  await manager.perform('browser.open', { url: `${origin}/` }, undefined, chat);
  assert.equal(await reloadAndRead(), 'granted error 1');
  assert.equal(await clipboardState(), 'granted');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'permissions.json'), 'utf8')).origins, { [origin]: { notifications: 'allow', geolocation: 'block' } });
});
