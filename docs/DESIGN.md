# CS2Clean Design Document

## Overview

CS2Clean is an Electron desktop companion with a CS2 in-game overlay that checks player reputations using Leetify's Public API. When a match loads, the app looks up the first 10 players (plus up to 5 you add by hand) and shows each one's reputation score (0–100, 100 = nothing unusual) and performance classification.

The app does not look at demos and makes no accusations. Treat a flag as "worth a closer look", not as proof of cheating.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                        Electron App                         │
├──────────────────────┬──────────────────────────────────────┤
│   Main Process       │   Renderer Process                   │
│                      │                                      │
│  ┌───────────────┐   │   ┌──────────────────────────────┐   │
│  │   Controller  │───┼──►│   Desktop Window (React)     │   │
│  │               │   │   │   - Lobby list               │   │
│  └───────┬───────┘   │   │   - API key input            │   │
│          │           │   │   - Settings panel           │   │
│  ┌───────▼───────┐   │   └──────────────────────────────┘   │
│  │  Game Source  │   │                                      │
│  │  (Steam/      │   │   ┌──────────────────────────────┐   │
│  │   Overwolf/   │   │   │   Overlay Window (React)     │   │
│  │   Replay)     │   │   │   - Player cards             │   │
│  └───────┬───────┘   │   │   - Flagged players view     │   │
│          │           │   └──────────────────────────────┘   │
│  ┌───────▼───────┐   │                                      │
│  │  LobbyService │   │                                      │
│  │               │   │                                      │
│  └───────┬───────┘   │                                      │
│          │           │                                      │
│  ┌───────▼───────┐   │                                      │
│  │ LeetifyClient │   │                                      │
│  └───────────────┘   │                                      │
├──────────────────────┴──────────────────────────────────────┤
│  Shared Types (lobby-order.ts, types.ts)                    │
└─────────────────────────────────────────────────────────────┘
```

### Process Separation

- **Main process**: Controller, game sources, lobby service, Leetify client, window management, IPC, hotkeys
- **Coplay worker**: Separate utility process that reads Steam's players list (isolated from the app so a Steam client quirk can't crash it). Uses [`koffi`](https://github.com/Koromix/koffi), a native FFI library, to call Steam's native API without a full native addon.
- **Friend finding** (see below) uses plain `fs` and `fetch` in the main process; only the coplay read is isolated in the utility process
- **Renderer**: Two React windows (desktop + overlay), both receive state via IPC and use the bridge for IPC calls

## Components

### Controller (`src/main/controller.ts`)

The central state machine. Connects game sources to the lobby service, manages settings, and publishes state to both windows.

**Responsibilities:**
- API key management (validate, save, clear)
- Hotkey registration and validation
- Match lifecycle (warm-up, live, half-time intermission, game over)
- Lobby lookups and caching
- Overlay visibility control
- Siren alert management

**State model:**
```typescript
interface AppState {
  version: string;
  leetify: { hasKey: boolean; reachable: boolean | null; fallback: { working: boolean | null; reason: string | null } };
  steam: { hasKey: boolean };
  notice: string | null;
  game: { source: GameSourceKind; running: boolean; problem: string | null; hint: string | null; rosterUnavailable: boolean; rosterGaveUp: boolean; rosterInvisible: boolean };
  match: { map: string | null; mode: string | null; phase: MatchPhase | null } | null;
  lobby: { rows: LobbyRow[]; updatedAt: string | null; error: string | null; cycle: number[] };
  overlay: { hotkey: string; detailHotkey: string; cycleHotkey: string; previousHotkey: string; mode: "overwolf" | "window" | "none"; visible: boolean; view: "lobby" | "detail" | "player"; focusSlot: number | null; siren: boolean };
  hotkeysEditable: boolean;
  startWithWindows: boolean | null;
  autoOpenFriendsList: boolean;
  alert: { seq: number; names: string[] };
  update: { available: boolean; remoteVersion: string | null; checked: boolean };
}
```

### Game Sources (`src/main/game/`)

Abstract class for reading match data from different platforms:

```typescript
abstract class GameSource extends EventEmitter<GameSourceEvents> {
  abstract readonly kind: "steam" | "overwolf" | "replay";
  abstract start(): void;
  abstract stop(): void;
  refresh(): void;                               // ask for fresh data now; sources that are pushed to ignore it
  addPlayer(steamId: string): AddPlayerResult;   // "added" | "duplicate" | "full" | "unsupported" (only the Steam source adds players)
  setPlayerName(steamId: string, name: string): boolean; // puts a name on a player added by hand once it is known
  removePlayer(steamId: string): boolean;        // takes a player added by hand off again
}

interface GameSourceEvents {
  match: [MatchState];
  running: [boolean];
  problem: [string | null];
  hint: [string | null];       // a suggestion that isn't a problem; null clears it
  line: [RecordedLine];        // every update as a recording line (what --record writes)
}
```

**Steam** (`steam.ts`):
- Reads players from Steam's "recently played with" list via native coplay API
- Uses CS2 Game State Integration (GSI) for match phases, map name, local Steam ID
- Does NOT provide team information (Steam's API doesn't include it)
- Fills missing players with friends, which the coplay list leaves out (see "Finding friends in the match")

**Overwolf** (`overwolf.ts`):
- Uses Overwolf's Game Events Provider (GEP) for CS2 game events
- Provides team information (T/CT) from `match_info.roster_N.team`
- Requires Overwolf approval for the app
- Uses Overwolf's built-in overlay rendering

**Replay** (`replay.ts`):
- Plays a recorded session from a JSONL file
- For testing without CS2 running
- Recording format (JSON Lines; lines starting with `//` are comments): `{"t": <ms>, "kind": "running", "value": <boolean>}` or `{"t": <ms>, "kind": "info", "category": <string>, "key": <string>, "value": <data>}` (an `info` line may also carry `feature`)
- Recordings made with `--record` (Overwolf only) go to `recordings/` in the app's data folder

**GEP** (`gep.ts`):
- Parses Overwolf GEP info updates into a MatchState
- Handles roster entries, map/mode detection, phase transitions
- Extracts team info from roster entries

### Finding friends in the match (`src/main/steam/`)

Steam's coplay list leaves out people who are already your friends. What was tried for finding them, and found empty on both Windows and Linux: the game server address and lobby ID in the Steam client's game info (CS2 reports neither, and the Web API's `gameserverip` and `lobbysteamid` are empty too), and rich presence through the Steam client interface, even after `RequestFriendRichPresence` (Steam appears to give it only to the game itself). What does work:

| Source | Modules | Needs | Nature |
|--------|---------|-------|--------|
| `status` names | `console-log.ts`, `name-match.ts`, `friend-names.ts` | CS2 launched with `-condebug`; the user runs `status` | Exact |
| Friends list status lines | `steam-ui.ts`, `steam-ui-page.ts`, `friends-window.ts` | Steam's debug port on | Live, matched on an identical line |
| Mini-profile | `miniprofile.ts` | Nothing; used only when neither above is in use | A guess, up to ~10 minutes old |

`capabilities.ts` says what is available and why not; `game/steam.ts` runs it all.

**Capabilities** (`capabilities.ts`). Every system touch goes through an injectable `io`, so the decisions are tested.
- *Debug port*: always 8080 (Steam doesn't let it be changed, and the app has no setting for it), probed at `127.0.0.1:8080/json`. On Linux Steam's web helper command line in `/proc` (`--remote-debugging-port=8080`) says whether the flag is on. A closed port is explained: Steam not running, running without the flag, or the flag file (`.cef-enable-remote-debugging`) present but Steam not restarted. On Windows the command line isn't read, so a closed port is just "unknown".
- *console.log*: `game/csgo/console.log` next to CS2's `cfg` folder. It is "active" when written to since the session began; `profileFallbackWanted` also counts a write within the last two hours as in use, because the app may have started mid-match.
- `friendsHint` and `profileFallbackWanted` are pure functions of these, and `main.ts` shares one look at them (at most every 10 s) between the hint and the fallback.

**Friends list** (`steam-ui.ts`). Steam's friends list shows each friend's rich presence ("Competitive - Office [ 5 : 0 ]": mode, map and score). With the debug port on, the app evaluates a read-only script in the Friends List page over the local DevTools protocol, joins the rows to the Steam client's friends in CS2 by persona name, and adds friends whose line equals ours. They are re-checked on every scan: they stay while they remain in our mode and map (two players' scores can differ for a moment at a round end) and drop out when they leave. A failed read keeps what was found before. The window's title is localized, so `isFriendsWindowTitle` knows all 26 titles Steam uses.

**Opening the window** (`friends-window.ts`). When the window is closed the app asks Steam for it with `steam://open/friends`, the only `steam://` address it ever opens, then waits up to 5 s for the page to appear. Rules: only with the debug port reachable and the setting (`autoOpenFriendsList`, on by default) on; once after start-up (first try 12 s in, so a running CS2 has sent a heartbeat; up to 8 tries 15 s apart while Steam may still be starting) and in a match's warm-up while a friend is in CS2 and a slot is empty; never in a live round, at half-time or on the end screen; at most once a minute and 3 times per match; one try at a time.

**`status`** (`console-log.ts`, `name-match.ts`, `friend-names.ts`). `LogTailer` polls the file every 250 ms, starts at its end (a file that appears later is read from its start), and copes with truncation, replacement, CRLF, half-written lines and characters split across reads. `StatusParser` reads the block `status` prints (`---------players--------` ... `#end`), skipping bots and `[NoChan]` slots; it carries names, not Steam IDs, so the names are matched to friends: the ones Steam says are in CS2 (with names, from `coplay.ts`) plus, with a key, all friends from the Web API (`GetFriendList` + `GetPlayerSummaries`, batches of 100, cached 5 minutes, a failure remembered as long). A name counts only when it fits exactly one friend and one lobby entry; players the app already has, and the user, use up lobby entries first, so a stranger and a friend with the same name aren't mixed up. Lists are accepted only while in a match, an arriving list triggers a scan at once (or right after the one running), and matched friends stay for the match.

**Mini-profile** (`miniprofile.ts`). A friend's rich presence from `steamcommunity.com/miniprofile/<account id>`, which anyone can read. It is a fallback because the page refreshes only about every 10 minutes: only map and mode are used (never the score), friends on our map in a mode that can be ours are added only if they all fit the empty slots (otherwise none: the lines are too old to tell who is in this match), they are marked `via: "profile"` (a "maybe" badge), and they are worked out afresh each scan. Lookups are cached for 2 minutes, share a request in flight, and back off for 5 minutes after a 429 or a Steam error. Up to 12 friends per scan.

The same page also names a player added by hand when there is no Steam key (`parseMiniprofileName`, the element with the class `persona`): see "Check a player" below.

**Roster** (`game/steam.ts`). The players we are sure of come first: the players list, then `status` friends, then friends-list friends, each friend once, up to the mode's size (a friend both of the last two find counts as a `status` friend). The mini-profile's guesses come after, and never count towards the match being complete or take a slot from an exact source.

**Hint**. While a friend is playing CS2 and a slot is empty, `game.hint` carries one line (shown in the overlay and window): nothing when the friends list will find them by itself or `status` has been run, otherwise a prompt to run `status`, with what it needs (`-condebug`) and what the friends list needs when those aren't set up. It is worked out at most every 15 s.

Every source fails closed: when one can't be read, nothing is added and the others carry on. `npm run friends-ui` and `npm run console-status` show what each can see.

### Lobby Service (`src/main/lobby.ts`)

Manages player lookups and caching:
- Looks up players on Leetify when a match loads
- Caches results per match
- Handles rate limiting and retries
- Tops up player list with scraped data from csst.at when API returns "not found"
- Only looks up the first 10 players of a lobby, plus up to 5 added by hand
- With a Steam Web API key, asks Steam for the country of the players it looks up (`main/steam/countries.ts`, `loccountrycode` from GetPlayerSummaries), alongside the lookup so the flag doesn't wait for it. An answer is kept 6 hours, a failed request is retried 3 times 30 seconds apart without a notice, and a new or removed key starts over. The window and overlay draw the flag (`renderer/flag.tsx`, SVGs bundled from `country-flag-icons`: Windows has no flag emoji) between the name and the ranks; the overlay list is 400 px wide instead of 368 while it shows any

### Leetify Client (`src/main/leetify.ts`)

HTTP client for Leetify's Public API:
- Validates API keys
- Fetches player profiles by Steam ID
- Handles rate limiting and retries
- Fetches csst.at as a fallback, through wreq-js (see below)

### csst.at fallback (`src/main/csst-scrape.ts`)

Players Leetify has no profile for are looked up on csst.at. csst.at is a website behind Cloudflare, which turns away
ordinary HTTP clients by their TLS and HTTP/2 handshake. [wreq-js](https://github.com/sqdshguy/wreq-js) (a Rust HTTP
client with Node bindings) sends the handshake, header order and defaults of a real Chrome (the `chrome_142` profile), and
that alone is enough: no browser, no `cf_clearance` cookie, no helper process. It runs in the main process.

- Two ways to ask, the light one first. `GET /<steamid>/leetify-extra` is what a script on the profile page asks for: only the
  Leetify numbers (about 30 KB, ~150 ms), sent with an XHR's headers (`HX-*`, `Accept: */*`, `Sec-Fetch-Mode: cors`, `-Dest: empty`,
  `-Site: same-origin`; csst.at answers the page-navigation headers wreq-js sends by default with 403 since December 2026). When it
  doesn't give numbers, for any reason (an answer with text but no numbers, 403, an error), the page is asked as below. An
  empty answer (nothing in it but an empty element, 86 bytes: `csstEmptyFragment()`) means csst.at has no Leetify data on the
  player, and is final: no page, no second round (every player seen answered that way, and csst.at loaded the others' stats on
  the first light request). The skeleton rounds below are only reached when the light request doesn't answer. A 403 turns the light
  request off for 10 minutes; a rate limit or a Cloudflare check ends the scrape, since the page would get the same.
  `CS2CLEAN_CSST_FRAGMENTS=0` asks only for pages. A light answer shortens the pause before the next player to a quarter.
  Each player is reported as soon as csst.at has settled them (`onSettled` in `scrapeCsstAtProfiles`: their profile, or null when csst.at
  has nothing on them; not for a failure or a player not loaded yet), and `lookupLobby` hands that answer to the lobby through `onEarly` at once,
  so a lobby of nine doesn't wait for the last player (or for a skeleton's second round) to show the first eight. The lobby's final list
  has them again, unchanged: a player settled early isn't answered twice.
- The request is the one a browser makes to open the player's profile page: `GET /profile/<steamid>`, with no headers of
  our own (the impersonated Chrome sends a page navigation). The Leetify stats are in that page, and `parseCsstAtHtml()`
  reads them. Until December 2026 csst.at loaded them with a second request, `GET /<steamid>/leetify-extra` (HTMX), and
  then stopped answering it (HTTP 403).
- csst.at fetches a player's Leetify stats when the profile is first asked for, so the first answer can be a skeleton page
  without them (`csstLeetifyLoading()`: its Leetify section is filled in by `GET /<steamid>/leetify`; a probe saw 322 KB, then
  643 KB with the stats a moment later). That is not "no data": the scrape asks those players again after 10 s, twice, and
  hands the lobby a "hasn't loaded yet" failure (asked again in a minute) when that doesn't help. A player still not loaded
  after two such lookups counts as one csst.at has no data on.
- If csst.at changes again, `npm run probe:csst -- <steamid> [--save page.html]` opens the page the way the app does and
  says what it holds (the Leetify section, the elements the parser reads, the addresses the page loads things from) and
  what the app's own code makes of it.
  `npm run probe:csst -- --loader <steamid> [<steamid> [<steamid>]]` asks for the Leetify section directly (`GET
  /<steamid>/leetify`, what a skeleton page's own script requests) as a plain GET, with the HTMX headers, and with those plus an
  XHR's, one cold player for each, and says which gets the stats and how long csst.at took.
  `--fragments <steamid> [<steamid> [<steamid>]]` goes on from what csst.at answers to the XHR-style request (a shell with the labels
  and an element that loads the numbers with `GET /<steamid>/leetify-extra`): numbers asked for directly, and after the shell, with an
  XHR's headers throughout, and how long csst.at takes for a player it hadn't loaded. (December 2026: `/leetify` and `/leetify-extra`
  answered 403 to the page-navigation headers wreq-js sends by default, even with the HTMX headers added, and 200 to XHR-style ones.)
- Players are asked one after the other with a pause between them (`SCRAPE_DELAY_MS`): csst.at is a website, not an API.
- wreq-js is a normal dependency. Its native library comes as a per-platform npm package (`@wreq-js/binding-<platform>`)
  and uses N-API, whose ABI is stable across Node versions, so nothing is rebuilt for Electron. `package.json` lists
  both packages in `build.asarUnpack`, so the library sits in `app.asar.unpacked`.
- wreq-js is loaded on first use (`loadWreq()`), not by a top-level import: its native library is the one part that
  can fail to load, and that has to end as a status in the window, not as an app that won't start.
- The profile ages: Chrome versions move on and csst.at (or Cloudflare) may one day stop accepting an old one.
  `BROWSER` in `csst-scrape.ts` is the one line to change; `getProfiles()` lists what wreq-js offers.

**Failures are never silent.** Every way the fallback can break ends as a `CsstStatus` with a problem kind
(`native-load`, `site-unreachable`, `blocked`, `timeout`, `layout`, `crashed`), a reason in plain words, and the raw error text. It
is logged to the console and to `csst.log` in the data folder (the console is invisible in a packaged app), and the
desktop window shows "csst.at fallback unavailable" with the reason. A player the fallback couldn't check gets a note
saying so, not "profile isn't public". `blocked` is csst.at turning the request away (a Cloudflare check, HTTP 429, 403 or
503); `classifyHttp()` and `classifyRequestError()` map what actually happened to the kinds. `layout` is csst.at answering
with a page that has no Leetify section and isn't a profile page either (`csstPageKind()`): the site was redesigned, and the
parser must not take that for "csst.at has no data on this player". Problems that can clear up by
themselves (`site-unreachable`, `blocked`, `timeout`) are asked again later; the others are not. When the whole site is the
problem, the remaining players of that lookup are not asked: the next request would only get the same answer.

Checks: CI runs `node tools/check-wreq.mjs release/<platform>-unpacked/resources` on the **packaged** app. The app's own
Electron, run as plain Node (`ELECTRON_RUN_AS_NODE`), loads wreq-js from `app.asar` and makes a request to a local server,
which covers the `asarUnpack` entries, the platform's native package and Electron's own ABI.

### csst.at HTML parser (`src/main/csst-parse.ts`)

Pure JS function that parses csst.at's Leetify HTML (the Leetify section of the profile page; the old HTMX fragment has the same elements) into a `LeetifyProfile`. No native or Electron dependencies —
its caller is `csst-scrape.ts`, which re-exports it. Extracts aim, utility,
rating, preaim, reaction time, headshot kills (csst.at's "HS kills", the share of kills that were headshots: not the
API's headshot accuracy, so it goes into `stats.headshot_kill_percentage` and is scored on its own range),
spray accuracy, counter-strafing ratio, and total games from the HTML by matching element IDs like `leetify-aim-{steamId}`.
The accuracy element's tooltip (`Spotted enemy: 29.9% / Head: 15.6%`) gives `stats.accuracy_enemy_spotted` and `stats.accuracy_head`,
found by label; the win rate (`leetify-winrate-…`, "43%") becomes the 0-1 fraction `PlayerMetrics.winrate` is. With them the card shows "Headshot accuracy" (headshot kills only when there is no accuracy) and the reputation can
use head accuracy, spotted accuracy and the "moving" check for csst.at players too.
It reads each element's visible text only (tags and their attributes dropped, nested elements of the same name skipped, and
everything from the pro comparison on: aim, preaim and time to damage also hold a "Beats 33/33 pros" line and a gauge) and takes
the last number in it. The number of matches has no element on the profile page: it comes from the pro data's `"games":30`. That matters because csst.at wraps aim, preaim and time to damage in a "compare with pros" button that holds an
icon (`stroke-width="1.75"`) and a `data-pro-distribution` attribute full of numbers; reading those as stats gave 1.75 for all three.
`fixtures/csst-profile-page.html` is the Leetify section of a real profile page (a made-up Steam ID, the pro lists in those
attributes cut short; `test/csst-parse-profile-page.test.ts`), and `fixtures/csst-leetify-extra.html` a copy of an answer of the old
fragment: when csst.at changes its markup, save the page with `npm run probe:csst -- <steamid> --save page.html`, cut it down the same
way and run the tests.
The profile is marked `source: "csst.at"`: csst.at shows at most the last 30 matches, so assess.ts counts 30 matches there
as a full sample (50 for the API). csst.at sends no positioning rating, so the reputation's `lopsided` signal compares the
aim rating with utility alone (against a range moved up by 5 points, because one rating varies more than the mean of two).

### Scoring System

Two independent scores computed from the same Leetify profile:

#### Performance Class (`src/main/assess.ts`)

**Question**: "How far above average does this player perform?"

**Signals**:
- Leetify rating (50% weight) — from recent matches or overall rating
- Aim rating (35% weight)
- Clutch rating (15% weight)

**Two numbers from the same signals**:
- *Performance* (the card, 0–100): 50 is the median player, 100 the best, 0 the worst. It looks both ways: the mean rating over 6, the aim rating (Leetify sets the average to 50) and the clutch rating over 0.21 are each measured from the median, with the weights above. Thin data pulls it towards 50. It says how well someone plays, not how odd that is.
- *Outlier score* (`detail.outlier`, 0–100): how far above average the signals are, 0 for everyone at or below the average. The class is decided on this, and the flagged list is sorted by it.

**Classes**: NORMAL, ELEVATED, HIGH, VERY_HIGH, INSUFFICIENT_DATA

**Rules**:
- One strong number alone never flags a player — signals must agree
- VERY_HIGH requires both rating AND aim signals to be strong
- Score is discounted for thin data (few matches)
- Not evidence of cheating — top players, pros, and smurfs score high too

#### Reputation Score (`src/main/reputation.ts`)

**Question**: "How implausible do the numbers look, given the player's skill and rank?"

**Signal families**:
- **Mechanics**: extreme values for rank (aim rating and reaction time count most, then preaim, headshot accuracy, headshot kills (csst.at data only), spray and spotted accuracy, opening duels, counter-strafing). The ranges are the pros' stats; a lower Premier rating or FACEIT level slides them down by half the gap to the average player of that rank (`src/main/rank-means.ts`, Leetify's Performance Metric Tool, September 2026). Premier 20k and up counts as the top, because those averages are skewed by cheating accounts.
- **Coherence**: stats that contradict each other (high aim but low positioning/utility, high headshot accuracy but low stopping)
- **Trajectory**: sudden improvements, a high mean rating with almost no below-average matches, unnaturally steady reaction times, FACEIT vs non-FACEIT divergence

**Tiers**: TRUSTED, NORMAL, WATCH, SUSPICIOUS, VERY_SUSPICIOUS, BANNED, UNKNOWN

**Rules**:
- A ban on record decides everything (BANNED, score 0)
- Worst tiers require two active families
- Score is 0–100 (100 = nothing unusual)
- Not proof of cheating — only a ban is hard evidence

### Overlay (`src/renderer/overlay.tsx`)

Transparent, click-through window on top of CS2:
- Shows player list grouped by team (CT → T → unknown)
- Appears automatically in warm-up, hides when match goes live
- Shift+F2: show the player list (opens it over an open F6 or F7 card; hides the overlay when the list itself is showing)
- F6: cycle through player cards (one at a time). The matches row reads "Leetify matches" for a player from the API and "Matches/Win rate" (`30 / 43%`) for one from csst.at
- F7: show flagged players, two cards to a column. The first two go down the first column, the next two down a new column to its right, and so on, as many columns as the screen is wide enough for; players that don't fit are counted ("+4 more flagged players")
- Shift+F6: step backward through cards
- These are the defaults. The four keys can be changed in Settings (not with Overwolf)
- Plays siren when HIGH/VERY_HIGH player detected
- Size: nothing in a click-through window can be scrolled, so the window is as big as the page. The page measures its box (a `ResizeObserver` in `overlay.tsx`) and tells the main process (`Bridge.setOverlaySize`, IPC `overlay:size`), which sets the window's content size (`main/overlay-window.ts`) from the window's fixed top-left corner, never beyond the work area. The page's own width is fixed (368 px, or the F7 columns: `shared/overlay-layout.ts`), never the window's, so the window and the page can't chase each other. A page taller than the screen is cut off at the bottom
- Wayland (`main/display-backend.ts`): measured with Electron 42 (Chromium 148) under a Wayland compositor. In a Wayland session Electron starts as a native Wayland app, and only the command line (`--ozone-platform=x11`) changes that: `app.commandLine.appendSwitch("ozone-platform", ...)` from the main script and `ELECTRON_OZONE_PLATFORM_HINT` have no effect. On native Wayland `setIgnoreMouseEvents(true)` and `setShape()` leave the surface's input region as big as the window (the Wayland log shows no new `set_input_region`), so clicks don't go through, and a window can't place itself or stay on top. Through XWayland the input region shrinks to one pixel, as on X11. So in a Wayland session with XWayland (`DISPLAY` set) the app starts itself again with `--ozone-platform=x11` before it takes the single-instance lock (the argument makes the second start keep going: no loop); without XWayland, or with `CS2CLEAN_OZONE_PLATFORM=wayland|auto`, it stays on native Wayland and the overlay mode is "none" with a note in the window. The diagnostics have a `display:` line. Not checked: how each compositor stacks an XWayland "above" window over a fullscreen game, and whether the global hotkeys fire while a native Wayland window has the focus (XWayland's key grabs only see keys while an X11 window has it)
- Click-through: `keepClickThrough()` (`main/click-through.ts`) calls `setIgnoreMouseEvents(true)` when the overlay is created and after every show. On Linux (X11) Electron makes the window's input region one pixel big; Cinnamon's window manager (Muffin) undoes that in the moments after it maps the window, so a call made before the show or right after `showInactive()` is lost. The call is therefore repeated at 50, 150, 400, 1000 and 2500 ms after each show (Windows keeps the window style it sets and needs one call)

### Desktop Window (`src/renderer/desktop.tsx`)

Full-featured window for setup and monitoring:
- API key cards: the Leetify key (checked with Leetify before it is saved) and the optional Steam Web API key
- Lobby list with player details, and a note when Steam lists no players: "still looking" at first, then (after 3 minutes) that it is normal on a community server or offline match, or that the player is Invisible (`rosterInvisible`, from ISteamFriends slot 6 `GetFriendPersonaState(you)`: slot 2 `GetPersonaState()` was seen in December 2026 to say Online in every state, slot 6 said Invisible; the diagnostics and `npm run coplay` print the raw values of the read-only calls and what localconfig.vdf's ePersonaState and loginusers.vdf's WantsOfflineMode say, to cross-check)
- "Check a player" form (Steam source): add up to 5 players by SteamID64, SteamID2/3 or a Steam or Leetify profile link. They are added as "Unknown player" and named a moment later (`Controller.addPlayer` → `steam/player-name.ts`): from the Steam Web API's GetPlayerSummaries when a key is saved, else from Steam's mini-profile page; the mini-profile page also stands in when the API can't be reached or turns the key down, but not when the API answers that Steam has no such player. The name goes onto the row through `GameSource.setPlayerName`, which republishes the match. A player who is taken off the list meanwhile, or a controller that has stopped, just drops the name. Neither source knowing them leaves "Unknown player" (a row still shows Leetify's name for them).
- Settings panel (the four hotkeys, siren toggle, test and ignore list, start with Windows, open Steam's friends list automatically, check for updates)
- Leetify status indicator
- csst.at fallback status: shown only when it can't be used, with the reason
- Update banner when GitHub has a newer release

## Data Flow

```
Game Source → MatchState → Controller → LobbyService → LeetifyClient
                                                    ↓
                                              Player Profiles
                                                    ↓
                                    assessProfile() + assessReputation()
                                                    ↓
                                               LobbyRow[]
                                                    ↓
                                    IPC → Renderer (Desktop + Overlay)
```

## Settings

Stored in `%APPDATA%\CS2Clean` (Windows), `data` beside `CS2Clean.exe` (the portable zip, see "Portable build") or `~/.config/CS2Clean` (Linux):

```typescript
interface Settings {
  leetifyKey?: string | null;      // Encrypted with the OS keychain; plain text only when none is available
  steamApiKey?: string | null;     // Optional, encrypted: friendship badges, and friend names for `status`
  siren?: boolean;                  // Default: true
  autoOpenFriendsList?: boolean;    // Open Steam's friends list window when needed. Default: true
  hotkeys?: Partial<Hotkeys>;       // Custom hotkeys
}
```

**Hotkey format**: Electron accelerators (e.g., "Shift+F2", "Ctrl+Alt+K")
**Constraints**: Letters and digits require Ctrl or Alt (to avoid blocking typing)

**Siren ignore list**: a text file of its own, `siren-ignore.txt` in the same folder, not a setting in `settings.json`. A person edits it by hand, so it is plain text: one SteamID per line (`parseSteamInput` reads SteamID64, SteamID2, SteamID3 and `/profiles/` or Leetify links; a custom `/id/name` link needs a lookup at Steam and is reported instead), `#` comments, and a label after an ID. `main/siren-ignore.ts` makes the file with instructions in it when there is none, and `SirenIgnoreList.ids()` re-reads it when its size or time has changed (a missing file is an empty list; a file that can't be read just now keeps the last list). The `Controller` takes it as a dependency (`sirenIgnore`) and asks only when a siren is about to go off: `checkAlerts()` drops the listed players from the flagged ones and does not mark them as announced, so a player taken off the list mid-match sets the siren off at the next update. The list affects the siren only: a listed player keeps their class and reputation, and the Test button ignores it. **Settings > Ignore list** (`siren:open-ignore-list`) opens the file with `shell.openPath`, or shows it in the file manager when no program opens `.txt`.

## Build and Distribution

### Build Pipeline

```
TypeScript → Vite (renderer) + tsc (main) → Electron
                                              ↓
                                    electron-builder
                                              ↓
                         Windows: NSIS installer + portable .zip
                         Linux: AppImage + tar.gz
```

The release workflow checks the packaged wreq-js afterwards (`tools/check-wreq.mjs`). wreq-js adds one native library of
about 9 MB for the platform being built.

### Package Verification

```bash
npm run check:package    # verify a packaged app's asar contains expected files
```

Runs `electron-builder --linux dir --x64` to create a dir output, then `tools/check-package.mjs` inspects the
`app.asar`: the file named by `package.json`'s `main` must be in it, and every relative `require()` in the app's own
code (`dist/**/*.js`) must point at a file that made it into the archive (the installer once left out `dist/shared`).
Useful for catching packaging regressions before publishing.

### Portable build

The portable build is a zip of the unpacked app (`npm run dist:zip`), not electron-builder's single-file `portable` target. That target unpacks the whole app into `%TEMP%` on every launch and deletes it when the app exits, so a "Start with Windows" entry pointed at a path that no longer existed after exit, and there was no folder to delete.

- `npm run dist:zip` adds `tools/portable/portable.txt` next to `CS2Clean.exe` (`-c.win.extraFiles…` on the command line). It is a separate build from `npm run dist`, so the installer never contains the marker. electron-builder puts no top-level folder in a Windows zip, so the README tells people to extract it into a folder of its own.
- `main/portable.ts`: when the marker is beside the exe, `main.ts` creates `data` there and points both `userData` and `sessionData` at it, before the single-instance lock. That covers `settings.json`, `gsi.json`, `csst.log`, recordings and Chromium's own storage. If the folder can't be created (a read-only place), the app falls back to `%APPDATA%\CS2Clean`.
- The exe's path is stable, so "Start with Windows" works. Windows matches the entry by path, so a moved folder needs it switched off and on again.
- The one file outside the folder is `gamestate_integration_cs2clean.cfg` in CS2's `cfg` folder.
- Dropping a `portable.txt` next to the exe of an installed app does the same for that copy.

### Release Tags

Push a tag to trigger the GitHub Actions workflow:
```bash
git tag cs2clean-v0.2.0
git push origin cs2clean-v0.2.0
```

The workflow can also be started by hand (Actions > cs2clean-release > Run workflow) with a version number. Untick **Create the GitHub release** for a build-only test run: it builds, tests, checks the packaged wreq-js and uploads the installers as workflow artifacts, with no tag and no release. Never reuse the number of a published release with the box ticked: that release's files would be replaced.

The Windows and Linux jobs only build and upload their installers as workflow artifacts. A final `publish` job creates the GitHub release from them, and it runs only when both builds passed, so a release never lacks one platform. If a build fails, fix it and use **Re-run failed jobs**: the passing platform's artifacts are kept and `publish` runs once the failed job succeeds.

Artifacts:
- `CS2Clean-Setup-<version>.exe` — NSIS installer (Windows)
- `CS2Clean-<version>-portable.zip` — portable build (Windows): extract into a folder of its own, see "Portable build"
- `CS2Clean-<version>.AppImage` — AppImage (Linux)
- `cs2clean-<version>.tar.gz` — tarball (Linux; named after the package, so lowercase)

## Testing

```bash
npm test      # Run vitest tests
npm run typecheck  # TypeScript type checking
```

**Test setup**: `test/setup.ts` runs before every test file. It points `CS2CLEAN_CSST_ORIGIN` at a closed local port, so
a test that reaches the fallback without a stand-in gets a fast "site-unreachable" status and never touches the real
csst.at. Tests of the fallback itself point it at a local server of their own.

**Test coverage**: controller, assess, reputation, leetify, hotkeys, lobby, and the Steam source and friend finding: `steam.test.ts`, `steam-ui.test.ts`, `capabilities.test.ts`, `friends-window.test.ts`, `console-log.test.ts`, `name-match.test.ts`, `friend-names.test.ts`, `status-friends.test.ts`, `miniprofile.test.ts`, `player-name.test.ts` and `profile-friends.test.ts`, among others. Run `npm test` for the current count.

**csst.at fallback tests**: `test/csst-scrape.test.ts` runs the real wreq-js against a local server standing in for csst.at:
the request's headers, the order and pause between players, 404s, partial failures, a Cloudflare check, a rate limit,
an unreachable site, the log and the status listeners, plus `classifyHttp()` and `classifyRequestError()`.

**Replay fixture**: `fixtures/premier-mirage.jsonl` — hand-written test data for replay mode without CS2.

**Console fixture**: `fixtures/console-status.log` — a real `status` block as CS2 wrote it to `console.log` (names replaced), for the parser tests.

## Key Design Decisions

1. **No game injection**: The overlay is an ordinary transparent window kept on top of the game. Nothing reads or modifies CS2's memory.

2. **Two scores, different questions**: Performance class measures how far above average a player performs (the card's Performance number puts the median player at 50); reputation score measures how implausible their stats look for their rank.

3. **Signal agreement**: One strong number alone never flags a player. The worst tiers require two active signal families.

4. **Friend finding from several imperfect sources**: The coplay list leaves out your friends, and nothing the Steam client gives a non-game process (server address, lobby, rich presence) says which match a friend is in. So the app combines what each setup allows, exact where it can be (`status` names), live where it can be (Steam's friends list over the debug port), and a marked guess otherwise (mini-profile). None needs injection: the app only reads a local port and a log file, and the only `steam://` address it ever asks the system to open is `steam://open/friends`. Each source fails closed, exact sources always win over guesses, and the window says what would help when no source can find a friend whose slot is empty. See "Finding friends in the match".

5. **csst.at fallback without a browser**: When Leetify's API returns "not found", the app fetches profiles from csst.at with wreq-js, which sends Chrome's TLS and HTTP/2 handshake from inside the app (see "csst.at fallback"). When it can't, the window says so and why.

6. **GSI config auto-write**: The app writes `gamestate_integration_cs2clean.cfg` into CS2's `cfg` folder at every start, when the file is missing or its content has changed (CS2 reads it only when it starts, so a CS2 that is already running needs one restart).

7. **Process isolation**: Steam coplay reading runs in a separate utility process to prevent Steam client quirks from crashing the app.

8. **Encrypted API keys**: The Leetify and Steam Web API keys are encrypted with the OS keychain (Windows DPAPI, Linux desktop keyring), and stored as plain text only when none is available.
