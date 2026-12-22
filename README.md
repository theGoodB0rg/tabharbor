<p align="center"><img src="docs/media/tabharbor-banner.jpg" width="100%" alt="Tabharbor: one logged-in Chrome, many AI agents, no collisions"></p>

<p align="center">
  <a href="docs/media/tabharbor-trailer.mp4"><img src="docs/media/tabharbor-teaser.gif" width="100%" alt="Three AI agents working in one browser at once, each in its own lease; one is refused when it reaches for a tab another task holds"></a><br>
  <b>▶&nbsp; The 64-second trailer, with sound</b>
</p>

https://github.com/user-attachments/assets/fdfb607f-6e2b-46a9-ac80-5855687087ac

# Tabharbor

One logged-in Chrome, many AI agents, no collisions.

Tabharbor lets any number of coding agents (Claude Code, Codex, Gemini CLI, OpenCode, Antigravity, anything that speaks MCP or can run a CLI) use **your real, already-signed-in browser at the same time**. Each task gets a temporary *lease* that owns its own tabs. By default a task controls only the tabs it opened, and everything it opened is closed when it finishes, crashes, or goes quiet. Isolation is there to prevent collisions, not to forbid cooperation: a task can deliberately take over a tab you already have open, and every task can see what the others are doing.

- **Shared mode (default):** your existing Chrome, cookies and logins. No per-agent profiles.
- **Isolated mode:** a clean, logged-out throwaway browser session for anonymous or test work.
- **Zero dependencies.** Plain Node 22+, no build step, no extension, no account, no cloud.

## See it work

Everything below is a real session: three agents (three separate MCP servers) driving one Chrome at once, recorded by [`promo/capture.mjs`](promo/capture.mjs). The terminal lines are the tools' actual output.

<table>
<tr>
<td width="50%"><img src="docs/media/still-leases.jpg" alt="Three agents, three leases, three tabs in one browser, all working at the same time"><br><b>Leases.</b> Every task gets a lease, and a lease owns only the tabs it opened. Claude Code reconciles invoices, Codex updates a CRM and Gemini CLI searches flights, in parallel, in the same signed-in browser.</td>
<td width="50%"><img src="docs/media/still-ownership.jpg" alt="Codex tries to take over the tab Claude Code is using and is refused with tab_held"><br><b>Ownership.</b> Codex reaches for the invoices tab. The daemon refuses with <code>tab_held</code> and names the task holding it. Taking it needs an explicit <code>steal:true</code>.</td>
</tr>
<tr>
<td width="50%"><img src="docs/media/still-handoff.jpg" alt="Gemini CLI hands a captcha to the user with a note in the page and a desktop notification"><br><b>Hand-off.</b> A captcha is a step only a person should do. <code>handoff</code> brings the tab forward with a note and a desktop notification, waits, and gives the tab back when it is done.</td>
<td width="50%"><img src="docs/media/still-cleanup.jpg" alt="The Gemini CLI process is killed and its tab closes by itself while the others keep working"><br><b>Cleanup.</b> Kill an agent mid-task and its lease is reclaimed at once: its tabs close, nothing is left behind, and the other agents carry on.</td>
</tr>
</table>

> "Tabharbor" is a working name. It appears in `package.json`, `src/config.js` (`NAME`) and the `bin/` file name.

## Install

```
npm install -g .          # from this folder; or `npm link` while developing
tabharbor doctor
```

### Connect your agents (once)

Every agent gets the same stdio MCP server: command `tabharbor`, argument `mcp`. It lists a small core set of tools and reaches the rest on demand (see *Keeping context small*).

| Agent | Setup |
|---|---|
| Claude Code | `claude mcp add --scope user tabharbor -- tabharbor mcp` |
| Codex CLI | `codex mcp add tabharbor -- tabharbor mcp` |
| Gemini CLI | `gemini mcp add --scope user tabharbor tabharbor mcp` |
| OpenCode / Antigravity / others | add an MCP server with command `tabharbor` and args `["mcp"]` |

Agents without MCP can use the CLI, which exposes the identical tools.

### Make your Chrome reachable

Chrome (136+) refuses a debugging port on its default profile, so for your main profile you switch it on inside Chrome:
open `chrome://inspect/#remote-debugging` and enable **Allow remote debugging for this browser instance**. Chrome asks you to click **Allow** the first time Tabharbor connects. Because Tabharbor holds a single connection for all agents, and a small keeper process holds it open while the daemon restarts onto new code, that is once per Chrome run, not once per agent or per upgrade. It is asked again after Chrome restarts or after `tabharbor stop`.

Any other profile directory is started for you, with debugging on, the first time a task asks for it.

## How an agent uses it

```
acquire  { task: "check-invoices" }            → lease
tab_open { url: "https://…" }                  → t1 (opened in the background, no focus stealing)
snapshot / click / fill / press / wait / eval / screenshot …
release                                        → all of the lease's tabs close
release  { keep: ["t1"] }                       → t1 stays open for the user, owned by nobody
```

CLI equivalent:

```
$env:TABHARBOR_LEASE = tabharbor acquire check-invoices -q
tabharbor tab_open https://example.com
tabharbor snapshot --interactive
tabharbor click e3
tabharbor release
```

`tabharbor acquire <task> --browser isolated` gives a clean session instead, and `--profile <name>` picks a Chrome profile. `tabharbor help` lists every tool; `tabharbor help <tool>` shows all of its options. Each CLI command is a separate process, so the lease id must travel with every command (`--lease <id>` or `TABHARBOR_LEASE`); a call without it says which leases exist instead of inviting a second acquire.

### Several Chrome profiles at once

If you have more than one Chrome profile open (say a personal one and a work one), they all live in the same Chrome and one connection reaches all of them, so there is still one Allow prompt. A task says which profile it wants by the name Chrome shows for it:

```
tabharbor acquire review-invoices --profile Work
```

Each lease is pinned to one profile for its whole life. Without `--profile` it uses the browser's configured `profileDirectory`, or the main `Default` profile. `tabs_all` shows which profile every tab is in, and `status` / `activity` show which profile each task is working in.

How it works, because Chrome does not make this easy: a tab opened through the debugging protocol lands in whichever profile you used last, and only that one can be targeted directly. So Tabharbor opens a background tab, checks which profile it actually landed in, and keeps it only if that is the right one. Otherwise it asks Chrome's own launcher to open a uniquely marked page in the wanted profile and claims exactly that tab. The second path opens the tab in the foreground of that profile's window; the first does not.
### Tools

| Group | Tools |
|---|---|
| Lease | `acquire`, `release` (`keep: [tabs]` hands finished tabs to the user instead of holding the lease; a tab still handed off is always left open) |
| Human in the loop | `handoff` (give a tab to the user for a step only they can do, and wait; see below), `overlay` (a note on the user's screen below the field they are in, matched to the question, while they work in the page themselves), `watch` (follow the user and be told when they change field, a question appears, the timer passes a point, a form is sent or the tab closes; see below) |
| Tabs (own) | `tab_open`, `tab_list`, `tab_select`, `tab_close` |
| Tabs (browser-wide, deliberate) | `tabs_all` (every open tab by window, who holds it, which tab each window shows and which one the user is in, when each was opened or navigated; `changes: true` lists tabs opened, closed and navigated since the task's previous look), `tab_take` (take over an open tab; one another task is using needs `steal: true`; taken-over tabs are left open on release, and release says when one is left on a different page than the user had), `tab_tag` (a lasting name on a tab, kept in `~/.tabharbor/tags.json`: it follows the tab through navigation, window moves, leases and restarts, works as the tab in `tab_take` and every tab parameter, and once the tab closes it says when and where it was, never moving to another tab) |
| Awareness | `activity` (other tasks, their tabs, their recent actions; typed text is never logged). A task is also told once when another task is on the same site. |
| Navigate | `navigate`, `back`, `forward`, `reload` (each returns on the load event, or once the document is parsed and the network has been quiet for 500 ms, at most `loadWaitSeconds`: apps that never finish loading no longer cost 30 s), `wait` (text, selector, or `url` part, e.g. after a sign-in redirect) |
| Read | `snapshot` (accessibility tree with element refs; `interactive`, `selectors`, `within: <selector>` to read one region (of several matches, the first visible one with text), `changes: true` for only what changed since last, after the page has settled), `text` (whole page, or `within`), `screenshot`, `eval` (uniform record arrays come back as compact rows, not repeated-key JSON) |
| Act | `click` (`via: mouse \| js \| keyboard`), `fill`, `type`, `press`, `hover`, `scroll`, `upload`, `dialog` |
| DevTools | `console` (log, errors, exceptions), `network` (request list; with an id: headers, sent body, response body), `inject` (script that runs now and on every later page load) |
| Net | `request` (send an HTTP request carrying the page's session), `route` (block or stub matching requests in every tab of the lease, including tabs opened later, so a rule set before `tab_open` covers the first load), `cookies` (read / set / delete), `download` (save a file with the tab's login: from a URL, a link, or by clicking something that starts a download) |
| Device | `emulate` (device or custom viewport + UA, kept across navigations and full-page screenshots), `geolocation`, `timezone`, `offline`, `pdf`, `record` (video of the tab to .mp4 / .webm / .gif; needs ffmpeg) |
| Feedback | `report_problem` (an agent records that the tool itself misbehaved, with its last audited actions attached, in `~/.tabharbor/problems.md`) |
| Diagnose | `inspect` (selector, role, attributes, event listeners, what covers the element, every way to activate it), `audit` (structural accessibility check) |

Targets are a snapshot ref (`e12`) or a selector: CSS, or the forms agents bring from other tools, `text=Save`, `button:has-text("Save")` and `form >> nth=1`. Common parameter names from other tools are accepted for the real ones (`selector` for `target`, `expression` for `js`, `timeout` for `timeoutMs`, and so on), so a habit costs no round trip.

Frames are part of the page, wherever they are from and however deep they are nested. A ref from the snapshot, or a chain (`iframe[title=picture] >> input[type=file]`), reaches into them in every tool, with real mouse and keyboard input. A selector that only matches inside a frame fails with the chain that reaches it. `wait` and `handoff` look for their text in frames too.

A target on a page that has just loaded and is still fetching its parts is given up to 3 s to appear. On a page that has settled it is `not_found` at once.

Checkboxes and switches that a site hides from assistive technology, and form controls without a name, are in the snapshot too, told apart by the text next to them: `switch [ref=e27] beside "Disclose post content"`.

`upload` takes a file input, or the button a page shows in its place: the button is clicked with Chrome told to hand over the file chooser instead of showing it, so the page's own handler receives the files.

An action reports what the page did, not that input was sent: `It is now checked`, `It is still unchecked: the page opened a dialog first`, `On the page now: alert "Please specify at least one recipient"`, the requests it made (`POST /chapter/save 200`), a move to another page, or that nothing happened. What the page does by itself all the time (polling, clocks) is not taken for an effect. `fill` and `type` refuse a hidden, disabled or read-only field before a key is sent, and read the text back afterwards. `upload` says whether the page reacted to the file.

A plain `url` condition in `wait` and `handoff` is matched against the address before its `?`, so a sign-in page carrying the destination in `continue=` does not count as arrival.

Plain `http://` pages: Chrome asks for the https address first and shows a warning when that fails. The isolated browser has this off, so they load there; in the user's Chrome the error says what happened instead of naming an extension.

Time the PC spends asleep is not counted as a lease's idle time. A download whose connection drops is continued from the byte it stopped at.

Every call on a tab has one time limit for all it does (`commandTimeoutSeconds` twice, plus `loadWaitSeconds`); `eval` takes `timeoutMs` for a script that needs longer. An agent that gives a call up (MCP `notifications/cancelled`) frees the tab at once, and a call that was still waiting for its turn never runs.

### Handing a step to the user

Some steps need the person: a captcha, a sign-in, an approval, details the agent must not know or cannot know. `handoff { ask: "Solve the captcha, then press Done" }` keeps the lease and gives the tab to the user:

- the tab comes to the front (its window is restored if minimized), its title starts with "⏳ Needs you:", and a note with the request and **Done** / **I can't do this** buttons sits on the page, on every page the tab loads meanwhile;
- a Windows notification goes out (`notifyOnHandoff`), so the user notices from another window;
- the call returns when the user presses a button, or when `text`, `selector` or `url` (as in `wait`) is reached. After `minutes` (default 4) it returns "still waiting", and the agent calls it again; nothing is a failure;
- meanwhile the task may read the tab but not act on it (`with_user`), so it never fights the user for the page (a call that was already queued behind the handoff is refused as well), and the lease is not reclaimed for idleness (up to `handoffMaxMinutes`). `cancel: true` takes the tab back; a task that ends leaves the tab open for the user.

The note lives in an isolated world inside a closed shadow root and counts only real clicks, so the page cannot press Done itself. What the user types goes to the site, never to the agent or the log. The headless isolated browser refuses handoff, since nobody could see it.

### Notes for the user while they work

When the user does the work in the page and the agent reads along (hints for a form, a checklist, the next step), `overlay { text: "..." }` puts a short note on their screen just below the field that has focus, or below `target`:

- it is a separate always-on-top window, not part of the page: nothing is injected, and the page cannot see or change it;
- it takes neither keyboard focus nor clicks, so typing in the page is never interrupted;
- it follows its element as the page scrolls, stays inside the page's viewport, and hides while the tab is not the visible one;
- one note exists at a time. `clear: true` removes it, and it goes when the tab is closed or the lease ends.

Notes can be prepared per question: `overlay { rules: [{ match: "Sign in with Google", text: "..." }, ...] }`. The note shown is the one whose `match` (a piece of the question's text, or `/a regex/`) is part of the question the user is in, found from the field's fieldset legend, its group's label, or the nearest heading or label before it. Position does not matter, so this works for a page that shows all its questions and for one that reveals them one at a time; rules sent later add to those already set (a rule with the same `match` replaces its note). `text` is the note when no rule matches. Clicking outside a field keeps the last note on screen. While the page's timer is known (see `watch`), each note ends with a status line: time left and the words in the field.

### Following the user while they work

`watch` lets an agent follow a person doing the work themselves (a timed test, a long form) without polling. It returns as soon as something happens, at most after `timeoutMs` (default 60 s, then `no change`), and nothing that happens between calls is missed:

```
focus: "4. What can go wrong in a Sign in with Google flow?" (48 words so far)
question: "5. Design judgment: one well-designed page, one poor one"
timer: 05:00 left                      (with timer: "#countdown" and alertAt: [1200, 300, 60])
sent: POST /apply/submit → 200         (a form or API call the page sent)
navigated: https://example.com/thanks
gone: closed outside this task; last page …; last form or request sent: POST /apply/submit → 200 at 20:31:05
now: in "5. Design judgment…", 07:28 left
```

While a tab is followed the user sees a small "● following along" note in the corner of the page, with the time left when a timer is set, so they can tell an agent is with them without switching windows. `stop: true` ends it. The overlay and `watch` read the same page state (one evaluate per 400 ms, nothing injected).

Only the user sees it: screen recorders, screenshots and screen sharing leave the note out, so nothing has to be hidden before recording. Set `overlayInRecordings: true` to have it captured like any other window (on Windows older than 10 2004 it always is). Windows only; it needs Python with tkinter (`pythonPath` when python is not on PATH).

When a click does not do what was expected: `click` already refuses with `obscured` if something sits on top of the element. `inspect` then shows why and lists the alternatives (`via: "js"`, `via: "keyboard"`, direct navigation for links, form submit).

### Keeping context small

Tool definitions take up context in every agent session, so the MCP server lists only the **core** pack (15 tools, about 2,300 tokens) plus one small `extra` tool. Everything else is still available: `extra` with no arguments lists the remaining tools and their parameters, and `extra { tool, args }` runs one. Nothing is lost, and sessions that never need DevTools never pay for them.

| Pack | Tools |
|---|---|
| `core` (always listed) | `acquire`, `release`, `tab_open`, `tab_close`, `tab_select`, `navigate`, `snapshot`, `click`, `fill`, `press`, `wait`, `handoff`, `eval`, `screenshot`, `report_problem` |
| `page` | `tab_list`, `back`, `forward`, `reload`, `text`, `type`, `hover`, `scroll`, `upload`, `dialog`, `overlay`, `watch` |
| `devtools` | `console`, `network`, `inject`, `inspect`, `audit` |
| `share` | `tabs_all`, `tab_take`, `tab_tag`, `activity` |
| `device` | `emulate`, `geolocation`, `timezone`, `offline`, `pdf`, `record` |
| `net` | `request`, `route`, `cookies`, `download` |

To list more up front for an agent that uses them constantly: `tabharbor mcp --tools core,net`, or `--tools all`, or set `TABHARBOR_TOOLS`. The CLI always has every tool and costs no context at all. New capabilities are added as new packs, so they cost nothing until asked for.

### Measuring efficiency over time

Every call is recorded with its output size (tokens), latency and outcome, so the trade-offs are measurable rather than guessed. `tabharbor stats` aggregates the audit log into a per-tool table — calls, error rate, median latency, median and total output tokens — ordered by how many tokens each tool has cost. Text is counted at about 4 characters a token; an image at what a model pays to look at it (estimated from its pixel size, at most about 1,600 tokens), not the length of its base64. Failed calls keep their error message, so `tabharbor log` shows why something failed. That is the evidence for deciding whether a capability earns its place, or whether a format change (compact record rows, `within`, `changes`) actually paid off.

### New versions load by themselves

The daemon notices when its own code changes, the way a long-running service picks up a new release without anyone restarting it, and moves onto it at a moment when nobody loses anything:

1. **It waits for the code to settle**: its content differs from what is running (a newer date alone is not new code) and has not changed for 10 seconds, so an editor saving file after file is not caught halfway.
2. **It waits for a quiet moment**: no call running that cannot simply be repeated (a waiting `watch` can), and no state that only this process holds: the isolated browser (it closes with the daemon), a recording, a tab handed to the user, or settings that live in a tab's session (`emulate`, `geolocation`, `timezone`, `offline`, `inject`; resetting them clears the hold). `tabharbor status` says what it is waiting for.
3. **It checks that the new code loads** (`tabharbor daemon --selftest` in a separate process). If not, it keeps running and logs why; that version is not tried again.
4. **It hands over**: new calls are answered `retry`, the leases and tabs are written down, the old daemon lets go of the browser without closing a single tab and starts its successor, which attaches to the same tabs under the same lease ids and tab names, with the same route rules, header, scope, notes and `watch` and overlay state.

Agents do not notice beyond one note. The daemon tells a client when it begins a call, so the client knows which calls can be repeated on the new daemon: those that had not begun. One that had begun when the connection broke is reported as `outcome_unknown`, never repeated. The client introduces itself with the same token, so an MCP agent gets its leases back on its new connection without passing a lease id, also when it is busy with something else at the time: its helper process reconnects by itself, and a lease is kept as long as that process is alive. The note "Tabharbor restarted to load new code" arrives with the next result; console and network logs start afresh. The connection to Chrome is not reopened: the keeper (`src/keeper.js`) holds it and passes it to the new daemon, so Chrome does not ask to Allow again. What the old daemon set up on it (tab sessions, target discovery) is undone as if its connection had closed. `tabharbor upgrade` does the same at once, without waiting for the code to change; `--force` does not wait for a quiet moment (isolated leases end, tab settings are reset and the task is told). An MCP helper that is older than the daemon passes tools it does not know to the daemon, so new tools work without restarting agents.

### Human commands

```
tabharbor status                 who holds what
tabharbor log [-n 50] [--task x] audit log: every action, by every agent, with its outcome
tabharbor stats                  per-tool output tokens, latency and error rate
tabharbor evict <id-prefix|task> reclaim a lease by hand
tabharbor stop [--force]         stop the daemon (refused while tasks are active unless forced)
tabharbor upgrade [--force]      restart onto the code on disk now, keeping every lease and tab (see below)
tabharbor problems               problems agents reported about the tool itself (`report_problem`)
tabharbor doctor [--prune]       check Chrome, configured browsers, daemon; list every MCP helper with its
                                 parent session and last call. --prune ends helpers whose session has exited
                                 (add --idle-hours N to also end idle helpers holding no lease)
```

## Configuration (optional)

`~/.tabharbor/config.json`. With no file, the default browser is your main Chrome profile.

```json
{
  "defaultBrowser": "daily",
  "browsers": {
    "daily": { "userDataDir": "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data" },
    "work":  { "userDataDir": "D:\\chrome-profiles\\work", "port": 9223 },
    "other": { "port": 9224 }
  },
  "leaseTtlMinutes": 15,
  "maxLeaseTtlMinutes": 60,
  "maxLeaseHours": 8,
  "disconnectIdleMinutes": 0,
  "maxTabsPerLease": 10,
  "maxDownloadMB": 500,
  "notifyOnHandoff": true,
  "handoffMaxMinutes": 60,
  "commandTimeoutSeconds": 30,
  "loadWaitSeconds": 10,
  "ffmpegPath": null,
  "pythonPath": null,
  "overlayInRecordings": false,
  "isolated": { "headless": true, "proxy": "127.0.0.1:8080", "proxyBypassList": "<-loopback>" },
  "blockedSites": ["mybank.com"],
  "allowTakeover": true,
  "allowFileUrls": true,
  "allowBrowserPages": false,
  "showSecretHeaders": false
}
```

A browser entry is one of: `userDataDir` (found through Chrome's `DevToolsActivePort` file, launched if not running), `port` (attach only), or `endpoint` (a full `ws://` URL). Optional: `profileDirectory`, `args`, `launch: false`. Two entries may not share a `userDataDir`: one Chrome process serves a whole user data directory.

Lease limits: an agent may ask for a longer idle timeout on `acquire`, but never past `maxLeaseTtlMinutes`, and every lease ends `maxLeaseHours` after it began however busy it is (the agent acquires again; the end is in the audit log). `disconnectIdleMinutes` drops the connection to a shared browser once no lease has used it for that long; it is off by default because with Chrome's opt-in debugging every reconnect shows the "Allow" prompt again, and Chrome's debugging switch stays on either way.

## Guarantees, and how each is enforced

| Guarantee | Mechanism |
|---|---|
| A task cannot touch another task's tabs or yours by accident | Tabs are addressed by a name (`t1`) that only resolves inside the caller's lease, and the daemon attaches only to tabs a lease created or explicitly took. The single way across is `tab_take`: it must name the tab, refuses one another task holds unless `steal: true`, tells the task that lost it, and never closes a tab it did not create. |
| No silent switch to another tab | A closed or crashed tab makes commands fail with `tab_gone`. The lease's "current tab" is cleared, never re-pointed. |
| No stale element mix-ups | Element refs are never reused; after navigation, or once their element is removed, they fail with `stale_ref`, which says nothing was done and whether the page moved on by itself. |
| No false failures | A click or key press that makes its own tab close (a sign-in popup finishing) is reported as done, not as an error an agent might answer by doing it again. |
| A slow page never reads as "nothing happened" | When Chrome does not answer within `commandTimeoutSeconds` (a busy or hung page), a call that had already sent input, a navigation or page script fails with `outcome_unknown`: it may have taken effect, check before repeating. A call that had sent nothing yet fails with `page_busy`. If Chrome answers later, the task gets a note saying the action did reach the page. |
| No wrong-element clicks | A click whose target is covered fails with `obscured` instead of landing on the overlay. |
| No "clicked" for a click the page ignored | After a click, Tabharbor watches for up to 1 s for any effect: a change to the page, a navigation, a new window, a request, a dialog. If there is none, the result says so and names what to try. Form fields are not judged (focusing or ticking one changes no markup). |
| Files never go through the browser when that can be avoided | A URL that names a file (`.pdf`, `.zip`, `.docx`, `.mp4`…) given to `navigate` or `tab_open`, or behind a clicked link, is fetched by the daemon with the tab's login and saved to `~/.tabharbor/downloads/<task>`. A file Chrome shows itself (PDF, audio, video) is then shown in the tab from that local copy, in Chrome's own viewer, and the result tells the agent to read the saved file for its content (snapshots cannot see inside the viewer); anything else leaves the tab where it was. A local PDF (`file://`) opens in the viewer as it is. Download managers (IDM's extension) watch the browser's requests and take such files with a dialog on the user's screen, whatever happens inside the tab, so the browser must not request them. If the URL answers with a page (a sign-in wall, an error), it is opened in the tab as usual. A file the URL does not reveal is taken by the tab's interceptor as its headers arrive, so Chrome never starts a download and keeps no copy in Downloads; a download manager may still have seen that request. A PDF, audio or video file taken this way is shown in the tab from the saved copy, also when the user or the page opened it. |
| No "loaded" for a page that never appeared | A navigation that ends without a page (Chrome turned it into a download, or something outside the page such as a download manager's extension took it) fails with `not_shown`: what the URL was (type, size), where the tab still is, and how to save the file. The profile's extensions that can take downloads or block requests are named, read from the profile's own files. |
| Downloads that cannot be lost | A clicked download is caught from Chrome's per-tab and browser-wide download events (matched to the tab's own frames and the windows it opened), a response sent as an attachment, or a file response that something outside the page stopped. Tabharbor fetches the file itself; Chrome's copy is cancelled only after that worked, and is copied instead when it did not (a single-use link). A blob link the page revokes at once is held for a minute. |
| Refused writes explained | A file the OS refuses to write (download, screenshot, pdf, recording) fails with `write_blocked` when Windows Controlled Folder Access did it (read from the Defender log: which program, which protected folder, where to save instead), otherwise `write_failed`. |
| Hung tabs do not vanish from view | A tab that does not close on release is kept on a list, retried, and shown as stuck in `tabs_all`. A new tab that Chrome does not set up in time is retried once with a fresh tab. |
| No double launch on one profile | One daemon is the only launcher; concurrent requests share one attempt. A profile already open without debugging is refused (`profile_in_use`), never launched again. |
| No global lock | Commands are serialised per tab only. Different tabs and leases run fully in parallel. |
| No orphans when an agent crashes | MCP: the agent's exit closes the pipe and the daemon reclaims its leases at once. CLI: `--owner-pid`, plus an idle timeout and a maximum length on every lease. A call on a lease that has ended is told when and why it ended. |
| No orphans when the daemon crashes | Owned tab ids are journaled; the next daemon closes leftovers when it connects. Leftover isolated browsers are shut down and their temp profiles deleted; a temp profile Windows would not let go of is swept at the next start. |
| No stale locks | The daemon is a singleton by owning a named pipe (unix socket elsewhere). There are no lock or pid files. |
| Shutdown never interrupts a task | `stop` is refused while leases exist unless `--force`. Stopping never closes the shared browser. |
| Upgrades never interrupt a task | A changed daemon hands its leases and tabs to its successor only at a quiet moment and only once the new code is shown to load; tabs are never closed, lease ids and tab names stay, and clients repeat a call answered `retry`. |
| Browser restarts are survived | When Chrome goes away, leases stay, their tabs are reported gone, and the next `tab_open` reconnects (or relaunches). |
| Popups do not leak | A tab opened by a page joins the lease of the page that opened it and is closed with it. |

`npm test` proves these against a real Chrome: 8 concurrent tasks with interleaved input, tabs closed from outside, agent processes killed, the daemon killed, six agents cold-starting at once, browser restarts, and a daemon upgrading itself under agents that never stop calling. The tests run on a private copy of the app, so they do not disturb a daemon that is running from the same checkout. `TH_HEADED=1 npm test` runs the same suite with visible windows.

To try code from a worktree in the real browser, start a second daemon with its own home and the running daemon's Chrome connection, so that Chrome does not ask to Allow again: set `TABHARBOR_HOME` to an empty folder with a copy of `config.json`, and `TABHARBOR_KEEPER` to the running keeper's pipe (`\\.\pipe\tabharbor-<user>-keeper`).

## Security

Tabharbor drives a browser that is signed in to your accounts. The approach is to leave agents capable and make them accountable: nearly everything is allowed by default, every action is written to an audit log, and the limits you do choose are settings enforced in the daemon, where no agent or web page can argue with them.

### Audit log

`~/.tabharbor/audit.log` gets one JSON line for every tool call by every agent, ordinary work included: time, task, tool, arguments, tab and URL, outcome (or error code), duration, the time it waited for its turn, and any browser command that took over a second. Lease start and end are recorded with the reason (released, expired, client disconnected, evicted). Refused calls are recorded too. What is typed is kept in full, except into a secret field (a password, one-time code, card number or security code, PIN, API key, judged from the field's type, name, label and autocomplete), which is stored as a length only. When a call never reached a field, a target that names a secret field (`input[type=password]`, `#otp`) counts as one. Credentials inside any argument (`Bearer` tokens, JWTs, quoted `password` / `secret` / `token` values in code, `token=` in URLs, private keys) are masked, and lease ids are never written. When the daemon starts it applies the current rules to what is already logged, so a secret an earlier version let through does not stay on disk. View it with `tabharbor log`, `tabharbor log -n 200` or `tabharbor log --task <name>`. The file rotates at 20 MB.

### Controls

| Risk | What is done |
|---|---|
| A web page reaching the control channel | There is no HTTP port. Agents connect over a named pipe (Windows) or a `0600` unix socket in a `0700` directory, which web content cannot open. |
| Agents on sites they should never touch | `blockedSites` in the config. Listed hosts (and subdomains) cannot be opened, taken over, read or acted on. A tab that lands on one through a redirect can only be navigated away. |
| Browser-internal pages | `chrome://` and extension pages are off until `allowBrowserPages: true`. `file:` is on and can be turned off with `allowFileUrls: false`. `javascript:` URLs are refused; script goes through `eval` / `inject`, which are audited. |
| Credentials leaking through the network view | `Cookie`, `Set-Cookie`, `Authorization` and API-key style headers are shown as "hidden, N chars" unless `showSecretHeaders` is set. |
| Secrets in logs | The activity view other agents see never contains typed text. The audit log keeps typed text except for secret fields, and masks credentials in any argument, including `eval` code. |
| Prompt injection from page content | Agents are told in the server instructions that page content is data, not instructions. This reduces the risk; it cannot remove it, which is why the blocklist exists. |
| Taking over your open tabs | Explicit (`tab_take`), refused for blocked sites, and can be turned off entirely with `allowTakeover: false`. |
| Files fetched by `download` | Fetched by the daemon with only the cookies Chrome holds for that exact URL. Redirects are followed by hand, and `blockedSites` and the task's scope are checked at every hop, so cookies never follow a redirect to another host. Size is capped (`maxDownloadMB`). On the user's Chrome only download events are switched on (behaviour `default`: where and whether Chrome saves files is unchanged). |
| Agents holding the browser indefinitely | `maxLeaseTtlMinutes` caps what an agent can ask for; `maxLeaseHours` ends every lease regardless. |
| Malformed or oversized tool input | Every call is checked against the tool's schema: unknown parameters, wrong types and invalid choices are rejected. |

What it does not defend against: other software running as your own user. Anything on your account can already attach to Chrome's debugging port directly, so lease ids are collision guards between cooperating agents, not secrets from hostile local programs. JavaScript run with `eval` or `inject` has the page's own powers on that site (it can read non-HttpOnly cookies there), which is the point of those tools; block the sites where that is unacceptable.
## Design decisions

Research covered Vercel's agent-browser (source at v0.38.1 and main, issue tracker, and a local reproduction), Playwright MCP, Chrome DevTools MCP, Browser MCP, Claude in Chrome and several smaller projects.

1. **Not a wrapper around agent-browser.** Reproduced locally on 0.38.1: two unpinned sessions drove the same tab; with `--pin-tab` a session could still switch to, navigate and close another session's pinned tab. In source, every session daemon attaches to every tab in the browser, tabs open in the foreground, tabs are never cleaned up, and a session whose daemon died relaunches as an isolated browser when `--cdp` is omitted. Later versions add an advisory lock for pinned tabs only. These are structural, so ownership had to live in a layer that agents cannot bypass.
2. **One daemon, one connection per browser.** Chrome's opt-in debugging mode prompts for consent on every new connection. A single shared connection means one prompt per Chrome run, and gives one place that knows who owns what.
3. **Raw CDP instead of Playwright or Puppeteer.** Playwright's `connectOverCDP` attaches to every tab, including the user's. Speaking CDP directly lets the daemon attach only to tabs it created. It also removes every dependency.
4. **No browser extension.** Playwright MCP's extension mode and Browser MCP get per-client tabs through an extension. Tabharbor needs nothing installed in the browser, and adds leases, timeouts and crash cleanup, which those do not have. The cost: no visible tab-group colouring (that API is extension-only).
5. **Background tabs with focus emulation.** Measured on Chrome 158: a plain background tab ignores clicks and cannot be captured; with `Emulation.setFocusEmulationEnabled` clicks, typing and screenshots work without bringing the tab or window forward.
6. **Isolated mode reuses the same engine.** It launches a throwaway Chrome with an empty temp profile and gives each lease its own incognito-style context, which is the same isolation model Playwright uses, without a second automation stack or a browser download. The page driver sits behind one class (`src/tab.js`), so a Playwright backend could be added later if needed.
7. **MCP over stdio as the universal interface.** Every agent supports it, and the process lifetime of the stdio server doubles as the crash signal.

## Scope and rate limits (per task)

`acquire` can confine a task, which matters before pointing agents at a live target such as a bug-bounty program:

- `allowedSites: ["example.com"]` — the task may only open, request or act on these hosts (and subdomains). Anything else fails with `out_of_scope`.
- `rateLimitPerMin: 60` — navigations and requests are smoothed to this rate rather than bursting.
- `header: "X-Audit: me@example.com"` — added to the task's requests (many programs require an identifying header): to the `allowedSites` hosts when a scope is given, so it never goes to third parties, otherwise to every request. It is added at the network layer, after the page's CORS decision, so a single-page app calling its own API on another origin keeps working (adding it as an ordinary extra header turns those calls into CORS preflights that APIs reject). Preflights are left alone; `download` sends it too.

These are enforced in the daemon, so an agent cannot talk its way past them. They are controls for keeping an agent inside the rules of an authorized engagement, not a licence to test systems you are not permitted to.

### Capturing traffic through a proxy (isolated only)

`acquire { browser: "isolated", proxy: "127.0.0.1:8080" }` routes that task's browser traffic through an HTTP proxy — a tool like [Caido](https://caido.io) or Burp — so every request the agent makes is recorded and can be searched, replayed with changes, and scope-checked there. The agent drives the page with Tabharbor; the proxy keeps the evidence trail.

- **Isolated only.** A capture proxy intercepts TLS, so it is never allowed on your real, logged-in Chrome — that would route your personal traffic through a MITM. `proxy` on any non-isolated browser is refused.
- **Per task.** Each isolated lease gets its own browser context, so one task can be proxied while another is direct. `proxy: "none"` opts a task out of a configured default.
- **Set a default** for all isolated work with `isolated.proxy` in the config (above). The isolated browser then accepts the proxy's MITM certificate (it is a throwaway session). To also capture traffic to a local app under test, add `isolated.proxyBypassList: "<-loopback>"` (Chrome bypasses loopback otherwise).

This pairs with Caido's own `--enforce-scope`: set the program's scope in Caido, and out-of-scope requests are refused at the proxy as well.

## Limits to know about

- A download started by clicking can also land in Chrome's own Downloads folder if it finishes before Tabharbor's own copy (the result then says where). `record` needs ffmpeg; without it the frames are kept and their folder is named. `route` mocks and blocks but does not rewrite a real response body mid-flight.
- `audit` is a structural check, not a WCAG certification (no colour contrast).
- `request` runs in the page, so cross-origin targets follow the browser's CORS rules.
- A tab for a profile you did not use most recently opens in the foreground of that profile's window (a Chrome limitation without an extension).
- Developed and tested on Windows 10 with Chrome 158. macOS and Linux paths are written but untested.

## Roadmap

1. Response rewriting (modify a real response mid-flight), completing the net set.
2. Optional confirmation gate for sensitive actions (purchases, deletes).
3. Optional own-window mode per lease as a visible ownership marker.
4. Streamable HTTP MCP endpoint alongside stdio.
5. macOS and Linux test runs; publish to npm.

## Layout

```
bin/tabharbor.js   CLI entry
src/cdp.js         browser websocket + sessions (the only wire-protocol code)
src/browser.js     find / launch / connect a Chrome; isolated browser
src/tab.js         one tab: its connection, its queue, its dialogs
src/frames.js      the frames of a tab, from any site and at any depth
src/elements.js    find a target; the one handle every tool acts through
src/inpage.js      the functions that run in the page
src/act.js         click, fill, type, press, upload: find, check, act, verify, report
src/settle.js      when a page has loaded, gone quiet, or finished reacting to an action
src/navigate.js    go to an address, back, forward, reload
src/wait.js        wait for a text, selector or address
src/read.js        snapshot, text, screenshot, inspect, audit
src/devtools.js    console, network log and script injection for a tab
src/extras.js      optional capabilities: emulate, pdf, cookies, request, route
src/intercept.js   the one request interceptor per tab: the lease's route rules and header, files arriving
src/download.js    save files with a tab's login, re-checking policy at every redirect; show viewable ones
src/handoff.js     hand a tab to the user for a step only they can do, and wait for them
src/overlay.js     a note on the user's screen below the field they are in, matched to its question; overlay.py is its window
src/watch.js       follows the user in a tab: field and question, new questions, page timer, forms sent, navigation
src/notify.js      Windows desktop notifications (no dependencies)
src/writeguard.js  explain refused writes (Windows Controlled Folder Access, from the Defender log)
src/record.js      video of a tab from the screencast, joined with ffmpeg
src/format.js      compact rendering of record lists (fewer tokens)
src/broker.js      leases, ownership, take-over, scope, activity log, reaping, crash journal
src/policy.js      the configurable limits: blocked/allowed sites, rate limit, headers, argument checks
src/audit.js       append-only audit log of every call, with per-tool stats
src/tools.js       the tool table shared by MCP and CLI: one row per tool, with everything that is particular to it
src/dispatch.js    runs a call: lease, scope, queue, time limit, audit
src/call.js        one call: its clock, whether it has acted, giving it up
src/daemon.js      singleton process and pipe server; hands over to its successor when its code changes
src/upgrade.js     notices new code, waits for it to settle, checks it loads
src/keeper.js      holds each Chrome connection across daemon restarts, so Chrome asks to Allow once
src/pipe.js        the single-listener local pipe of the daemon and the keeper
src/client.js      daemon connection with auto-start; repeats a call that had not begun across a handover
src/mcp.js         stdio MCP server
test/              ownership, concurrency, crash and lifecycle tests
promo/             the trailer, rendered from code (see below)
```

### How the trailer is made

The trailer and every image above are rendered from code in [`promo/`](promo/), with no video editor and no stock media. `capture.mjs` records a real three-agent session against a throwaway headless Chrome (fictional apps in `promo/fixtures/`). `film/` is one HTML page whose `render(t)` draws frame *t* exactly. `render.mjs` steps it frame by frame in headless Chrome and pipes the frames to ffmpeg, so the film comes out at a locked 60 fps. `soundtrack.py` synthesises the score and sound design from the film's own cue list (every keystroke, impact and notification), so picture and sound stay in sync. `node promo/build.mjs` rebuilds it all into `promo/out/` (gitignored).

## Third-party code and licensing

Tabharbor contains no third-party code and has no runtime or development dependencies. It talks to Chrome through the public Chrome DevTools Protocol and to agents through the public Model Context Protocol. agent-browser (Apache-2.0), Playwright MCP (Apache-2.0) and Browser MCP (Apache-2.0) were studied for behaviour and design; no code was copied from them.

The project is currently unlicensed (all rights reserved) so that the choice of licence stays open.
