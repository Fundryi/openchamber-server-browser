# Real browser: design and plan

Status: approved direction, nothing built yet. Base: upstream `main` at `4cb9cd0` (after release 0.11.0).

## 1. Goal

The browser in the panel should behave like a normal desktop Chrome that happens to run on the server:

- you log in to a site once and stay logged in, across idle time, extension restarts, OpenChamber restarts and reboots;
- cookies, site storage, saved passwords and history are kept;
- it stays running, and the open tabs come back after a restart;
- downloads, uploads and site permission requests work;
- the agent works in it through OpenChamber's own browser tool, and a person can watch, take over (including captchas), and hand it back, from the desktop app, a browser tab, or a phone.

Where it runs:

| Machine | Browser switch and provider | Agents browse with | This extension |
| --- | --- | --- | --- |
| Always-on server, no display | On, provider "Server Browser" | OpenChamber's browser tool, answered by this extension | Installed: the main use |
| Desktop or laptop with its own browser | Off | The person's own Chrome through a separate real-browser tool | Optional, as a second, separate browser |

Non-goals:

- Driving a person's own daily Chrome. A separate tool does that on desktops (it needs the person's real profile, for example for device-trust sign-ins).
- Stealth browser builds or captcha-solving services. Scraping of blocked public sites belongs to a central scraping service, not to this extension.
- New agent actions. OpenChamber forwards only twelve actions to a provider (section 3).

## 2. What upstream already gives

From upstream's README and `docs/how-it-works.md`, kept as is unless a requirement below changes it:

- OpenChamber browser provider (`provides: ["browser"]`) and shared surface (`surface: true`), see `package.json`.
- Live view, take over by the first click, "Hand back to agent"; the `server-browser/handback` wait wakes the chat when the person hands back (`src/handback-wait.js`, `package.json` `waits`).
- Real pointer, wheel and key input through Chrome DevTools Protocol: dragging, multi-click selection, keyboard layouts, paste (upstream `docs/development.md`, Validation table).
- Tabs and popups, address bar, back, forward, reload, viewport sizes, native select menus, page dialogs in the dock (`docs/how-it-works.md` line 29).
- Chrome DevTools through a filtered relay, Browser inspector page, Work Status section, sidebar marks, phone support.
- Egress policy: private and loopback addresses blocked unless allowed in `config.json` (`docs/configuration.md`, `src/config.js`, `src/policy-proxy.js`).
- Chrome presents itself as regular Chrome (User-Agent without `HeadlessChrome`, `navigator.webdriver` false) (`docs/security.md`).

## 3. OpenChamber limits that shape the design

Source: OpenChamber SDK `packages/sdk/GUEST_SERVICES.md` (https://github.com/openchamber/openchamber/blob/main/packages/sdk/GUEST_SERVICES.md), sections "Browser provider" and "Shared surface".

- A provider answers only twelve actions: `browser.open`, `snapshot`, `click`, `type`, `select`, `scroll`, `back`, `forward`, `inspect`, `capture`, `resize`, `close`. The host refuses `hover`, `press`, `drag`, `upload`, `dialog` and `wait` for providers.
- `browser.open` may take 45 s, every other action 20 s. Answers up to 12 MB.
- The host stops a provider service after 10 minutes without actions; an open viewer keeps it running. The browser itself must therefore live in a way that survives the service process stopping (requirement R2).
- Control states: nobody, agent (30 s after each provider action), user. While the user holds control the host refuses provider actions with a message telling the agent to wait.
- If the selected provider extension is paused, removed or unusable, OpenChamber falls back to its built-in browser and shows a toast.
- Surface frames are JPEG or PNG up to 8 MB; input arrives as `pointer`, `wheel`, `key` and `text` events; clipboard reads are separate.

## 4. Base facts the changes touch

- Every scope launches its own Chrome with a temporary profile: `src/chrome-process.js` line 143 (`mkdtemp`), line 155 (`--user-data-dir`), deleted on shutdown at lines 116 to 125.
- Chrome runs headless: `src/chrome-process.js` line 148 (`--headless=new`).
- Each runtime creates its own browser context with the egress proxy: `src/browser-runtime.js` lines 411 to 412 (`Target.createBrowserContext` with `proxyServer`). Such contexts are in memory only and are never written to the profile, so even a kept profile directory would not keep their cookies.
- At most four scopes, idle expiry after five minutes: `src/browser-manager.js` lines 4 to 5; `docs/how-it-works.md` lines 39 and 44 ("Nothing persists").
- No download handling exists; DevTools may not change it (`src/devtools-policy.js` line 16 refuses `Page.setDownloadBehavior`).
- No permission handling exists (no `Browser.setPermission` or `grantPermissions` anywhere in `src/`).
- Upstream validated Linux and macOS web hosts and the macOS desktop app (`docs/development.md`, "Runs so far"). Windows is not listed.
- Configuration keys today: `chromePath`, `allowedOrigins`, `allowedNetworks`, `discoverDevServers` (`src/config.js`).

## 5. Baseline on a Windows development host (2026-12-04)

- `bun install --frozen-lockfile` works. `node --test test/*.test.js`: 126 tests, 100 pass, 25 fail, 1 skipped (the Linux-only listener test).
- All 25 failures are real-Chrome tests failing with "Chrome exited during startup (code 0)".
- Cause, verified by hand: the OpenChamber desktop app ran elevated, so its child processes did too. Chrome started from an elevated process relaunches itself without elevation and the first process exits with code 0. The relaunched browser keeps running and writes `DevToolsActivePort` into the profile, but the base treats the exit as a failure and loses track of it. With `--do-not-de-elevate` the first process stays alive.
- Side effect: every failed launch leaves an orphaned headless Chrome. One full run left 871 Chrome processes and 72 temporary profiles behind.

## 6. Requirements

Each requirement lists what "done" means. Tests extend the existing suites (`test/browser-integration.test.js`, `test/chrome-process.test.js`, `test/browser-manager.test.js`, `test/service.test.js`) rather than adding new files, unless a new area needs one.

### R0. Chrome starts reliably on every host, including an elevated Windows host

- Preferred fix: do not treat the launcher's exit as a failure on Windows. Find the real browser through `DevToolsActivePort` in the profile and track and stop it by profile directory, so Chrome keeps running without admin rights. Fallback if that proves fragile: add `--do-not-de-elevate` on Windows and document that Chrome then runs with the host's rights.
- No orphaned Chrome after a failed start, a crash, or service shutdown.
- Done when: the full suite passes on the Windows host as it runs (elevated), and no Chrome with an `openchamber-server-browser-` profile is left after the run.
- Upstream PR candidate.

### R1. One saved profile that keeps everything

- A configuration option selects the profile mode: `"profile": "persistent"` (this fork's default) or `"temporary"` (upstream behavior, kept for upstream compatibility).
- Persistent mode keeps one Chrome profile in the extension's data directory (`OPENCHAMBER_SERVICE_DATA_DIR`, survives extension updates; removed when the extension is removed). It uses the default browser context, which Chrome writes to disk, instead of a created context. The egress proxy then has to be set for the whole browser at launch (`--proxy-server`, keeping loopback bypass rules equivalent to today's `<-loopback>`).
- Kept across idle time, extension restart, OpenChamber restart and host reboot: cookies, local and session storage as Chrome keeps them, IndexedDB, cache, history, saved passwords (`--password-store=basic` is already set), site permissions (R5).
- Chrome allows one running instance per profile, so persistent mode has exactly one Chrome. All chats share its cookies and logins. That is intended.
- Done when: a test logs in to a local test site (cookie and localStorage), restarts Chrome and the service, and is still logged in; and a manual check on the server does the same with a real site after a host reboot.
- Upstream PR candidate (as an option, default unchanged upstream).

### R2. It stays on, and chats get their own tabs

- In persistent mode Chrome is not closed by idle expiry. The service may stop (OpenChamber stops providers after 10 minutes); Chrome keeps running and the service reconnects to it through `DevToolsActivePort` when it starts again. If Chrome is gone, the service starts it with the same profile.
- Open tabs come back after a Chrome or host restart (Chrome's own session restore, or the service restoring a saved list).
- Each chat (`{ directory, sessionId }` scope) owns the tabs it opened, as upstream tracks today, but inside the one browser. The viewer can see and switch to any tab. Closing or archiving a chat closes only that chat's tabs.
- The four-scope limit and the five-minute wipe do not apply in persistent mode. A memory guard replaces them: a configurable tab limit, closing the least recently used background tabs first, with Work Status showing the total.
- Done when: two chats work in parallel in one Chrome with shared logins and separate tabs; stopping the service for longer than 10 minutes and starting it again reconnects to the same Chrome and tabs.

### R3. Downloads

- Downloads are saved to a downloads folder in the extension's data directory (`Browser.setDownloadBehavior` with `allowAndName` or `allow`, plus download progress events).
- The panel shows recent downloads and offers each one to the viewer, who saves it to their own device. Files expire after a configurable time and size cap.
- The agent's action result notes a download that its action started (file name, size, server path).
- Done when: clicking a download link in the panel saves the file on the server and the viewer can save it locally from the panel, on the desktop app and on a phone.

### R4. Uploads from the viewer's device

- When a page opens a file chooser while the person holds control, the panel offers a file picker on the viewer's device, sends the file to the service, and the service sets it on the input (`Page.setInterceptFileChooserDialog`, `DOM.setFileInputFiles`).
- To verify first: whether the panel's sandboxed page may open a file picker, and the largest body `host.serviceRequest` carries. If the panel cannot, document the limit.
- Agents cannot upload through the provider (the host refuses `browser.upload`); that stays a documented limit.
- Done when: a person uploads a file from a phone and from the desktop app into a test page's file input.

### R5. Site permissions

- Headless Chrome answers permission requests on its own. In this mode, a request (notifications, geolocation, clipboard, camera, microphone and the like) shows in the dock as "site wants X: Allow / Block", and the answer is stored per origin (`Browser.setPermission`) in the saved profile.
- A configuration list of default grants per origin is allowed (for example clipboard for one internal site).
- Done when: a test page asking for geolocation and notifications gets the person's answer, and the answer holds after a restart.

### R6. Optional mode with a visible window

- `"display": "virtual"` runs Chrome with a normal window on a virtual screen (Xvfb on Linux) instead of headless, for strict sites that block headless Chrome. The picture and input still use the DevTools screencast, so nothing else changes.
- Only built if a real site the owner needs blocks the headless mode. Until then this requirement stays parked.

### R7. Server operation

- Chrome's sandbox: keep it on. If the container cannot run it, the service reports that clearly; a `"noSandbox": true` option exists only for that case, with the risk documented.
- Chrome binary: Google Chrome or Chromium, found automatically or by `chromePath`.
- Work Status shows the one browser: tab count, memory, profile size, downloads folder size.
- Done when: installed on the server, the checks in section 8 pass.

### R8. Agent and hand-off flow

- Keep upstream's hand-off: the person takes control, the agent's provider actions wait, "Hand back to agent" wakes the chat through the `server-browser/handback` wait.
- In persistent mode the agent's tabs carry its chat's mark in the tab list so the person sees which chat opened what.
- Done when: an agent hits a login, the person logs in from a phone, hands back, and the agent continues in the same tab.

### R9. Later, only if wanted: Chrome extensions in the profile

- For example a password manager. Only their in-page parts would show in the picture, not their toolbar pop-ups, because the picture is the page screencast. Parked.

### R10. Documentation

- README section for this fork: what it adds, the new configuration keys, server install steps.
- `docs/configuration.md` and `docs/how-it-works.md` updated for persistent mode.
- Release notes per version, as upstream does.

## 7. Phases

| Phase | Content | Done when |
| --- | --- | --- |
| P0 | Fork, project rules, this plan, baseline test run | Done 2026-12-04 (section 5) |
| P1 | R0: reliable Chrome start and no orphans | Full suite green on the Windows host |
| P2 | R1 and R2: saved profile, one browser, reconnect | R1 and R2 checks pass |
| P3 | R3: downloads | R3 check passes |
| P4 | R5: site permissions | R5 check passes |
| P5 | R4: uploads from the viewer's device | R4 check passes, or the limit is documented |
| P6 | Server install and the checks in section 8 | Owner confirms it works from the desktop app and the phone |
| P7 | Upstream pull requests for R0, R1 (as an option), R3, R5 | PRs open |
| Parked | R6 visible-window mode, R9 extensions | Only on a real need |

Each phase: build, then an independent review, then real checks on the running extension (not only unit tests). A phase that touches a live OpenChamber or browser profile waits for the owner's go.

## 8. Server checks (P6)

Read-only first: CPU architecture (Google Chrome ships for x86-64 Linux; Chromium otherwise), free RAM (expect roughly 1 GB more with a few tabs), whether Chrome's sandbox works in the container, OpenChamber version (needs 2.7.1 or newer for phone use and the hand-back wait), Node version.

Then, with the owner's go: install Chrome, install the extension from its Git URL, approve the service, select it as browser provider, turn the Browser switch on, log in once to the sites the agents need, then reboot-test R1.

## 9. Open questions

- R4: can the panel open a file picker, and how large a body does `host.serviceRequest` carry?
- R2: does Chrome's own session restore work in headless mode, or does the service need to save and reopen the tab list?
- R1: which proxy bypass rules reproduce `<-loopback>` for a browser-wide `--proxy-server`?
- R5: which permission requests can headless Chrome surface through the DevTools Protocol before it answers them itself?
- Does persistent mode need its own handling when the host stops the service while a person holds control?
