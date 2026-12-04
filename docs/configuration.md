# Configuration

Configuration lives in one `config.json`. Copy `config.example.json` to start. The service reads the first of these that exists (`src/config.js`, `resolveConfigPath`):

1. **The extension's data folder**, `config.json` in the folder OpenChamber passes as `OPENCHAMBER_SERVICE_DATA_DIR`, normally `<OpenChamber data folder>/guest-data/<extension id>/`. It survives updates and reinstalls of the package and is deleted when the extension is uninstalled. Put your file here.
2. **The extension's installed folder.** Replacing the package removes this file ([Development](development.md)), so it suits folder installs and runs outside OpenChamber.

When neither exists, the service names the data-folder path wherever it mentions the file: the blocked-address page and, with the saved profile, the "Needs setup" message on the extension's page give the path to create. That message holds at most 200 characters (`SERVICE_STATUS_MESSAGE_MAX` in the OpenChamber SDK), so a longer one names "the extension's config.json" instead of the path.

- **Restart after editing.** The file is read once at start; changes apply when the extension restarts. Nothing watches it.
- **Mistakes stop the service.** A file that is not valid JSON or has an invalid value stops it with the reason. The service also reports it as "Needs setup" on the extension's page, best effort, from OpenChamber 2.7.0 (not yet tried in a running OpenChamber).
- **Folder installs.** For a folder installation, clone this repository, configure it, and install its absolute path through OpenChamber's extension settings.

| Key | Default | What it does |
| --- | --- | --- |
| `profile` | `"persistent"` | One shared Chrome with a saved profile, or `"temporary"` for one disposable Chrome per chat |
| `maxTabs` | `20` | Tab limit for the shared Chrome, 1 to 500 |
| `maxUploadBytes` | 52,428,800 (50 MiB) | Largest upload from the viewer's device, all its files together |
| `downloadsMaxAgeDays` | `7` | Days a finished download is kept |
| `downloadsMaxBytes` | 2 GiB | Total size of kept downloads |
| `permissions` | none | Site permissions allowed by default, per origin |
| `allowedOrigins`, `allowedNetworks`, `discoverDevServers` | none, none, `false` | Private and loopback addresses pages may reach |
| `chromePath` | found automatically | Which Chrome or Chromium to run |

## Saved profile and tab limit

By default every chat shares one Chrome with a saved profile, so sign-ins, cookies and site data stay across restarts:

```json
{
  "profile": "persistent",
  "maxTabs": 20
}
```

- **Where it lives.** The profile is `chrome-profile` in the extension's service data folder, which OpenChamber passes as `OPENCHAMBER_SERVICE_DATA_DIR`; `browser-state.json` beside it records which chat owns which tab. Uninstalling the extension deletes both.
- **Lifetime.** When the service stops normally, it closes Chrome before releasing its proxy; the next start opens Chrome again with its tabs. If the service is killed, Chrome keeps running without network access for new requests, and the next start takes it over after verifying it. If Chrome stops, the service starts it again. Tabs come back under the chat that owned them; tabs Chrome does not restore itself, as after a crash, the service reopens by address. Details in [How it works](how-it-works.md).
- **One service per profile.** A second copy of the service on the same data folder leaves Chrome alone and its requests fail with a message saying another instance is running. If an unrelated program holds the saved proxy port, the service fails with a message naming the port.
- **Tabs.** Each chat sees only its own tabs; a popup belongs to the chat of the page that opened it. Tabs no chat owns show under **Browser** in the panel's picker. Archiving or deleting a chat, or **Close tabs** in Work Status, closes only that chat's tabs.
- **Tab limit.** `maxTabs` (1 to 500) counts every tab in the browser. At the limit, a chat's new tab first closes that chat's own least recently used tab that is not shown, not in use, and has no open dialog; if it has none, the new tab is refused. Other chats' tabs and unassigned tabs are never closed for it.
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

HTTPS navigations to a blocked address end in Chrome's own `ERR_TUNNEL_CONNECTION_FAILED`.

## Downloads

Files a page downloads are kept for 7 days and up to 2 GiB together. Change either limit:

```json
{
  "downloadsMaxAgeDays": 3,
  "downloadsMaxBytes": 1073741824
}
```

- **Age.** `downloadsMaxAgeDays` is a positive number of days, fractions allowed. The service checks once an hour (`src/downloads.js`).
- **Size.** `downloadsMaxBytes` is a whole number of bytes. Past it, the oldest finished downloads are removed first; a download that alone would exceed it is cancelled and marked "over the downloads size limit".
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

Uploads from the dock into a page are limited per upload to 100 files and 52,428,800 bytes (50 MiB) together. All uploads waiting in the browser together are limited to 400 files and four times `maxUploadBytes` (`src/upload-limits.js`, `src/uploads.js`). To change the byte limit, set it in bytes:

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
