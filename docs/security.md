# Security

What the extension isolates, what it trusts, and how Chrome DevTools reach a page.

## The service

The service uses OpenChamber's authenticated loopback protocol.

- **It runs as the host user.** The host's service approval and declared executable names describe intent; they are not an operating-system sandbox.
- **Egress policy.** Every scope's browser traffic goes through the service's egress policy (see [Configuration](configuration.md)).
- **Local-origin grants** belong to the installation, not to a project or chat. They apply until `config.json` changes; the service applies a change within about 2 seconds, and a broken file leaves the last good grants in force.

## The shared profile

With the saved profile, the default, every chat and every viewer uses one Chrome and one profile (`src/shared-browser.js`).

- **All chats share logins.** A site you signed in to for one chat is signed in for every chat and every agent on this OpenChamber. Sign in only to accounts every agent here may use.
- **Tabs are per chat, data is not.** An agent sees and acts on only its chat's tabs, but cookies, storage and saved passwords belong to the whole profile.
- **DevTools act on the shared profile.** Cookie and storage panels show and change the whole profile's data, for every chat.
- **On disk.** The profile, downloads, uploads waiting to be set on a page and permission choices sit in the extension's data folder, readable by the user OpenChamber runs as. Saved passwords use Chrome's basic store (`--password-store=basic`), not the system keyring. Uninstalling the extension deletes the folder.
- **No new requests while no service runs.** Chrome reaches the network only through the service's proxy on a fixed loopback port. On a normal stop the service closes Chrome before it releases the proxy, and reports a failure if it cannot confirm that Chrome exited. A Chrome that outlives the service cannot get new requests out until a service runs again, but pages already loaded, cached content and local pages can still show. The proxy is not a full egress guarantee (WebRTC UDP is limited by `--webrtc-ip-handling-policy`); a host or container firewall stays the real boundary.

## Downloads and uploads

- **Downloads** go only to `downloads/` in the data folder with the saved profile, or a temporary folder with temporary profiles, removed after `downloadsMaxAgeDays` or past `downloadsMaxBytes` ([Configuration](configuration.md)). **Save to project** copies a file into the chat's project folder `downloads/`, with a numbered name when the name is taken, from the panel only, not from an agent action.
- **Uploads** come only from the viewer in control, through the panel's file picker, into `uploads/` in the data folder. Each upload holds at most 100 files and `maxUploadBytes` (default 52,428,800 bytes). Files are deleted when the tab loads another document or closes, after one hour, or when the service stops, and a new start removes leftovers.
- **Agents** cannot upload files (OpenChamber refuses `browser.upload` for providers) and cannot change site permissions; they get download names, sizes and server paths in their action results.

## Scopes and viewers

With temporary profiles, each project/chat pair gets its own Chrome process and temporary profile. In both modes, agent calls without both fields fail closed instead of reusing another chat's browser or tabs.

The visible scope is one selection shared by every viewer. It is a convenience view, not an authorization boundary between mutually untrusted viewers. Only the viewer holding control can use the dock, and input or a dock command made on a picture of an earlier view is refused. Downloads (Save to project, Remove, Cancel) and site permissions are not tied to control: anyone who can open the panel can use them, and OpenChamber decides who that is. **Allow** on a blocked row adds that tab's blocked origin to `config.json` and reloads the tab, which needs the browser idle or the viewer in control; agents have no route to it. Typing from the dock's keyboard button and **Paste** are narrower still: they need that viewer to hold control, since the text lands wherever the page's focus is. Work Status's **Close** is different: anyone who can see the section can stop a project's browser after a confirming second click, even while another viewer holds control.

## Chrome DevTools

DevTools never get raw access to Chrome. The frontend runs in a browser context of its own and reaches the inspected tab only through a relay in the service.

**The relay:**
- listens on a random loopback port;
- accepts only the frontend's `devtools://devtools` origin, with a 32-byte token that is new each time DevTools open;
- caps messages and buffering at 64 MiB.

**The relay's policy:**
- **Passes:** the page's own protocol domains and the targets the page owns.
- **Refuses:**
  - the `Browser` domain, other targets, and stream handles it did not hand out;
  - downloads, file uploads and drops from the server's disk, and device-metrics overrides.
- **Drops the connection:** on navigation to anything but http(s) or `about:blank`.
- **Binds:** cookie commands to the scope's context.

**The frontend itself:**
- its own traffic goes through the scope's egress policy, apart from the relay port;
- pages it tries to open are closed;
- what it copies goes to the service, which hands it to the viewer's clipboard instead of the server's.

## Development-server discovery

Discovery trusts process ownership, not intent. With it on, any page the agent or a person opens can send requests to every eligible loopback listener. Discovery runs `lsof`, and `ps` on macOS; both are declared in the manifest. It never widens access beyond loopback.

## How Chrome presents itself

Chrome runs headless but presents itself as regular Chrome, because Google refuses sign-in from a browser that says it is automated.

- **User-Agent.** It names `Chrome` instead of `HeadlessChrome`, with the major version that `chrome --version` reports. On Windows the version comes from `chrome.exe`'s version resource. If neither gives a version, Chrome keeps its `HeadlessChrome` User-Agent.
- **Automation flag.** `navigator.webdriver` is false.
- **Pixel ratio.** While a viewer is attached, pages see the viewer's `devicePixelRatio`, as on that viewer's own display.

Pages therefore cannot tell from those signals that an agent may be driving the browser.
