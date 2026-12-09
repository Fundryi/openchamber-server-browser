# Configuration

Configuration lives in one `config.json`. Copy `config.example.json` to start. The service reads the first of these that exists (`src/config.js`, `resolveConfigPath`):

1. **The extension's data folder**, `config.json` in the folder OpenChamber passes as `OPENCHAMBER_SERVICE_DATA_DIR`, normally `<OpenChamber data folder>/guest-data/<extension id>/`. It survives updates and reinstalls of the package and is deleted when the extension is uninstalled. Put your file here.
2. **The extension's installed folder.** Replacing the package removes this file ([Development](development.md)), so it suits folder installs and runs outside OpenChamber.

When neither exists, the service names the data-folder path wherever it mentions the file: the blocked-address page and, with the saved profile, the "Needs setup" message on the extension's page give the path to create. That message holds at most 200 characters (`SERVICE_STATUS_MESSAGE_MAX` in the OpenChamber SDK), so a longer one names "the extension's config.json" instead of the path.

- **Changes apply live.** The service watches the file; most keys take effect within about 2 seconds without a restart. See [Changing the file](#changing-the-file).
- **Mistakes do not stop the service.** A broken file is refused and the last good configuration stays in force. See [A broken file](#a-broken-file).
- **Before installing.** You can create `<OpenChamber data folder>/guest-data/server-browser/config.json` before you install the extension. The install keeps it, and the first start already uses it. See [Configure before installing](#configure-before-installing).
- **Folder installs.** For a folder installation, clone this repository, configure it, and install its absolute path through OpenChamber's extension settings.

| Key | Default | What it does |
| --- | --- | --- |
| `profile` | `"persistent"` | One shared Chrome with a saved profile, or `"temporary"` for one disposable Chrome per chat |
| `profileDir` | `<data folder>/chrome-profile` | Where the saved profile lives; an absolute path or one starting with `~` |
| `maxTabs` | none | Optional tab limit for the shared Chrome, 1 to 500 |
| `idleFreezeMinutes` | `60` | Minutes unused before a tab is frozen; `0` to 10,080, `0` turns it off |
| `idleCloseHours` | `24` | Hours unused before a tab is closed and remembered; `0` to 8,760, fractions allowed, `0` turns it off |
| `maxUploadBytes` | 52,428,800 (50 MiB) | Largest upload from the viewer's device, all its files together |
| `downloadsMaxAgeDays` | `7` | Days a finished download is kept |
| `downloadsMaxBytes` | 2 GiB | Total size of kept downloads |
| `permissions` | none | Site permissions allowed by default, per origin |
| `allowedOrigins`, `allowedNetworks`, `discoverDevServers` | none, none, `false` | Private and loopback addresses pages may reach |
| `chromePath` | found automatically | Which Chrome or Chromium to run. On macOS a path inside `Google Chrome.app` is refused, and only Chrome for Testing or Chromium is found automatically |

## Changing the file

The service checks both possible files once a second and reloads 300 ms after a change (`POLL_MS`, `DEBOUNCE_MS` in `src/config-watch.js`), so an edit takes effect within about 2 seconds. Editors and tools that save by writing a new file and renaming it over the old one are picked up too. A `config.json` that appears in the data folder later takes over from the installed folder's file.

| Key | When a change applies |
| --- | --- |
| `allowedOrigins`, `allowedNetworks`, `discoverDevServers` | At once, for every chat, Chrome keeps running. With the saved profile, open connections to a site no longer allowed are cut (`policyChanged` in `src/policy-proxy.js`) |
| `maxUploadBytes` | At once, for every chat |
| `downloadsMaxAgeDays`, `downloadsMaxBytes`, `permissions` | At once with the saved profile. With temporary profiles, a chat browser already open keeps the old values and new ones get the new values |
| `maxTabs`, `idleFreezeMinutes`, `idleCloseHours` | At once (saved profile only); the idle times count at the next check, at most a minute later |
| `chromePath` | Saved profile: the service restarts Chrome in a controlled way, as after a Chrome upgrade, and the tabs come back. Temporary profiles: chat browsers started after the change |
| `profile`, `profileDir` | Only after the extension restarts. Until then, **Settings → Extensions → Server Browser** shows "Restart the extension to use the profile settings in `<path>`." and `status.json` lists the key under `config.restartNeeded` |

`src/main.js` (`watcher.subscribe`) applies the changes; `src/shared-browser.js` (`setChromePath`, `setMaxTabs`, `setIdle`) handles the saved-profile keys. `service.log` gets a line `config: reloaded <path> (...)` for every applied change.

## A broken file

A file that is not valid JSON or has an invalid value is refused (`src/config-watch.js`, `load`):

- **While running.** The last good configuration stays in force. `service.log` gets `config: refused <path>: <reason>; keeping the last good config` once per distinct reason, and the extension's page shows "Needs setup" with "Fix `<path>`: ..." (OpenChamber 2.7.0 and newer, best effort). Fixing the file clears it.
- **At startup.** With no last good configuration, the service runs on the built-in defaults, which allow no private address, and shows the same "Needs setup" message.
- **Order.** When both the file and Chrome have a problem, the page shows the file's problem first (`src/main.js`, `syncNotice`).

`status.json` in the data folder also shows it: `config.valid`, `config.error`, and the path in use ([How it works](how-it-works.md#status-file-and-log)).

## Configure before installing

A `config.json` created before the extension is installed is kept and used on the first start, so the first start already has your allowlist. The folder is `<OpenChamber data folder>/guest-data/server-browser/`: OpenChamber names it after the panel id in `package.json` (`openchamber.contributes.panel.id`), not after the package name, and only creates it when it is missing. Checked in OpenChamber's source and with a ZIP install on an isolated Windows host running OpenChamber 2.8.3 canary and Server Browser 0.12.0; a Git install was checked in source only.

```sh
mkdir -p ~/.config/openchamber/guest-data/server-browser
cat > ~/.config/openchamber/guest-data/server-browser/config.json <<'EOF'
{
  "allowedOrigins": ["http://127.0.0.1:3000"]
}
EOF
```

The path above is OpenChamber's default data folder on Linux when `OPENCHAMBER_DATA_DIR` is not set; use yours if it differs.

## Saved profile, idle tabs and tab limit

By default every chat shares one Chrome with a saved profile, so sign-ins, cookies and site data stay across restarts:

```json
{
  "profile": "persistent",
  "idleFreezeMinutes": 60,
  "idleCloseHours": 24
}
```

- **Where it lives.** The profile is `chrome-profile` in the extension's service data folder, which OpenChamber passes as `OPENCHAMBER_SERVICE_DATA_DIR`; `browser-state.json` beside it records which chat owns which tab. Uninstalling the extension deletes both, unless the profile lives elsewhere (below).
- **Keeping logins across an uninstall.** Set `profileDir` to a folder outside the data folder, such as `"~/.local/share/server-browser-profile"` (`src/config.js`, `parseProfileDir`; `src/shared-browser.js:185`). Chrome then runs with `--user-data-dir` there, and uninstalling leaves it alone. The data folder still holds `config.json`, site permission choices (`permissions.json`), downloads, `status.json`, `service.log` and the tab list (`browser-state.json`); uninstalling deletes those. Reinstalled with the same `profileDir`, the extension starts with the old logins, and its tabs come back only as far as Chrome restores them itself. The service never moves a profile. To move an existing one:
  1. Stop the extension (uninstall is not needed; disable it, or stop OpenChamber).
  2. Move `<data folder>/chrome-profile` to the new place, for example `mv ~/.config/openchamber/guest-data/server-browser/chrome-profile ~/.local/share/server-browser-profile`.
  3. Set `"profileDir"` in `config.json` to that path.
  4. Start the extension.
- **Lifetime.** When the service stops normally, it closes Chrome before releasing its proxy; the next start opens Chrome again with its tabs. If the service is killed, Chrome keeps running without network access for new requests, and the next start takes it over after verifying it. If Chrome stops, the service starts it again. Tabs come back under the chat that owned them; tabs Chrome does not restore itself, as after a crash, the service reopens by address. Details in [How it works](how-it-works.md).
- **One service per profile.** OpenChamber runs one service per extension and starts the next only after the old one exited. The service listens on the proxy port saved in the data folder; if that port is still taken after 5 seconds (`PORT_RETRY_MS` in `src/shared-browser.js`), it stops with an error naming the port and leaves Chrome, the profile and its state alone.
- **Tabs.** Each chat sees only its own tabs; a popup belongs to the chat of the page that opened it. Tabs no chat owns show under **Browser** in the panel's picker. Archiving or deleting a chat, or **Close tabs** in Work Status, closes only that chat's tabs.
- **Idle tabs.** A chat's tab nobody used for `idleFreezeMinutes` is frozen: its page keeps everything (typed text, scroll, in-page state) but runs no code until it is used again, and wakes before any agent action on it or when the panel shows it. A tab unused for `idleCloseHours` is closed and remembered with its address; when its chat next uses the browser, or a panel opens on that chat or switches to it, it opens again from that address under a new tab id, signed in but without unsaved input. A tab is used when an agent acts on it, when the panel shows it, and when someone types or clicks in it. Never frozen or closed for being idle: the tab an attached panel shows, a tab an agent is working in, the tab the person controls, and a tab with an open dialog or file chooser. Tabs no chat owns are left alone. Remembered tabs are dropped when their chat is archived or deleted, on **Close tabs** in Work Status, and after 30 days. See [How it works](how-it-works.md#idle-tabs).
- **Tab limit.** There is none unless `maxTabs` is set. `maxTabs` (1 to 500) counts every tab in the browser. At the limit, a chat's new tab first closes that chat's own least recently used tab that is not shown, not in use, and has no open dialog; if it has none, the new tab is refused. Other chats' tabs and unassigned tabs are never closed for it.
- **Temporary mode.** `"profile": "temporary"` gives each chat one disposable Chrome, removed when the chat's browser closes or after five minutes unused, as upstream does. Downloads then go to a temporary store and permission choices stay in memory; the service still runs all the time.

## Local development servers

Private and loopback destinations are blocked unless you allow them. List the exact origins you need:

```json
{
  "allowedOrigins": [
    "http://127.0.0.1:3000",
    "http://localhost:3000"
  ]
}
```

Origin grants work as follows:
- They distinguish HTTP from HTTPS and include WebSocket traffic on the same host and port.
- They match the host name in the address, not what it resolves to. A domain that resolves or rebinds to a granted address cannot reach it, and an alias such as `myapp.test` needs its own entry.
- `localhost` also uses the grants for `127.0.0.1` and `[::1]`, because the service resolves it itself.
- A page that loads assets from, or calls, another private origin needs that origin allowed too.

`localhost` means the machine running the extension, so an SSH-forwarded port must be reachable there.

## Private networks

For several machines or many ports, list a private IPv4 block in `allowedNetworks` with the ports it may use:

```json
{
  "allowedNetworks": [
    { "cidr": "PRIVATE_NETWORK/24", "ports": [3000, "5173-5199", 8080] }
  ]
}
```

- Replace `PRIVATE_NETWORK` with your network's base address, for example one inside `10.0.0.0/8`. Documentation ranges such as `192.0.2.0/24` are refused, because only private and loopback blocks are allowed.
- Ports are required, and a `"first-last"` string covers a range.
- A block applies to HTTP, HTTPS, and WebSocket traffic.
- A block must be private or loopback, and no broader than /8.

A block matches the address a name resolves to. So it also allows any domain that resolves into it on a listed port, including one a page rebinds there. Keep blocks and port lists narrow, and list loopback servers in `allowedOrigins` rather than as a loopback block.

## Discovering development servers

To reach development servers without listing them, set `"discoverDevServers": true`. The service then allows loopback ports with a live listener, over IPv4 and IPv6. It checks again at most every three seconds, so a server that stops loses access.

- **Platforms.** Discovery needs Linux, which uses `lsof` when installed and `/proc` otherwise, or macOS with `lsof`. On other systems it allows nothing.
- **Names.** `localhost` uses whichever loopback family the server listens on. Discovery grants only `127.0.0.1`, `[::1]`, and `localhost`, so another name that resolves to loopback stays blocked.
- **Never granted.** Ports held by OpenChamber itself, by its other child processes such as OpenCode and other extension services, or by this extension and its Chrome. Discovery allows nothing when it cannot tell which process owns a port.
- **Always skipped.** SSH, DNS, SMB, printing, common database ports, and the Node.js inspector port.
- **Everything else becomes reachable.** Every other loopback listener on the machine can be reached from pages in the shared browser, including databases on other ports, a second OpenChamber or OpenCode, and other browsers' debugging ports. Keep discovery off where that matters.

## Addresses that stay blocked

Link-local, cloud metadata, CGNAT, IPv6 transition, and reserved ranges stay blocked even when listed.

A blocked plain-HTTP address opens a page that:
- names the origin;
- gives the path of `config.json` and the entry to add;
- for a loopback address, says whether discovery is off or found no eligible server.

HTTPS goes through a tunnel, where the proxy cannot show a page, so Chrome shows its own error. The agent and the panel still get a plain message instead (`blockedMessage` in `src/policy-proxy.js`):

```text
blocked: https://app.internal.example is a private address (192.0.2.10). Add "https://app.internal.example" to allowedOrigins in <path of config.json>.
```

- **The address** in brackets is where the name resolved to, so you see where it points before you allow it.
- **For the agent.** A `browser.open` or navigation that fails this way returns that text as its error, starting with `blocked:`. A tab the failed `browser.open` created is closed, and the error ends with "The tab this open created was closed."
- **In the panel.** For an address typed in the address bar, the same text shows as a row under it and clears on the next successful navigation of that tab. A link clicked or a reload inside the page shows Chrome's own error page.
- **The reason** reads `private address` or `loopback address`.

To allow the site, press **Allow** on the row in the panel: it adds the origin to `allowedOrigins` in the `config.json` in force (or creates the data-folder file), keeps every other key, and opens the page again. If that file is not valid JSON or fails the checks, Allow refuses and changes nothing. Agents cannot press it. Or add the origin from the message to `allowedOrigins` by hand and save; it applies within about 2 seconds, then open the page again.

## Downloads

Files a page downloads are kept for 7 days and up to 2 GiB together. Change either limit:

```json
{
  "downloadsMaxAgeDays": 3,
  "downloadsMaxBytes": 1073741824
}
```

- **Age.** `downloadsMaxAgeDays` is a positive number of days, fractions allowed. The service checks once an hour (`src/downloads.js`).
- **Size.** `downloadsMaxBytes` is a whole number of bytes. Past it, the hourly sweep removes the oldest finished downloads first.
- **Where.** `downloads/` in the extension's data folder for the saved profile; a temporary folder in temporary mode.

## Site permissions

Each site's permissions are set from the site button in the panel's address bar, and the choice is kept. To allow some from the start, list them per origin:

```json
{
  "permissions": {
    "https://maps.example": ["geolocation"],
    "http://localhost:3000": ["clipboard", "notifications"]
  }
}
```

- **Names.** `notifications`, `geolocation`, `camera`, `microphone`, `clipboard` (`src/permissions.js`).
- **Origins.** An http(s) origin: scheme, host and port, without path, query, fragment or credentials.
- **Precedence.** A listed permission starts as Allow. A choice made in the panel replaces it and is kept, including setting it back to Ask.

## Uploads

Uploads from the dock into a page are limited per upload to 100 files and 52,428,800 bytes (50 MiB) together (`src/upload-limits.js`, `src/uploads.js`). To change the byte limit, set it in bytes:

```json
{
  "maxUploadBytes": 104857600
}
```

## Chrome

The service looks for Chrome or Chromium 109 or newer in standard locations. If it finds none, or picks the wrong one, set the path:

```json
{
  "chromePath": "/absolute/path/to/chromium"
}
```

Use a full Chrome or Chromium build. `chrome-headless-shell` lacks the DevTools frontend.

With the saved profile, when Chrome cannot start (none found, a wrong `chromePath`, a version below 109, or Chrome exiting at startup), the extension's page in **Settings → Extensions** shows "Needs setup" with what to do and this file's path, until Chrome starts (`src/setup-notice.js`; OpenChamber 2.7.0 and newer, best effort). With temporary profiles the error fails the chat's browser action instead, as before.
