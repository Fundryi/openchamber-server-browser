# Idle tabs: freeze after an hour, close after a day

Status: approved by the owner 2026-12-05 (with settings for the times and no default tab limit); shipped in 0.16.0. Waking a frozen page also minimizes and restores its window, because Chrome leaves a thawed page hidden. Known limits are in `docs/releases/0.16.0.md`. Builds on `2026-12-04-real-browser-design.md`.

## Why

Agents leave tabs open in the shared Chrome. Archiving or deleting a chat already closes its tabs (the `session-archived` and `session-deleted` events reach `src/browser-manager.js`, which closes the chat's tabs through `closeSession` in `src/shared-browser.js`). A chat that is only paused keeps its tabs running forever, and busy pages (dashboards that refresh, apps with timers and polling) keep using CPU. The person must still be able to come back to a paused chat and continue where it left off. Being away must never count as "done".

## Measured (Linux, Chrome for Testing 158.0.8127.107, the extension's launch flags; 3 busy tabs and 1 static one)

| | Chrome CPU | Chrome PSS | Page afterwards |
|---|---|---|---|
| All running | 21.7% of a core | 702 MiB | as it was |
| 3 busy tabs frozen (`Page.setWebLifecycleState` `frozen`) | 8.5% | 656 MiB | exactly as it was: DOM state, typed input, scroll, cookie; answers about 1 ms after `active`, timers and polling resume |
| 3 busy tabs closed | lower | 567 MiB | reopened by URL: input, scroll and in-page state lost, login kept |

Chrome's own tab discarding is not reachable in headless Chrome. A frozen tab still answers `Runtime.evaluate` and screenshots, but the screencast delivers only one frame until it is made `active` again.

## Approaches

- **A. Freeze after 1 hour.** No CPU for idle tabs, nothing lost, RAM almost unchanged.
- **B. Freeze after 1 hour, close after 1 day, reopen by URL when the chat is used again.** Also frees about 45 MiB per tab; a tab unused for a day loses unsaved input and in-page state, logins stay. **Chosen by the owner.**
- **C. Nothing on idle.** Rejected: busy pages waste CPU forever.

## Design

1. **Last use per tab.** A tab is used when an agent action targets it, when it is the panel's visible tab while a panel is attached, and on viewer input. Opening or restoring a tab counts as use.
2. **Freeze at 60 minutes unused.** The tab gets `Page.setWebLifecycleState` `frozen`. Skipped while it is the visible tab of an attached panel, while an agent action runs on it, while the person holds control, or while it shows a dialog or file chooser.
3. **Wake before use.** Before any agent action on a frozen tab, and before its screencast starts (panel shows it), the tab is set `active`. A Chrome restart brings every tab back active; the hour starts again.
4. **Close at 24 hours unused.** The tab is closed, and its record stays in `browser-state.json` as sleeping: owner chat, URL, title, position. A sleeping record is not recreated on a Chrome restart.
5. **Reopen when the chat comes back.** The chat's sleeping tabs are reopened by URL on the chat's next browser action, or when the panel shows that chat. Tab ids change (agents already take fresh ids from `browser.snapshot`). The agent instructions get one sentence: a tab unused for a day is reopened from its address, so unsaved input may be gone.
6. **Archive and delete** close the chat's tabs as today and also drop its sleeping records.
7. **Visible state.** `status.json` counts frozen and sleeping tabs per chat; `service.log` gets one line per freeze and per idle close (origin only, no full URL).
8. **Settings.** `idleFreezeMinutes` (default 60) and `idleCloseHours` (default 24) in `config.json`, `0` turns that step off; both apply live like the other keys.
9. **No tab limit by default.** Freezing and closing idle tabs keep the browser lean, so the tab cap that closed a chat's least recently used tab at 20 goes away by default. `maxTabs` still works when someone sets it.
10. **Nothing grows without end.** Sleeping records are dropped when their chat is archived or deleted, and after 30 days without use. `service.log` already rotates at 1 MiB; `status.json` holds counts only.

## Not in scope

- A query for archives missed while the service was down (no headless SDK query exists for archive state). Their tabs freeze after an hour and sleep after a day, so they cost little.
- A panel badge for frozen tabs (a shown tab is always awake), memory-pressure rules.

## Left to the builder

Where last use is stored (shared target records are the natural place), the sweep interval (a minute is enough), and how the panel's tab strip lists a sleeping tab until it reopens.
