# Server Browser for OpenChamber

A real Chrome that runs on your OpenChamber server, shared by you and your agents. The agent browses with OpenChamber's `openchamber_web` tool. You watch the same page in a panel, step in when it needs a person (a sign-in, a captcha, a tricky form), and hand it back. Cookies, sign-ins, and form values carry over. You can also open Chrome DevTools on the page.

![The Server Browser panel showing a page and Chrome DevTools side by side](docs/images/panel-devtools.png)

> **Experimental.** It works day to day but is still being checked across platforms. Each [release](https://github.com/Fundryi/openchamber-server-browser/releases) says what changed and what was tested.

## What this fork adds

This is a fork of [JosueGalRe/openchamber-server-browser](https://github.com/JosueGalRe/openchamber-server-browser) that makes the server's Chrome a lasting browser, meant for an always-on server without a display:

- **One saved profile.** One Chrome for every chat, with logins, cookies, site data and saved passwords kept across restarts and reboots. Open tabs come back under the chat that opened them.
- **Always running.** The service starts with OpenChamber and starts Chrome right away; no idle shutdown.
- **Downloads** saved on the server, listed in the panel, and copied into the project with **Save to project**.
- **Uploads** from your device into a page's file field.
- **Site permissions** (location, notifications, camera, microphone, clipboard) set per site from the panel and kept.
- **Windows hosts** too, including an OpenChamber that runs elevated (checked on Windows 11; see [Development](docs/development.md)).
- **Setup problems shown in OpenChamber.** With the saved profile, when Chrome cannot start, **Settings → Extensions → Server Browser** shows "Needs setup" with what to do (OpenChamber 2.7.0 and newer). With temporary profiles the error shows in the agent's action result, as before.
- **Instructions for agents.** A short text, matched to the profile mode, tells agents how to use the browser and when to ask you.

Set `"profile": "temporary"` to get upstream's behavior back: one disposable Chrome per chat, closed after five minutes unused.

| New key | Default | What it does |
| --- | --- | --- |
| `profile` | `"persistent"` | Saved shared profile, or `"temporary"` |
| `maxTabs` | `20` | Tab limit for the shared Chrome |
| `maxUploadBytes` | 52,428,800 (50 MiB) | Largest upload |
| `downloadsMaxAgeDays`, `downloadsMaxBytes` | 7 days, 2 GiB | How long and how much downloads are kept |
| `permissions` | none | Site permissions allowed from the start |

[Configuration](docs/configuration.md) explains each one.

## What you can do

- **Watch the agent work**, live, in the Server Browser panel.
- **Take over at any moment** by clicking or typing in the page. The agent waits until you hand control back, and from OpenChamber 2.7.1 it can ask you for a sign-in and be woken when you hand the browser back.
- **Browse yourself** with tabs, an address bar, back, forward, reload, and phone, tablet, or desktop sizes.
- **Debug with Chrome DevTools**: Elements, Console, Network, and the rest, for the page you are looking at.
- **Keep chats apart**: every chat gets its own tabs in the shared browser, or with `"profile": "temporary"` its own browser with its own cookies and sign-ins.
- **Check on the browsers from Work Status**: what each one is doing, its errors, how much memory Chrome takes, and a button to close one. A chat's browser also closes when you archive or delete the chat.
- **Use it from your phone** in OpenChamber's mobile app or a phone's browser. This needs OpenChamber 2.7.1 or newer.
- **See which chats have a browser** from a mark on their row in the sidebar; clicking it opens that chat with its browser. This needs OpenChamber 2.7.1 or newer, on web and desktop.

## Requirements

- OpenChamber 2.7.0 or newer.
- Google Chrome or Chromium installed on the machine where OpenChamber runs. That is the server, which is your own computer only if OpenChamber runs there.

## Install

1. In OpenChamber, open **Settings → Extensions** and install from `https://github.com/Fundryi/openchamber-server-browser`, or install the ZIP from a [release](https://github.com/Fundryi/openchamber-server-browser/releases).
2. Approve its service. It is what starts Chrome on the server.
3. Under **Settings → General → OpenChamber Tools → Browser provider**, select **Server Browser**.
4. In a chat, ask the agent to open a page. Then open **Server Browser** from the panel rail.

To update, use **Update** in Settings → Extensions when a new version is offered. A `config.json` in the extension's data folder survives updates; one in the installed folder is removed, so move it first (see [Configuration](docs/configuration.md)). The release notes say whether you need to approve the service again.

## Using it

### Let the agent browse

Ask in a chat, for example "Open https://example.com and tell me what it says." The agent uses `openchamber_web`, and the page appears in the Server Browser panel. To start the browser yourself, open the panel and click **Open for this chat**.

### Take over and hand back

- **Taking over.** Click, type, scroll, or paste in the page and you have control; that first click also reaches the page.
- **While you hold control**, the agent's browser actions wait. Click **Hand back to agent** when you are done.
- **Copy and paste.** Copy with Cmd/Ctrl+C or by right-clicking and choosing Copy. Double-click selects a word and triple-click a line. Paste works as usual.

### Inspect with Chrome DevTools

Click the `</>` button in the toolbar. You get the page on the left and DevTools on the right. Clicking and highlighting work on both sides. Click `</>` again to go back to the page. When the panel is narrow, maximize it, or hide the page pane from DevTools' own toolbar.

For a quick look instead, the error count inside the address bar lists the page's errors and warnings. **Browser inspector**, under **Extension pages** in the sidebar, shows the console and network requests.

### On your phone

Server Browser is a tab of the workspace panel, next to Work status, Git, and Files. **Settings → General → Workspace panel tabs** orders or hides it. Tap the page to take control. To type into the page, tap its field, then the keyboard button in the toolbar. **Browser inspector** is under **More** in the sessions list.

### Open a local development server

Local and private addresses, such as `localhost:3000` or a machine on your private network, are blocked by default. To allow yours, create a `config.json` in the extension's data folder; the blocked-address page shows its exact path:

```json
{
  "allowedOrigins": ["http://localhost:3000"]
}
```

Or add `"discoverDevServers": true` to allow any development server running on the server. Restart the extension after editing the file. [Configuration](docs/configuration.md) covers the other options and what each one allows.

## Run it on a server

1. **Chrome.** Install Google Chrome stable from Google's package (on Debian or Ubuntu, `google-chrome-stable_current_amd64.deb` from https://www.google.com/chrome/), not a snap or a test build. Google ships Chrome for x86-64 Linux only; on other machines use Chromium and set `chromePath`.
2. **Fonts.** Install at least `fonts-liberation`, plus Noto fonts with color emoji and CJK for real sites; without them pages render with the wrong metrics.
3. **Sandbox.** Leave Chrome's sandbox on. Containers need user namespaces allowed; if Chrome exits at startup, the extension's page in **Settings → Extensions** says so.
4. **Install** the extension as above, approve its service, select **Server Browser** as the browser provider, and turn the Browser switch on.
5. **Log in once** in the panel to the sites the agents need. The logins stay.

How it runs there:

- **It stays on.** The service runs while OpenChamber runs and starts Chrome with it, so nothing waits for a first request. Under systemd, Chrome belongs to OpenChamber's unit, so stopping or restarting OpenChamber stops Chrome too. In a test under a systemd user unit (WSL), it stopped cleanly and the next start brought its tabs back.
- **The profile** is `chrome-profile/` in the extension's data folder, `<OpenChamber data folder>/guest-data/<extension id>/`, next to `downloads/`, `permissions.json` and your `config.json`. **Uninstalling the extension deletes all of it**, logins included. Updates keep it.
- **Memory.** Not measured yet for a server; Work Status shows Chrome's memory.

## Troubleshooting

| You see | What to do |
| --- | --- |
| A page saying the address is blocked | Allow it in `config.json` as above, then restart the extension. |
| The agent says the user controls the browser | You took control by clicking in the page. Click **Hand back to agent**. |
| The agent's `browser.tabs.open` or another `browser.*` tool fails with `browser.disconnected` | Those are OpenCode's own browser tools. Ask the agent to use `openchamber_web`. |
| The panel asks you to open the chat's browser, and the toolbar is greyed out | This chat has no browser yet. Click **Open for this chat** or ask the agent to open a page. |
| **Settings → Extensions → Server Browser** shows "Needs setup" about Chrome (saved profile) | Install Google Chrome, or add `"chromePath": "/path/to/chrome"` to the `config.json` the message names, then restart the extension. |
| A dropdown (`<select>`) does not open | Chrome draws those menus outside the page. Turn on the last toolbar button, "Show native select menus". |
| Copy shows a notification instead of copying | Click its **Copy** button. Your browser did not let OpenChamber write the clipboard directly. |

## Good to know

- **All chats share one browser** with the saved profile, the default. A login made for one chat works in every chat, for every agent on this OpenChamber. Each chat still sees only its own tabs.
- **The browser keeps running.** A normal stop of the service closes Chrome first, and the next start brings its tabs back. On Windows, OpenChamber's stop ended the service at once in our tests, so Chrome kept running and the next start took it over.
- **The browser runs on the server.** So `localhost` means the server, not your laptop.
- **Everyone with the panel sees the same browser.** It is not a privacy barrier between people sharing one OpenChamber.
- **Sites see regular Chrome.** That is what lets Google sign-in work, and it also means sites cannot tell that an agent may be driving.

## More

- [How it works](docs/how-it-works.md): agent actions, tabs, sizes, DevTools, and lifetimes in detail.
- [Configuration](docs/configuration.md): allowing local servers and networks, discovery, and a custom Chrome.
- [Security](docs/security.md): what the extension isolates and what it trusts.
- [Parity and roadmap](docs/parity.md): how this compares with the original Server Browser in [OpenChamber PR #3425](https://github.com/openchamber/openchamber/pull/3425), and what remains.
- [Development](docs/development.md): building, testing, releasing, and what has been validated.

## License

Adapted from OpenChamber under the MIT license. See [LICENSE](LICENSE), [NOTICE](NOTICE), and [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).
