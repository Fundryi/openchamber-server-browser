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
- Stopping a service sends `SIGTERM` to the service process only, then `SIGKILL` after 5 s; child processes are not signalled (`packages/web/server/lib/guests/service.ts` lines 290 to 324). A connected viewer prevents the idle stop. `keepRunning: true` in the service manifest keeps an approved service running and restarts it when it fails (from 2.7.0; `service-lifetime.ts` lines 86 to 137).
- `OPENCHAMBER_SERVICE_DATA_DIR` is `<OpenChamber data root>/guest-data/<guest id>`, kept across host restarts and extension updates, deleted on uninstall (`packages/web/server/lib/guests/persist.ts` lines 125 to 131, `install.ts` lines 430 to 440).
- Panels and pages run in `sandbox="allow-scripts"` with no `allow` attribute, on desktop, web and phone (`packages/ui/src/components/layout/PluginPane.tsx` lines 1155 to 1170). A clicked `<input type=file>` works there; `<a download>` and popups do not. The guest bridge has no save-to-device call; `host.openUrl` opens a separately reachable http(s) URL.
- `host.serviceRequest` (panel to service): request body up to 64,000 characters (under 48,000 raw bytes as base64), response up to 8,000,000 bytes of UTF-8 text, 20 s, no streaming (`packages/web/server/lib/guests/routes.ts` lines 776 to 805). `host.toast` shows a message outside the panel but returns no decision.
- While a person holds control the host answers provider actions with HTTP 409 itself. A new surface session starts with nobody in control (`packages/web/server/lib/browser-control/provider.ts` lines 92 to 101).

All paths in this section are in https://github.com/openchamber/openchamber (main, 2026-12-04).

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

### R1. One saved profile that keeps everything

- A configuration option selects the profile mode: `"profile": "persistent"` (this fork's default) or `"temporary"` (upstream behavior, kept for upstream compatibility).
- Persistent mode keeps one Chrome profile in the extension's data directory (`OPENCHAMBER_SERVICE_DATA_DIR`, survives extension updates; removed when the extension is removed). It uses the default browser context, which Chrome writes to disk, instead of a created context. The egress proxy then has to be set for the whole browser at launch (`--proxy-server`, keeping loopback bypass rules equivalent to today's `<-loopback>`).
- Kept across idle time, extension restart, OpenChamber restart and host reboot: cookies, local and session storage as Chrome keeps them, IndexedDB, cache, history, saved passwords (`--password-store=basic` is already set), site permissions (R5).
- Chrome allows one running instance per profile, so persistent mode has exactly one Chrome. All chats share its cookies and logins. That is intended.
- Done when: a test logs in to a local test site (cookie and localStorage), restarts Chrome and the service, and is still logged in; and a manual check on the server does the same with a real site after a host reboot.

### R2. It stays on, and chats get their own tabs

- The service manifest sets `keepRunning: true`, so the service and its egress proxy stay up without a viewer. In persistent mode the service starts or adopts Chrome as soon as it starts, so restored tabs are live after a reboot without any action.
- Chrome is never closed by idle expiry. A graceful service stop (`SIGTERM`) closes Chrome with `Browser.close`, waits for it to exit, and only then releases the egress proxy, all within the host's 5 s; the next start brings the tabs back through Chrome's restore. Chrome is started detached, so it outlives only an abrupt service death (`SIGKILL`, crash). The next start then adopts it through `DevToolsActivePort`, after checking that `/json/version` reports the same browser path and that the browser process runs with this profile and this proxy port; anything else is closed and started fresh. If Chrome is gone, the service starts it with the same profile.
- The egress proxy listens on a fixed loopback port saved in the data directory, so a surviving Chrome finds it again. While no service runs, Chrome has no network (fails closed). If the port stays taken for 5 s (the previous service still exiting, or a second copy), the service stops with an error naming the port and touches nothing; OpenChamber runs one service per extension, so no lock is kept (simplified in 0.14.0).
- Open tabs come back after a Chrome or host restart through Chrome's own restore: `--restore-last-session` brings back the tabs and their session cookies in headless mode (verified on Windows, Chrome 158; writing `session.restore_on_startup` into `Preferences` did not). The service closes Chrome with `Browser.close` and waits for it to exit whenever it stops it itself, because a hard kill can lose up to 30 s of cookie writes. After a hard kill of Chrome and the host together, Chrome restored no tabs in the 2026-12-04 host check (the login stayed); so when the restore window ends, saved tabs that no restored tab matched are reopened by the service by URL for their chats (their history and session storage are lost).
- Each chat (`{ directory, sessionId }` scope) owns the tabs it opened, as upstream tracks today, but inside the one browser. Popups belong to their opener's chat. The ownership list (browser identity, target id, chat) is saved in the data directory: after a service restart tabs are matched by target id; after a Chrome restart restored tabs are matched by URL in order, also when Chrome restores them late (for 30 s after the launch), and tabs that match nothing stay unassigned. Two restored tabs on the same URL can swap chats; that is accepted. Tabs that Chrome itself closes while shutting down (within 3 s before it stops) stay in the list, since Chrome restores them. At launch only the blank `chrome://newtab/` tab nobody owns is closed. In persistent mode the DevTools cookie and storage panels act on the shared profile; only the viewer uses DevTools. The viewer can see and switch to any tab, unassigned ones included; agents see only their chat's tabs. Closing or archiving a chat closes only that chat's tabs.
- The four-scope limit and the five-minute wipe do not apply in persistent mode. A memory guard replaces them: a configurable tab limit, closing the least recently used background tabs first, with Work Status showing the total.
- Done when: two chats work in parallel in one Chrome with shared logins and separate tabs; stopping the service for longer than 10 minutes and starting it again reconnects to the same Chrome and tabs.

### R3. Downloads

- Downloads are saved to a downloads folder in the extension's data directory (`Browser.setDownloadBehavior` with `allowAndName`, so files get Chrome's download id as name and the suggested name is kept separately, plus download progress events). The behavior belongs to the DevTools connection that set it and is cleared when that connection closes, so the service's own browser-level connection sets it and sets it again after every reconnect.
- The panel shows recent downloads. Files expire after a configurable time and size cap.
- Getting a file to the viewer's device: the panel cannot save files (no `allow-downloads`, no host save call, section 3), and `host.openUrl` carries neither the viewer's sign-in nor the relay. OpenChamber's own Files view can: its Download action handles binary files, goes through the relay, and uses the phone's share sheet (evidence in `local/` research, to be cited in `docs/` when built). So the panel's "Save to project" copies the download into the chat's project folder (`<project>/downloads/`), shows the relative path, and the viewer downloads it from the Files view; the agent can use the file too. An upstream OpenChamber change for a direct download from a guest panel is a later option.
- The agent's action result notes a download that its action started (file name, size, server path).
- Done when: clicking a download link in the panel saves the file on the server and the viewer can save it locally from the panel, on the desktop app and on a phone.

### R4. Uploads from the viewer's device

- When a page opens a file chooser while the person holds control, the panel offers a file picker on the viewer's device, sends the file to the service, and the service sets it on the input (`Page.setInterceptFileChooserDialog`, `DOM.setFileInputFiles`).
- The sandbox allows a clicked file input (section 3); still to try on the desktop app and a phone. Bodies are at most 64,000 characters, so the panel sends the file in base64 chunks of about 45 KB and the service assembles it in its data directory. A size cap applies (configurable).
- Agents cannot upload through the provider (the host refuses `browser.upload`); that stays a documented limit.
- Done when: a person uploads a file from a phone and from the desktop app into a test page's file input.

### R5. Site permissions

- Headless Chrome denies every permission prompt itself and the DevTools Protocol reports no prompt (`components/permissions/permission_request_manager.cc` lines 221 to 237 in Chromium). Grants set through `Browser.setPermission` live in memory and are dropped when the connection that set them closes (`content/browser/devtools/protocol/browser_handler.cc` lines 94 to 112).
- So the service keeps the decisions itself: a file in the data directory, per origin and permission, applied with `Browser.setPermission` on its browser-level connection at every connect. A change is applied in Chrome first and stored only once Chrome accepted it. The site button in the address bar opens Ask / Allow / Block for Notifications, Location, Camera, Microphone and Clipboard of the shown site; the page is reloaded to use a change.
- No page script notices permission calls. Wrapping a page's own functions (`Notification.requestPermission` and the like) was built and dropped on 2026-12-04: it stays visible to the bot checks of sign-in pages (from a same-origin frame, through `Function.prototype.toString`), and passing those like a normal Chrome is this browser's main job. A site that needs a permission is allowed once in its site controls.
- A configuration list of default grants per origin is allowed (for example clipboard for one internal site).
- Done when: a test page reading geolocation and notifications sees the person's Allow / Block from the site controls after a reload, and the answer holds after a service and a Chrome restart.

### R6. Optional mode with a visible window

- `"display": "virtual"` runs Chrome with a normal window on a virtual screen (Xvfb on Linux) instead of headless, for strict sites that block headless Chrome. The picture and input still use the DevTools screencast, so nothing else changes.
- Only built if a real site the owner needs blocks the headless mode. Until then this requirement stays parked.

### R7. Server operation

- Chrome's sandbox: keep it on. It starts in the target Linux container (unprivileged, user namespaces allowed; checked 2026-12-04), so no `noSandbox` option is built.
- Chrome binary: Google Chrome stable from Google's package (`google-chrome-stable`, found automatically on `PATH`), so the system's package updates keep it current. Copies in a tool's own cache (for example Playwright's) are not used: that tool may delete them on its next update.
- When the host runs OpenChamber as a systemd unit with `KillMode=control-group` (the default), stopping or restarting OpenChamber sends `SIGTERM` to every process of the unit, Chrome included. Chrome then exits together with the service; the next start relaunches it and brings the tabs back (R2).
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
| P7 | Dropped 2026-12-05: this is our own tool, nothing is offered upstream | - |
| Parked | R6 visible-window mode, R9 extensions | Only on a real need |

Each phase: build, then an independent review, then real checks on the running extension (not only unit tests). A phase that touches a live OpenChamber or browser profile waits for the owner's go.

## 8. Server checks (P6)

Read-only first: CPU architecture (Google Chrome ships for x86-64 Linux; Chromium otherwise), free RAM (expect roughly 1 GB more with a few tabs), whether Chrome's sandbox works in the container, OpenChamber version (needs 2.7.1 or newer for phone use and the hand-back wait), Node version.

Done 2026-12-04 on the target: x86-64 Linux, no Chrome installed yet, the sandbox starts (`--headless=new --dump-dom about:blank` with the sandbox on), common fonts present (Liberation, Noto Color Emoji, CJK), OpenChamber run as a systemd unit with `KillMode=control-group`, extension data under `~/.config/openchamber/guest-data/`.

Then, with the owner's go: install Chrome, install the extension from its Git URL, approve the service, select it as browser provider, turn the Browser switch on, log in once to the sites the agents need, then reboot-test R1.

## 9. Open questions

Answered on 2026-12-04 (evidence in sections 3 and 6):

- R4: the panel may open a file picker (sandbox `allow-scripts`; to try on desktop and phone); bodies carry 64,000 characters.
- R2: Chrome's own restore works headless with `--restore-last-session`.
- R1: `--proxy-bypass-list=<-loopback>` with `--proxy-server` sends loopback through the proxy, as the created contexts do today (https://github.com/chromium/chromium/blob/main/net/docs/proxy.md, lines 500 to 556). A proxy setting is not a full egress guarantee (WebRTC UDP is limited by the existing `--webrtc-ip-handling-policy`); the host or container firewall stays the real boundary.
- R5: none; headless denies prompts without an event (R5 above).
- Service stopped while a person holds control: control belongs to the host's surface session and is not kept; after a restart nobody holds control, so the panel only needs to refresh its state.

Still open:

- R3: the Files view download works in source (binary, relay, phone share sheet); not yet tried live.
- R4: does the file picker open in the desktop app and in the phone app?
- R2, answered 2026-12-04 under a systemd user unit with `KillMode=control-group` on Ubuntu 26.04 (WSL): the stop took 66 ms with no `SIGKILL`; the next start brought every chat's tabs and the login back, also a cookie set right before the stop; two quick restarts left one Chrome and no lock error.

## 10. After the first server install (0.13.0)

The first install on an always-on Linux server produced a backlog (kept outside this repo). Decisions for 0.13.0:

- `config.json` is watched and applied live; only `profile` needs a restart, `chromePath` causes a controlled Chrome restart. A broken file keeps the last good config (`src/config-watch.js`).
- A refusal by the egress proxy is attributed to a failed navigation only when it happened during that navigation, for the same host and port; the agent then gets an error starting with `blocked:` naming the `allowedOrigins` entry. The panel row covers addresses typed in the address bar only.
- `status.json` and `service.log` in the data folder make the browser checkable from a shell; both are written only after the proxy port is bound.
- The service starts Chrome by itself once it exists and restarts it in a controlled way after a package upgrade replaced the binary.
- systemd: with `KillMode=control-group` Chrome gets `SIGTERM` directly and a cookie written in the last seconds before a stop can be lost; the docs recommend a drop-in with `KillMode=mixed` (`docs/development.md`). No cookie copy inside the extension.
- Page-function wrapping stays out (section R5); permission prompts are not detected.

## 11. 0.14.0: simpler, and the second set of server findings

- Owner's rule since 2026-12-04: keep it simple and native; fix what real use hits, nothing for theoretical cases. Removed in 0.14.0: the single-instance token lock, service-wide upload quotas, download index validation and size enforcement during a transfer, extra viewer checks on settings and downloads routes. Kept on the owner's word: tab-to-chat matching across restarts.
- Our own tool: nothing is offered upstream or filed with OpenChamber. OpenChamber moving keyboard focus to its chat after a window switch is handled by a Paste box in our toolbar.
- Added: scripts on the shared Chrome through Chrome's own DevTools endpoint (`chrome.cdpUrl` in `status.json`), `profileDir`, an Allow button on the blocked row, config and last block in Work Status.
- From the first server test: removing a site closes its open tunnels; the upgrade restart waits only on recent viewer input; `status.json` reports the real Chrome executable and the viewer.

## 12. 0.15.0: a lighter live view

- Measured cause of the lag: bytes per frame. The capture followed the viewer's rounded pixel ratio (a 150% display became 2x), so a fixed 1440x900 page went out as 2880x1800 JPEGs of about 500 kB although the panel showed it smaller; the viewer's decode and draw took only 9 to 20 ms. OpenChamber sends one frame per viewer until it is drawn, so frame size and link speed set the frame rate.
- Decision: frames are bounded to the panel's device pixels (`Page.startScreencast` `maxWidth`/`maxHeight`), the page keeps its pixel ratio, page JPEG quality is 55 (DevTools 90), and input is mapped with the scale of the frame the viewer drew.
- Not done, on purpose: an adaptive "light" mode for slow links, and video streaming (WebRTC/H.264 needs a virtual desktop and an encoder stack). Revisit only if the phone is still too slow in real use.

## 13. Finish line

- 0.16.1 is the last planned release. Everything in sections 1 to 12 is built and passed on the always-on server: saved profile and logins, downloads, uploads, site permissions, live config, status and log, clean restarts and Chrome upgrades, scripts over `chrome.cdpUrl`, the lighter live view, and idle tabs.
- From here on only bugs that hurt real use are fixed, when they are reported. Small findings such as extra logging are not built.

## 14. One browser per machine (0.16.2)

- A person on a Mac saw headless Chrome's Dock icon and expected a Chrome window; the browser only exists in the panel. Decision: machines with a person's own Chrome (desktops) let agents use that Chrome through browse; this extension is for servers without a display. On macOS and Windows the panel and Work Status say "No separate Chrome window".
- Rejected: a visible-window mode. It would need tabs in one window instead of a window per tab, page size following the window, no minimize-based wake, native pickers and dialogs outside the panel, and it would still be a second Chrome profile next to the person's own; OpenChamber also strips `DISPLAY` and `WAYLAND_DISPLAY` from extension services, so a display cannot be detected reliably.
