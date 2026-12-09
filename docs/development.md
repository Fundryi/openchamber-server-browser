# Development

## Setup

Development uses Node.js 22 or newer and Bun for installing locked dependencies. Chrome or Chromium 109 or newer must be installed for the real-browser tests. To try changes in OpenChamber, install this repository's absolute path through the extension settings: a folder installation restarts the service when its bundle changes.

```sh
bun install --frozen-lockfile
bun run build
bun run test
bun run check
bun run package
```

| Command | What it does |
| --- | --- |
| `bun run build` | Bundles `src/` with esbuild into `service/main.js`, `panel/main.js`, and `panel/inspector.js`. |
| `bun run test` | Runs the suite. Chrome-dependent tests report a skip when Chrome is unavailable, and the listener test runs only on Linux. |
| `bun run check` | Checks the service bundle's syntax. |
| `bun run package` | Writes the installable package to `artifacts/openchamber-server-browser-<version>.zip`. |

The bundles are committed, because Git installations use them as they are. Rebuild them after changing source files. A clean build must reproduce the committed bundles byte for byte.

## Layout

| Path | Contents |
| --- | --- |
| `src/main.js` | Service entry: configuration, manager, HTTP server |
| `src/service.js` | HTTP routes: browser provider, dock, surface, inspector |
| `src/browser-manager.js` | Scopes, the visible selection, control, view fencing |
| `src/browser-runtime.js` | One scope's Chrome: tabs, viewports, pixel ratio, commands |
| `src/surface.js` | Screencast frames and viewer input |
| `src/browser-actions.js` | The agent's `browser.*` actions |
| `src/chrome-process.js` | Launching Chrome: executable, profile, User-Agent |
| `src/shared-browser.js`, `src/persistent-chrome.js` | The saved-profile Chrome: start, adoption, proxy port, restore, graceful stop |
| `src/downloads.js`, `src/uploads.js`, `src/permissions.js` | Downloads, uploads from the viewer, site permissions |
| `src/setup-notice.js`, `src/agent-instructions.js` | The "Needs setup" message on the extension's page, the text agents read |
| `src/context-menu.js` | The viewer menu drawn inside pages |
| `src/devtools.js` | The DevTools relay and frontend target |
| `src/devtools-policy.js` | What DevTools may send and receive |
| `src/policy-proxy.js`, `src/config.js`, `src/dev-servers.js` | Egress policy, configuration, development-server discovery |
| `src/config-watch.js` | Watching `config.json` and applying changes live |
| `src/chrome-upgrade.js` | Noticing a Chrome upgrade on disk and when it has finished |
| `src/status-file.js`, `src/service-log.js` | `status.json` and `service.log` in the data folder |
| `src/panel.js` | The dock (`panel/index.html`) |
| `src/inspector-page.js`, `src/inspector.js` | The Browser inspector page and its capture |
| `src/status-section.js` | The Work Status section: its rows, Chrome's memory, and Close |
| `src/session-marks.js` | The sidebar mark on each chat with a browser |
| `src/handback-wait.js` | The `server-browser/handback` wait |

## Validation

The automated suite runs real Chrome where it can.

| Covers | Checks |
| --- | --- |
| The service | Authentication and protocol validation, private-address policy, origin grants and discovery, and cancellation. |
| Browser actions and shared input | Every action and shared input against real pages: keyboard layouts, dragging, multi-click selection, trusted and covered clicks, page dialogs, copying, the viewer menu, tabs and popups, loading state, viewports at the viewer's pixel ratio, and crash recovery. |
| Scopes and guards | Temporary-profile cleanup, scope isolation, fail-closed unknown context, stale-frame and generation guards, and the scope bound. |
| Saved profile | Logins and tabs kept across service and Chrome restarts, adoption, a second service stopping on the taken proxy port, the tab limit, downloads and permission choices kept across restarts, and uploads from the viewer. |
| Inspection | The inspector, and DevTools through their relay and policy. |

Each [release](https://github.com/Fundryi/openchamber-server-browser/releases) records the automated and manual checks behind it. Those include the hosts, platforms, and Chrome versions used, and what was not run.

**Runs so far** (each a manual run on one setup, not a guarantee):
- Upstream, with temporary profiles: Linux and macOS web hosts, and the macOS desktop app.
- This fork, Windows 11 host running elevated, as the OpenChamber desktop app can: the full suite, after which no test Chrome was left running, and an isolated OpenChamber web host with the saved profile (keepRunning install, adoption after the host killed the service, downloads with **Save to project**, uploads from the panel, permission choices kept across a host restart).
- This fork, Linux under systemd units in WSL: the `KillMode` comparison below, and a Chrome reinstall under a running browser that the service detected and restarted with the tabs back.
- This fork on an x86-64 Ubuntu server with Google Chrome (the memory figure in the README; the release notes from 0.14.0 on list the checks).
- Upstream: the OpenChamber Android app on a Pixel 9 Pro XL, and the mobile web UI with touch emulation.

**Never run:**
- The Windows desktop app as host, Safari and Firefox as hosts, private relay, iOS, and tablets.
- This fork on a phone or in the desktop app; the file picker in the desktop and phone apps; downloading a saved file from the Files view.

No cross-platform or long-running stability claim is made.

For manual checks, use an isolated OpenChamber host with its own data directory, rather than a host you use day to day. From an OpenChamber checkout, after `bun run build:web`, run `HOME=<dir> OPENCHAMBER_DATA_DIR=<dir>/data node packages/web/bin/cli.js serve --port <port> --foreground` in `packages/web`, then install the ZIP with `curl --data-binary @<zip> -H 'content-type: application/octet-stream' 'http://127.0.0.1:<port>/api/guests/upload?replace=true'`.
- Replacing the package asks for approval again and removes a `config.json` in the installed folder. One in the extension's data folder (`<data dir>/guest-data/<extension id>/config.json`) stays.
- Disabling the extension sets the browser provider back to the built-in browser.

**Every request must answer within OpenChamber's timeout,** which is 20 seconds, and less for the picture's requests. On a timeout OpenChamber marks the service failed and starts a new one, which closes every browser. A page with an open dialog runs no script and takes no new size, so a request that waits on it must return or fail first.

### Chrome shutdown under systemd

Chrome runs in the cgroup of OpenChamber's unit. With systemd's default `KillMode=control-group`, a stop sends `SIGTERM` to every process in the unit at once, so Chrome can exit by itself before the service closes it with `Browser.close`. With `KillMode=mixed`, only OpenChamber gets `SIGTERM`; it stops its extension services (`SIGTERM`, up to 5 seconds, then `SIGKILL`; [OpenChamber `service.ts`](https://github.com/openchamber/openchamber/blob/ba5983ddcd71f3fd67da487b8e396ce298e3c55f/packages/web/server/lib/guests/service.ts#L299-L320)), and this service closes Chrome first.

Both setups ran on Ubuntu 26.04 in WSL with Chrome 158, `KillSignal=SIGTERM`, `TimeoutStopSec=90` and `Restart=always`. Results of these runs, not guarantees:

| Setup | Mode | Runs | Stop time | `SIGKILL` | Chrome's `exit_type` | Tabs back | Cookies kept |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Service as the unit's main process | `control-group` | 8 | 63 to 70 ms | No | `SessionEnded` | Yes, by Chrome's restore | The test cookie was lost every time |
| Service as the unit's main process | `mixed` | 5 | 112 to 114 ms | No | `Normal` | Yes | Yes |
| OpenChamber 2.8.3 canary as the unit's main process, Server Browser 0.12.0 installed | `control-group` | 3 | 45 to 67 ms | No | `SessionEnded` | Yes, by Chrome's restore | Cookies set 90 s before the stop kept; one set 3 s before lost every time |
| Same | `mixed` | 3 | 163 to 177 ms | No | `Normal` | Yes | All, including the one set 3 s before |

With `control-group` the service never reached `Browser.close`; with `mixed` it did every time. A separate hard kill left `Crashed`, and the service reopened the tabs by address; a cookie written earlier was kept.

**Recommendation:** run OpenChamber's unit with `KillMode=mixed` (see the README's [Run it on a server](../README.md#run-it-on-a-server)). It costs about a tenth of a second per stop.

## Releases

Releases are experimental pre-releases.

1. **Feature commits**, each with its rebuilt bundles and a green suite.
2. **Docs update.**
3. A commit that bumps `package.json` to the new version.
4. **Tag.** A signed annotated tag `vX.Y.Z` with the message "Server Browser X.Y.Z experimental release".
5. **GitHub pre-release.** Its notes cover what changed, how to update, known limitations, and validation. It has the ZIP from `bun run package` attached, with its SHA-256 in the notes.

Git installations offer the update once `package.json` on the default branch has a newer version.
