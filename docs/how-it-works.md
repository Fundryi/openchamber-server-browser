# How it works

The details behind the [README](../README.md): what agents can do, how browsers are scoped, and what each part of the panel does.

## One browser, shared

The extension provides OpenChamber's browser provider and a shared surface. Its service starts with OpenChamber and keeps running (`keepRunning` in `package.json`); with the saved profile it starts Chrome at once, and with temporary profiles a chat's Chrome starts on that chat's first browser action or **Open for this chat**. Each browser belongs to a project/chat pair: the dock offers **Open for this chat** for the chat you are viewing, and otherwise the chat's first agent action starts it.

OpenChamber owns the control handoff. Your first click, key, wheel, or paste in the picture takes control and also reaches the page. While you hold control, OpenChamber refuses the agent's browser actions; **Hand back to agent** releases it. The "Click or type to take control" line and that button belong to OpenChamber's panel, not to this extension.

**Waiting for you.** From OpenChamber 2.7.1, an agent that needs you for a step only you can do, like a sign-in or a captcha, can start the `server-browser/handback` wait with the `openchamber` tool's `wait.start`, ask you, and end its turn. OpenChamber wakes the chat with one message once you hand its browser back, or once that browser closes or the service restarts. Agents find the wait through `wait.list`.

**Instructions for agents.** At start the service gives OpenChamber a short text that agents read in every session (`setInstructions`, `src/agent-instructions.js`). It depends on the profile mode: with the saved profile, one browser shared by all chats that keeps logins, so agents must not log out or clear site data; with temporary profiles, a private browser per chat that keeps nothing. In both, agents ask the person to take over for sign-ins, captchas and uploads and wait for the hand-back (with the `server-browser/handback` wait when their tools offer it, otherwise by asking the person to say when done), and point the person to the site button in the address bar for site permissions. With the saved profile, the text also says that tabs the agent opens use the shared logins, whatever the browser tool's own description says about a separate profile. In both modes it says that private addresses are blocked unless `config.json` allows them, and that a failed open starting with `blocked:` names the entry to ask the person to add. The call is best effort: OpenChamber 2.7.0 and newer accept it, and a refusal is ignored.

OpenCode 2 also gives agents its own `browser.*` tools, such as `browser.tabs.open`, for its desktop app. Those calls never reach this extension and fail with `browser.disconnected` on a web host.

## Agent actions

The provider implements `browser.open`, `snapshot`, `click`, `type`, `select`, `scroll`, `back`, `forward`, `inspect`, `capture`, `resize`, and `close`.

- **Tabs.** `browser.snapshot` lists the chat's tabs with ids, and every action accepts a `tabId` from that list. Without one, an action uses:
  1. the tab the agent last used;
  2. otherwise the newest tab it opened, if that one closed;
  3. otherwise the tab selected in the dock.

  An id this browser did not issue is refused rather than applied to another tab.
- **Opening a tab.** `browser.open` without a `tabId` opens a background tab, unless the visible tab is still blank, and returns that tab's id.
- **Closing a tab.** `browser.close` closes a tab the agent opened, its most recent one without a `tabId`, and refuses tabs the viewer or a page opened.
- **Settling.** `browser.open` reports `settled: true` only once the page has loaded and then gone quiet: no new resource and no DOM tree or text change for 500 ms, waiting at most 5 seconds. `browser.capture` waits the same way for at most 3 seconds.
- **Clicking.** `browser.click` presses and releases the mouse where the element shows, like a user, so pages that ignore script clicks respond and popups open. It waits up to ten frames for the element to stop moving, and fails without clicking when the element is not visible, when something covers it (naming what does, such as a cookie banner), or when it is a native select, which `browser.select` handles.
- **Page dialogs.** Headless Chrome draws no alert, confirm, or prompt, and the page stops until one is answered. During an agent action, alerts are accepted and confirms and prompts dismissed, and the action's result lists them under `dialogs` with their text and answer. One that opens otherwise, as from your click, waits in the dock with its text and OK and Cancel, and a field for a prompt; an agent action dismisses it if it is still open. Until you answer, the page takes no clicks or keys and keeps its size, taking a new one once answered, and the native-select mode and the Browser inspector refuse with a note to answer first; navigating or reloading closes the dialog, as in Chrome. Leaving a page always goes ahead.
- **File uploads.** Chrome draws no file chooser either, so the service intercepts it (`Page.setInterceptFileChooserDialog`). A chooser stays open for the viewer, whoever opened it, and shows in the dock as "This page wants a file" with Choose and Cancel. Only the viewer in control can choose; the upload stays bound to that viewer and the view it started in. Choose opens your device's file picker (not yet tried in the desktop app or the phone app); the panel sends the files to the service in chunks of 45,000 bytes, up to four requests at a time, with a progress line, and the service sets them on the page's input (`DOM.setFileInputFiles`). Files are saved under the extension's data folder (`uploads/`), up to 100 files and `maxUploadBytes` per upload (`src/upload-limits.js`, `src/uploads.js`; see [Configuration](configuration.md)). They are deleted when the tab loads another document or closes, after one hour, or when the service stops; a new start removes folders an earlier service left behind. An agent cannot upload: while a chooser is open on the tab it acts on, its action results, `browser.snapshot` included, carry a `fileChooser` note asking it to have you take over. A viewer whose device opens no picker still sees the request.
- **Native selects.** `browser.snapshot` lists each native select's options, up to 32, and a `selector` scopes its text as well as its elements. `browser.select` picks one option of a native single-value select by exact label or value. It refuses ambiguous, disabled, multiple, and custom controls without changing the page.
- **Captures** are one pixel per CSS pixel of the viewport, whatever pixel ratio the panel draws at.
- **Background tabs.** Acting on a background tab does not change what the viewer sees.
- **Time limits.** OpenChamber replaces a service that misses an action's time limit, and every chat's browser would go with it. So an action the page does not finish in time fails a little earlier instead, after 18 seconds, or 43 for `browser.open`, with "The page did not respond in time".

## Saved profile (default)

With `"profile": "persistent"`, the default, every chat works in one Chrome with one saved profile (`src/shared-browser.js`, `src/persistent-chrome.js`).

- **Always on.** The manifest sets `keepRunning`, so OpenChamber starts the service with itself and restarts it when it fails, and the service starts Chrome at once. Restored tabs are live after a reboot without any action.
- **Kept.** Cookies, local storage, IndexedDB, cache, history, saved passwords and site permission choices, across idle time, extension and OpenChamber restarts and reboots. The profile is `chrome-profile/` in the extension's data folder, or the folder `profileDir` names ([Configuration](configuration.md#saved-profile-idle-tabs-and-tab-limit)).
- **Not kept.** Session storage and back/forward history of a tab the service had to reopen by address; a person's control of the browser, which belongs to OpenChamber and starts with nobody after a restart; downloads past their age or size limit.
- **Tabs per chat.** Each `{ directory, sessionId }` pair sees and acts on only its own tabs; a popup belongs to the chat of its opener. Calls missing either field fail closed. The panel can show any tab, including tabs no chat owns, listed under **Browser**. Who owns which tab is saved in `browser-state.json` beside the profile.
- **Restore.** Chrome restores its own tabs (`--restore-last-session`). After a fresh launch the service polls Chrome's tab list every 400 ms until it stops changing, for at most 5 seconds (`RESTORE_POLL_MS`, `RESTORE_WAIT_MS` in `src/shared-browser.js`).
- **Ownership after a restart.** When the service reconnects to the same Chrome, tabs go back to their chats by target id. After a fresh launch they are matched by address in saved order; two tabs on the same address can swap chats. A saved tab that matches nothing waits 10 seconds for Chrome to restore it (`RESTORE_WINDOW_MS`), then the service reopens it by address; when Chrome shows only blank tabs or none, it reopens them at once.
- **Adoption.** When the service process dies without stopping Chrome, the next start takes over the running Chrome only after verifying that it is alive and runs this profile with this service's proxy port. Anything else is left alone.
- **One service per profile.** OpenChamber runs one service per extension and starts the next only after the old one exited. The service listens on the proxy port saved in the data folder; if that port is still taken after 5 seconds (`PORT_RETRY_MS` in `src/shared-browser.js`), it stops with an error naming the port and leaves Chrome, the profile and its state alone. Chrome itself refuses a second browser on the same profile.
- **Graceful stop.** On `SIGTERM` the service has 4 seconds (`SHUTDOWN_DEADLINE_MS`) of OpenChamber's 5. It closes Chrome with `Browser.close`, waits for it to exit, and only then releases the proxy. If it cannot confirm that Chrome exited, it still stops and reports the failure. The next start opens Chrome again with its tabs. Under systemd, the unit's `KillMode` decides whether Chrome gets that clean close; see [Development](development.md#chrome-shutdown-under-systemd).
- **Without the service.** Chrome reaches the network only through the service's proxy, so while no service runs, new requests cannot get out. Pages already loaded, cached content and local pages can still show. The proxy is not a full egress guarantee; the host or container firewall stays the boundary.
- **Tab limit.** None by default; `maxTabs` sets one. Idle tabs are frozen and later closed instead ([Idle tabs](#idle-tabs)). See [Configuration](configuration.md).
- **Archived and deleted chats** close only that chat's tabs and forget its closed idle tabs.

### Idle tabs

Paused chats keep their tabs, and busy pages (dashboards that refresh, apps that poll) would use CPU forever. So the service checks every minute (`IDLE_SWEEP_MS` in `src/shared-browser.js`, `sweepIdle`) how long each chat's tab went unused:

- **Used** means an agent acted on it, the panel showed it, or someone typed or clicked in it (`touch` in `src/shared-browser.js`, called from `useTab` and `ensurePage` in `src/browser-runtime.js`). Opening a tab, and Chrome or the service bringing it back after a restart, count as use. A tab that comes forward only because another tab of the chat closed does not.
- **Frozen after `idleFreezeMinutes`** (60). The tab gets `Page.setWebLifecycleState` `frozen`: its page keeps its document, typed input, scroll and cookies, and runs no timers or network polling. Measured on Linux with Chrome 158: three busy tabs went from 21.7% to 8.5% of a core for the whole Chrome; memory barely changes (`docs/superpowers/specs/2026-12-05-idle-tabs-design.md`).
- **Woken before use.** Before an agent action on a frozen tab, and before the panel streams it, the service sets it `active` again and minimizes and restores its window: Chrome marks a frozen page hidden and does not make it visible again on `active` alone, and a hidden page sends the live view one frame only (checked on Windows with Chrome 158). The page then continues where it stopped. A Chrome restart brings every tab back awake.
- **Closed after `idleCloseHours`** (24). The tab closes and its chat, address, title and place are saved under `sleeping` in `browser-state.json`; a tab on a non-web address (blank, `data:`) closes without being remembered. Chrome restarts do not bring these back. When the chat next uses the browser (any browser action, rowser.close included) or a panel opens on that chat or switches to it, they open again (not on the panel's ongoing frame requests, so a panel left open does not bring back the tabs that just closed) from their addresses in their old order, as new tabs with new ids. With `maxTabs` set, each reopen first makes room as a new tab does (closing that chat's own least recently used hidden tab) and otherwise fails with the tab-limit error. Logins and site data stay; unsaved input, in-page state and back/forward history are gone. Agents are told to take fresh tab ids from `browser.snapshot` (`src/agent-instructions.js`).
- **Never idle.** The tab an attached panel shows, a tab an agent action runs in, the tab the person controls, and a tab with an open dialog or file chooser (`protect` in `src/browser-manager.js` and `src/browser-runtime.js`). Tabs no chat owns (scripts) are left alone.
- **Bounded.** Remembered tabs are dropped when their chat is archived or deleted, on **Close tabs** in Work Status, and after 30 days without use (`SLEEPING_KEEP_MS`).
- **Visible.** `status.json` counts each chat's `frozen` and `sleeping` tabs; `service.log` gets one line per freeze and per idle close, with the site's origin only, and one per reopen.
- **Setup problems.** When this Chrome cannot start, the extension's page in **Settings → Extensions** shows "Needs setup" with what to do, until the problem is gone (`src/setup-notice.js`). It covers a Chrome that cannot start and a broken `config.json`; a problem with the file shows first (`syncNotice` in `src/main.js`). OpenChamber 2.7.0 and newer show it; the call is best effort.

### Starting Chrome in the background

The service does not wait for a request to start Chrome. When a start fails, it tries again by itself once its proxy port is bound, and stops trying when the service stops (`scheduleRetry` in `src/shared-browser.js`):

- **Chrome missing.** Every 10 seconds (`RETRY_MISSING_MS`), so a Chrome installed later starts within about 10 seconds, without a request or a restart. In a Windows test, Chrome ran 7.3 to 8.4 seconds after its file appeared.
- **Chrome there but failing.** After 10 seconds, then doubling each time up to 5 minutes (`RETRY_FIRST_MS`, `RETRY_MAX_MS`).

Once Chrome runs, "Needs setup" clears.

### Chrome upgrades

A package manager can replace Chrome's files under the running Chrome, after which Chrome often fails to start new page processes. The service notices this and restarts Chrome itself (`src/chrome-upgrade.js`):

1. **Detect.** Every 60 seconds it checks the running Chrome. On Linux, the process's `/proc/<pid>/exe` link ends in `(deleted)` once its file was replaced. On other systems, when the file on disk changed, it compares the version on disk with the running one (the Windows version resource, `--version` on macOS). `service.log` gets a line saying Chrome changed on disk and restarts once the update has finished.
2. **Wait for the update to finish.** Every 5 seconds it checks that the file has not changed for 30 seconds and, on Linux, that no `dpkg`, `apt`, `apt-get` or running `unattended-upgrade` process is left. The idle `unattended-upgrade-shutdown` waiter does not count. It waits at most 10 minutes.
3. **Wait for a quiet moment.** It then waits until no agent action runs and nobody clicked, typed or pasted in the panel for 60 seconds, at most another 10 minutes (`VIEWER_INPUT_QUIET_MS` in `src/browser-manager.js`, `RESTART_IDLE_WAIT_MS` in `src/shared-browser.js`). Merely holding control does not delay it.
4. **Restart.** It closes Chrome with `Browser.close`, starts it again with `--restore-last-session`, and the tabs go back to their chats as after any restart.

`status.json` shows it under `upgrade` (`detectedAt`, `restartedAt`, `from`, `to`) and the Chrome state as `restarting`. In a Linux test (WSL), a reinstall of Chrome under a running browser was detected at the next 60-second check and Chrome was back 30 seconds later, about 86 seconds in all, with the tabs back in their chats.

A changed `chromePath` uses the same controlled restart, without the waits for the update.

### Status file and log

With the saved profile, the service writes two files into its data folder once its proxy port is bound, so a person or a shell agent can check on it without OpenChamber's login.

**`status.json`** (`src/status-file.js`) is written about 1 second after something changes, at least every 60 seconds, and once when the service stops. It is replaced atomically, so a reader never sees half a file.

| Field | Contents |
| --- | --- |
| `version`, `updatedAt` | Extension version, time of this write |
| `service` | `pid`, `startedAt` |
| `chrome` | `pid`, `cdpUrl` (Chrome's DevTools address, `http://127.0.0.1:<port>`, while it runs; see [Scripts](#scripts-on-the-same-chrome)), `version`, `binary` (the real executable, not a symlink or wrapper script), `startedAt`, `state` (`stopped`, `starting`, `running`, `missing`, `failed`, `restarting`), `previousExitType` |
| `lastLaunchError` | `at`, `message` of the last failed start; kept after a later success as history |
| `config` | `path`, `loadedAt`, `valid`, `error`, `restartNeeded` (`"profile"`, `"profileDir"` while such a change waits for a restart), `allowedOrigins`, `allowedNetworks`, `discoverDevServers`, `maxTabs` (`null` without a limit), `idleFreezeMinutes`, `idleCloseHours` |
| `recentDenials` | The proxy's last 20 refused requests, newest first: `at`, `scheme`, `host`, `port`, `origin`, `reason`, `grantable`, `address` (where the name resolved). Chrome's retries of the same origin within 2 seconds count once |
| `viewer` | `attached` (a panel is streaming the picture or was seen in the last 15 seconds), `lastInputAt` (the last click, key, text or paste from the panel) |
| `tabs` | `total`, `maxTabs`, `byChat` (`directory`, `sessionId`, `tabs`, `frozen`, `sleeping`: open tabs, how many of them are frozen, and closed idle tabs waiting to reopen), `unassigned` |
| `memory` | `pssBytes`: Chrome's memory, read as for [Work Status](#work-status), on Linux and macOS; `null` elsewhere |
| `upgrade` | The last Chrome upgrade restart, or `null` |

`chrome.previousExitType` is Chrome's own record of how it last stopped (`profile.exit_type` in the profile's `Default/Preferences`), read before each launch; it is not read when the service takes over a running Chrome. `Normal` follows a clean stop, `SessionEnded` a Chrome that got `SIGTERM` directly, and `Crashed` a hard kill.

**`service.log`** (`src/service-log.js`) gets one timestamped line per event: service start and stop, Chrome launched, taken over, exited or restarted with the reason, Chrome stopped with how (`closed through DevTools`, or `stopped with SIGKILL` / `taskkill`) and its exit code or signal when the service launched it, `chrome: previous exit <type>` right before each launch line, each new launch error once per distinct message, "Needs setup" shown or cleared, a Chrome upgrade, config loaded, reloaded or refused, `chromePath`, `maxTabs` and idle-time changes, each idle freeze, idle close and reopen (origin only), and refused addresses with the resolved address and the config's load time, at most 10 lines a minute with a count of the rest. At 1 MiB it moves to `service.log.1`, replacing the older one. Lines from before the proxy port is bound wait in memory and are dropped if this service never binds it, so a second copy of the service does not write into the first one's log.

Temporary profiles write neither file.

### Scripts on the same Chrome

A script or cron job can drive the running Chrome, with its saved logins, through Chrome's own DevTools endpoint. Chrome listens on loopback only (`--remote-debugging-address=127.0.0.1`, `src/persistent-chrome.js`) and writes its port to `DevToolsActivePort` in the profile; `status.json` gives the same address as `chrome.cdpUrl`.

```js
import fs from 'node:fs';
import { chromium } from 'playwright';

const status = JSON.parse(fs.readFileSync(`${dataDir}/status.json`, 'utf8'));
const browser = await chromium.connectOverCDP(status.chrome.cdpUrl);
const context = browser.contexts()[0];
const page = await context.newPage();
await page.goto('https://app.example/');
await page.close();
await browser.close();
```

- **Use `browser.contexts()[0]`.** It is Chrome's default context, the one with the saved profile. `browser.newContext()` gives an empty context without logins.
- **Close only what you opened.** Close your own pages. Never call `Browser.close` over CDP or close other tabs; they belong to chats.
- **`browser.close()` only disconnects** for a browser from `connectOverCDP`: Playwright's docs say that for a browser "connected to", it "clears all created contexts belonging to this browser and disconnects from the browser server" ([Browser.close](https://playwright.dev/docs/api/class-browser#browser-close)). Checked with Playwright 1.65.2 on Windows: Chrome kept its PID and its other tabs, and the service kept working.
- **Script tabs** show under **Browser** in the panel's picker and count as `unassigned` in `status.json` while they are open. They count toward `maxTabs` when one is set, and are never frozen or closed for being idle.
- **The allowlist applies.** Every request goes through the service's proxy, so a script reaches the same addresses as an agent; a blocked one returns the 403 page.
- **Who can connect.** Any process running as the same user on the host, which can read the profile anyway. The endpoint has no password.
- **While the service restarts Chrome** the port changes; read `cdpUrl` again and reconnect. It is `null` while Chrome is not running.

### Blocked sites

The policy proxy keeps the last 20 refused requests (`recentDenials` in `src/policy-proxy.js`). When a navigation fails with a tunnel, proxy or connection error (`ERR_TUNNEL_`, `ERR_PROXY_`, `ERR_CONNECTION_`), the service looks for a refusal of the same host and port between the start of that navigation and its failure (`blockedFor` in `src/browser-runtime.js`). Every such refusal must be one a config entry could allow, and a change to the allowlist drops older refusals. If it finds one, the error becomes:

```text
blocked: <origin> is a <private address|loopback address> (<resolved address>). Add "<origin>" to allowedOrigins in <config path>.
```

The agent gets this as the action's error; OpenChamber's answer stays `{ ok: false, error }`, so the `blocked:` prefix is the signal. If the failed `browser.open` created the tab, the tab is closed and the error says so (`src/browser-actions.js`). In the panel, an address typed in the address bar shows the same text in a row under it until the tab's next successful navigation; a link clicked or a reload inside the page gets Chrome's own error page. Addresses that stay blocked whatever the config says, such as link-local or cloud metadata, get Chrome's error as before.

The row has an **Allow** button. It posts `/browser/allow-blocked`, a panel route agents have no tool for. The service takes the origin from the selected tab's `blocked` text, adds it to `allowedOrigins` in the config file in force (`addAllowedOrigin` in `src/config.js`: temp file and rename, other keys kept, an invalid file refused unchanged), reloads the config watcher at once, and opens the blocked address again in that tab (`src/service.js`). The row clears on the successful load.

### Configuration changes

The service watches `config.json` and applies most changes live, as listed in [Configuration](configuration.md#changing-the-file). The allowlist is swapped inside the running proxy, so Chrome keeps running and its PID stays the same.

## Temporary profiles

With `"profile": "temporary"`, upstream's behavior, each authoritative `{ directory, sessionId }` pair gets one disposable Chrome with a temporary profile, with its own cookies, storage, form state, and history. Calls missing either field fail closed instead of reusing another chat's browser. The service still runs all the time (`keepRunning`); only the Chromes are per chat.

- **At most four scopes.** At the limit, the scope unused for longest makes room once it has been idle for a minute. If every scope was active in the last minute, the new chat's action fails with an explanation.
- **Idle expiry.** A chat's Chrome closes after five minutes without agent actions, dock commands, input, or a viewer showing it. That removes its profile and sign-ins.
- **Archived and deleted chats.** Archiving or deleting a chat closes its browser at once. OpenChamber sends only those two events, with no chat content.
- **Crashes.** If Chrome exits unexpectedly, the dock says so and the chat's next action starts a new browser.
- **Errors.** A Chrome that cannot start fails that chat's action with the reason, as before; there is no "Needs setup" message in this mode.
- **Stopping.** Stopping or restarting the service stops every Chrome first and then removes its profiles.
- **Nothing persists.** Downloads go to a temporary store and permission choices live in memory. State survives a live handoff, not idle expiry or a restart.

The first scope becomes visible automatically, and when the visible scope closes, expires, or crashes, the one used most recently takes its place. After that, the dock follows the chat you open in OpenChamber when that chat has a browser, and its session picker, shown once there are two or more, picks any live scope. Agent work in another chat continues in that chat's browser without moving the viewer.

## Downloads

Chrome saves every download into the service's downloads folder: `downloads/` in the data folder with the saved profile, a temporary folder with temporary profiles (`Browser.setDownloadBehavior` on the service's own connection, set again after every reconnect; `src/downloads.js`).

- **In the panel.** The downloads button in the toolbar lists the chat's downloads with progress, and a running one can be cancelled.
- **To your device.** A panel cannot save files to the viewer's device, so **Save to project** copies the file into the chat's project folder `downloads/`, adding ` (1)`, ` (2)` and so on before the extension when the name is taken. Then get it from OpenChamber's Files view with **Download**. That last step is not yet tried on the desktop app or a phone.
- **For the agent.** An action that started a download lists it under `downloadsStarted`, and `browser.snapshot` lists up to 10 recent ones under `downloads`. Each entry has the name, state and bytes received so far; once the download is complete, also the total size and the path on the server (`src/browser-runtime.js`, `agentDownloadNote`).
- **Limits.** Kept for `downloadsMaxAgeDays` and up to `downloadsMaxBytes` in total, checked by an hourly sweep that removes the oldest finished ones first ([Configuration](configuration.md)). An unreadable download list is set aside as `index.json.corrupt-<time>` and the list starts empty. Downloads still running when Chrome or the service stops are marked interrupted.

## Site permissions

Headless Chrome shows no permission prompt: a site asking for location, notifications, camera, microphone or clipboard reading is refused. Clipboard writing is allowed by default. Grants made through the DevTools Protocol last only as long as the connection that set them. So the service keeps the choices (`permissions.json` in the data folder with the saved profile, in memory with temporary profiles; `src/permissions.js`), applies them with `Browser.setPermission`, and applies them again every time it reconnects to Chrome.

- **Setting them.** The site button in the address bar opens the shown site's permissions: notifications, location, camera, microphone, clipboard, each Ask, Allow or Block. A change applies after the page reloads, and the sheet offers **Reload**.
- **Ask** leaves Chrome's default: refused, except clipboard writing, which stays allowed.
- **Origins** are http(s) origins: scheme, host and port, without path, query or fragment.
- **Defaults** per origin come from `permissions` in `config.json`.
- **No prompt row.** The panel does not show "this site wants…": noticing the request would mean wrapping page functions, which sites' bot checks can see. When a page needs a permission, set it from the site button and reload.

## The panel

The dock above the picture holds:
- a session picker and **Open for this chat**;
- page tabs;
- the address field, back, forward, and reload or stop;
- the console problem count;
- the DevTools button;
- a viewport picker with rotation and mobile emulation;
- the native-select mode;
- on touch screens, a keyboard button for typing into the page.

**Narrow panels and phones.** In a panel narrower than 560 px, the address gets a line of its own and the viewport, DevTools, and native-select controls move under it. Under a touch pointer the controls grow to touch size, and the address keeps 16 px text so iOS does not zoom in. The dock asks OpenChamber for the height its rows take, plus the error list while it is open.

**Typing from a phone.** The picture cannot open a phone's keyboard, so under a touch pointer the dock has a keyboard button. Once you hold control (the tap on the page's field takes it), the button opens the keyboard on a hidden field of the dock and types into the page what you type there: text as text, the keyboard's deletions and autocorrections as Backspaces, and line breaks as Enter. It is refused for any other viewer, and handing control back closes it.

**Fields on a phone.** The address and the custom size fields are text fields with the URL and number keyboards, because Chrome on Android ignores `enterkeyhint` on URL and number fields and offers Next instead of Go. The click or tap that focuses the address selects it, as in a browser.

From OpenChamber 2.7.1 the phone shows the panel, with the picture, as a workspace tab, and the Browser inspector under **More** in the sessions list. The manifest opts both in with `panel.mobile` and `page.mobile`; older hosts ignore the keys.

**Who can use the dock.** The viewer holding control can use the dock while other viewers' docks wait. Downloads and site permissions work for anyone who opens the panel; OpenChamber decides who that is. **Paste** needs the viewer in control.

**Stale input is refused.** Page input and the dock's page commands carry the frame they were made on; downloads, site permissions, Allow and Paste do not. One made on a picture of an earlier view (another scope, tab, or DevTools state) is refused instead of landing in the new one.

**Typed addresses.** An address typed without a scheme opens over HTTP when it is an IP address or `localhost`, and over HTTPS otherwise.

- **Tabs and popups.** Links that open a new tab, and `window.open` popups, become page tabs.
  - You can open, switch, and close them; closing a popup returns to the tab that opened it.
  - Titles, loading state, and history update live, and **Stop** interrupts a slow load.
  - Every tab the extension opens gets its own Chrome window, so a background tab keeps painting and the agent can capture it. A tab a page opens from a link shares its opener's window, as in Chrome.
- **Sizes and sharpness.** Pages are sized in CSS pixels and drawn at your display's pixel ratio, rounded to a whole number from 1 to 3 (Chrome takes no other), so text stays sharp on high-density displays without changing the page's layout.
  - **Fit panel** follows the panel.
  - A preset (mobile, tablet, desktop), a custom size, rotation, or mobile emulation fixes the size until someone picks another, and OpenChamber letterboxes it.
  - The picker says when the agent chose the current size.
  - **Without a viewer.** **Fit panel** uses the panel's size only while someone watches: a viewer counts as attached while it waits for a frame or asked for one in the last 15 seconds (`VIEWER_GONE_MS` in `src/browser-manager.js`). Otherwise a chat's new browser starts at desktop size, 1440×900, and an agent action drops a leftover panel size back to desktop, so an agent never gets a phone layout from a narrow panel nobody looks at. When a viewer asks for frames again, its panel size applies again. A size picked by hand or by the agent stays as it is.
  - **Live view frames.** The screencast (`Page.startScreencast`) is capped at the panel's size in device pixels, so a page larger than the panel, or drawn at a ratio rounded up (1.5 to 2), arrives already scaled down to what the panel shows. Pages keep their own pixel ratio. Frames are JPEG at quality 55 for pages and 90 for DevTools; each frame reports its real size, and pointer positions map back to the page per axis (`src/surface.js`).
  - Drawing at the display's ratio needs a Chrome that can emulate its headless screen (`Emulation.updateScreen`); an older one stays at 1x. Pages then see your `devicePixelRatio`, while their `screen` size and layout stay the same.
- **Keyboard and pointer.**
  - Text entry works with Enter, editing and navigation keys, select-all, and AltGr/Option characters.
  - Pages see the `keyCode` your browser computed for your layout.
  - Dragging selects text and moves sliders.
  - Double and triple clicks select a word and a line; the service counts quick presses itself because hosts send no click count.
- **Clipboard.** Ctrl/Cmd+C copies the page selection, including inside open shadow roots and same-origin frames, but never a password field. Pasting types the pasted text. OpenChamber moves focus to its chat box when its window comes back to the front, so the dock's **Paste** button opens a one-line field: Ctrl+V there inserts the text into the page's focused field (`/browser/paste`, `Input.insertText`, at most 64,000 characters, never logged or stored), or says to click the field first when nothing editable has focus.
- **Context menu.** A right click the page does not handle opens a viewer menu drawn inside the page, with Back, Forward, Reload, and Copy. Copy puts the selection on your clipboard. Where OpenChamber cannot write the clipboard (its window must have focus, and some browsers also want a recent click), a notification offers a Copy button instead.

## Chrome DevTools

The `</>` button opens Chrome's own DevTools for the visible tab in place of the picture; pressing it again shows the page.

- **Frontend.** It is the one bundled with the Chrome running the page, so it always matches its protocol. That needs a full Chrome or Chromium build rather than `chrome-headless-shell`.
- **Screencast pane.** DevTools show a live screencast of the page beside their panels, where the element picker and highlights appear and where you can click and type into the page. Hide that pane with DevTools' screencast toggle when the panel is narrow.
- **Look.** DevTools follow OpenChamber's light or dark theme and render at your display's pixel ratio. They draw their own context menus, because headless Chrome shows no native ones.
- **Copying.** What they copy (Copy element, Copy as cURL, a selected node with Cmd/Ctrl+C) goes to your clipboard like the page menu's Copy.
- **One tab at a time.** DevTools inspect one tab at a time and close when another tab comes forward or theirs closes. Closing them, like closing Chrome's, drops their console and network history.
- **No device mode.** The dock's viewport picker owns the page's size.

[Security](security.md) describes how DevTools reach the page.

## Browser inspector and page problems

**Browser inspector**, under **Extension pages** in OpenChamber's sidebar, captures the visible tab's console messages and network requests while it is open:
- up to 300 console rows, 200 requests, and 2 MiB;
- request details, and bodies up to 8,000 characters on demand;
- `[REDACTED]` in place of query parameters, headers, and JSON or form fields with credential-like names;
- a prompt that runs JavaScript in the page.

The dock's error and warning count opens a list of the visible tab's latest 50 errors and warnings under the address bar, growing the dock while it is open. The count and list start over when the page loads a new document.

## Work Status

A chat's **Work Status** panel has a Server Browser section. OpenChamber draws it from what the service reports every five seconds:
- **Chrome**: the memory of every server browser, across all projects, with a chart of the last half hour.
- **One line per browser in the project**:
  - the visible tab's title;
  - a dot: amber while the agent works, the accent color while you hold control, green when idle;
  - the page's error or warning count;
  - its memory, when there is more than one browser;
  - a tooltip with the address, tab count, and chat.
- **Config**: the number of allowed origins, a red dot and "Invalid" when the file in force is broken; the tooltip has its path, load time, the error, and the origins.
- **Last block**: the newest refused origin, when there is one; the tooltip has the reason, resolved address and time.
- **Close**: stops that browser after a second, confirming click, even in the middle of an agent action, which then fails. With temporary profiles its tabs, cookies, and sign-ins go with it; with the saved profile the button reads **Close tabs** and closes only that chat's tabs.

How it behaves:
- **Project, not chat.** OpenChamber tells the section which project the chat is in, not which chat, so the section lists every browser in the project.
- **Memory.** Resident sizes would count the Chromium code that all of Chrome's processes share once per process, about three times the real figure.
  - On macOS the service reads the physical footprint Activity Monitor shows, with `top`. That costs about half a second of CPU, so it samples every 30 seconds, and again when a browser opens or closes.
  - On Linux it reads each process's proportional size from `/proc`, which needs kernel 4.14 or newer.
  - Elsewhere the Chrome line is left out.
- **Lifetimes.** The service runs all the time (`keepRunning`), so reading the section starts nothing. Reading it never keeps a temporary browser alive: those still close after five minutes unused.

## Sidebar marks

From OpenChamber 2.7.1, every chat with a server browser shows a computer icon on its row in the sidebar, "A browser is open for this chat". Clicking it opens that chat and the panel, which brings its browser into view.

- **Lifetime.** The service sets the mark when the chat's browser starts and clears it when the browser closes, expires, or crashes. OpenChamber drops every mark when the service stops, and the browsers stop with it.
- **Approval.** Marks are a capability of their own, "Show marks in the sidebar". So is the handback wait, listed under waking sessions, and the dialog lists the archived and deleted chat events under the service. OpenChamber turns off an extension whose new version asks for a capability until it is approved again, so after updating to the version that adds them, approve it in Settings → Extensions before the agent can use the browser.
- **Where.** VS Code and the phone show no marks. OpenChamber 2.7.0 ignores the manifest key and refuses the service's first call, after which the service stops asking.

## Native select menus

Chrome draws a native `<select>` popup outside the page, where the panel cannot show it. After handing control back, the last toolbar button, "Show native select menus in the shared browser", applies Chromium's `appearance: base-select` for the selected scope, so single-choice selects open inside the page.

- **Lifetime.** It is off by default and does not persist across a service restart.
- **Turning it off** removes only the extension's inspector styles, without reloading the page or clearing form state. Using inspector styles also means page CSP does not need to be bypassed.
- **What it covers.** Only `<select>` without `multiple`, and with no `size` or `size="1"`. Not custom menus such as Radix components.
- **Requirements.** A Chrome that supports `appearance: base-select`. It does not reach shadow roots or out-of-process frames.
- **Side effects.** It can change a site's select rendering: one Bootstrap control grew taller and showed two arrows. That is why the extension never turns it on by itself.
