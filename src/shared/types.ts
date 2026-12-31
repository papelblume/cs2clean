// State shared by the main process and the windows (desktop window and in-game overlay).

import type { PlayerReputation } from "./reputation-types";
import type { UpdateResult } from "../main/update-checker";

/**
 * Classes from a player's public Leetify data: the more severe of how far above average they perform
 * (main/assess.ts) and how implausible their stats look (main/reputation.ts, bans included). They are never
 * "cheater" and never a probability.
 */
export type EvidenceClass = "NORMAL" | "ELEVATED" | "HIGH" | "VERY_HIGH" | "INSUFFICIENT_DATA";

export type Side = "T" | "CT";

/** One player in the current match, as the game reports it. */
export interface RosterPlayer {
  /** Position in Overwolf's roster (roster_0 .. roster_N). */
  slot: number;
  name: string;
  /** SteamID64 as a string. Null when the game didn't give one (bots, or a roster Overwolf couldn't fill). */
  steamId: string | null;
  side: Side | null;
  isLocal: boolean;
  /** How a friend was found when that was a guess: "profile" is the mini-profile fallback, whose text can be ten minutes
   * old. Absent for everyone Steam's players list, `status` or the friends list placed in the match. */
  via?: "profile" | "manual";
}

/** Map phase from the game: warm-up, then live once the match starts. */
export type MatchPhase = "warmup" | "live" | "intermission" | "gameover";

export interface MatchState {
  map: string | null;
  mode: string | null;
  phase: MatchPhase | null;
  localSteamId: string | null;
  players: RosterPlayer[];
  /**
   * The game is in a map but Steam has listed no players for it, and has had time to: a community server or an offline
   * match, which don't report their players to Steam. Set by the Steam source only; manual players don't change it.
   */
  rosterUnavailable?: boolean;
  /** rosterUnavailable, and for a few minutes now: no longer "Steam may still be filling its list". */
  rosterGaveUp?: boolean;
  /** Steam says the player is Invisible and lists nobody: Steam doesn't add a match's players to its list then. */
  rosterInvisible?: boolean;
}

/** "skipped": beyond the first players of a big lobby, which are the only ones looked up (see main/lobby.ts). */
export type RowStatus = "loading" | "ok" | "no-steam-id" | "error" | "skipped";

export type AxisLevel = "LOW" | "MEDIUM" | "HIGH";

/**
 * Leetify's own numbers for a player, exactly as the Public API sends them (never rescaled or renamed, as
 * Leetify's developer guidelines ask), or null where the API sent none. The units are the API's: the ratings
 * have none, percentages are 0-100, preaim is degrees, reaction time is milliseconds.
 */
export interface PlayerMetrics {
  /** ranks.leetify: the overall Leetify rating. */
  leetify: number | null;
  aim: number | null;
  positioning: number | null;
  utility: number | null;
  clutch: number | null;
  opening: number | null;
  /** stats.preaim, shown as "Crosshair placement". */
  preaim: number | null;
  /** stats.reaction_time_ms, shown as "Time to damage". */
  reactionMs: number | null;
  /** stats.accuracy_head: the share of shots that hit the head. From the Leetify API, and from the "Head" figure in csst.at's accuracy tooltip. */
  headAccuracy: number | null;
  /** The share of kills that were headshots (csst.at's "HS kills"). A different metric from headAccuracy; csst.at data only. */
  headshotKills: number | null;
  sprayAccuracy: number | null;
  spottedAccuracy: number | null;
  counterStrafing: number | null;
  ctOpeningDuel: number | null;
  tOpeningDuel: number | null;
  premier: number | null;
  /** ranks.faceit: the FACEIT skill level, 1 to 10. */
  faceit: number | null;
  /** ranks.faceit_elo: the FACEIT Elo. */
  faceitElo: number | null;
  /** The matches the profile covers. */
  totalMatches: number | null;
  /** Win rate (0-1 fraction, e.g. 0.55 = 55%). */
  winrate: number | null;
}

/** What the newest matches say, from the per-match data of a public profile. Ours, computed from Leetify's numbers. */
export interface MatchSummary {
  /** Matches that went into it (the newest 30 at most). */
  count: number;
  /** Their average Leetify rating, in the units Leetify's website shows (+5.0 is a strong match). */
  avgRating: number;
  /** Share (0-1) of them with a strong rating. */
  strongShare: number;
  /** The newest few, newest first. */
  recent: { map: string | null; rating: number; playedAt: string | null }[];
}

/** The overlay's extended card (F6 and F7): any player with some rating data. */
export interface PlayerDetail {
  /**
   * The Performance number on the card, 0-100: 50 is the median player, 100 the best and 0 the worst, going by the
   * Leetify rating, aim and clutch. Ours, not Leetify's. It says how well someone plays, not how odd that is: see `outlier`.
   */
  score: number;
  /** 0-100: how far above average the Leetify rating, aim and clutch are (0 at the average and for everyone below it). The class is decided on this, and the flagged list is sorted by it. */
  outlier: number;
  levels: { rating: AxisLevel; aim: AxisLevel; clutch: AxisLevel };
  metrics: PlayerMetrics;
  /** Where the numbers come from: Leetify's API, or csst.at, the fallback for players Leetify has no profile for. */
  source: "leetify" | "csst.at";
  /** From the per-match data; null when the API sent none (a private profile, or no matches yet). */
  matches: MatchSummary | null;
}

export interface LobbyRow extends RosterPlayer {
  classification: EvidenceClass | null;
  /** The Leetify matches the profile covers (0 when unknown). */
  totalMatches: number;
  status: RowStatus;
  detail: PlayerDetail | null;
  /** The 0-100 reputation score, tier and reasons (main/reputation.ts); null when there was no lookup. */
  reputation: PlayerReputation | null;
  /** Why there is no class (private profile, not on Leetify, rate limit...), for a tooltip. */
  note: string | null;
  /** UUID for the Steam friendship group this player belongs to in the current lobby; null when solo. */
  groupId: string | null;
  /** Group label for display, e.g. "3 friends"; null when solo. */
  groupName: string | null;
  /**
   * The country on the player's Steam profile (ISO 3166-1 alpha-2, e.g. "SE"; main/steam/countries.ts). Null without a
   * Steam Web API key, when the profile shows none, or until Steam has answered.
   */
  country: string | null;
}

export type GameSourceKind = "steam" | "overwolf" | "replay";

export interface AppState {
  version: string;
  leetify: {
    /** An API key is saved (or set in LEETIFY_API_KEY). Lookups also work without one, at stricter rate limits. */
    hasKey: boolean;
    /** null until the first lookup; false when Leetify couldn't be reached. */
    reachable: boolean | null;
    /**
     * The csst.at fallback for players Leetify has no profile for (main/csst-scrape.ts). `working` is null until
     * it has been checked; false when it can't be used, with `reason` in plain words for the window.
     */
    fallback: { working: boolean | null; reason: string | null };
  };
  steam: {
    /** A Steam Web API key is saved. Used for country flags and for grouping friends in the lobby. */
    hasKey: boolean;
  };
  /** Shown once, e.g. "Leetify rejected the API key". */
  notice: string | null;
  game: {
    source: GameSourceKind;
    running: boolean;
    /** Why live data isn't available, in plain words (e.g. no Overwolf developer approval yet). */
    problem: string | null;
    /** A suggestion that isn't a problem, e.g. how to find friends of yours in the match; null when there is none. */
    hint: string | null;
    /** In a map, but Steam has no players list for it (community server or offline match); see MatchState. */
    rosterUnavailable: boolean;
    /** rosterUnavailable for a few minutes: the window stops saying Steam may still list the players. */
    rosterGaveUp: boolean;
    /** Invisible in Steam, so Steam lists no players: the window says to set the status to Online. */
    rosterInvisible: boolean;
  };
  match: { map: string | null; mode: string | null; phase: MatchPhase | null } | null;
  lobby: {
    rows: LobbyRow[];
    updatedAt: string | null;
    error: string | null;
    /** The slots of the players F6 and Shift+F6 step through, in the order they do (see shared/lobby-order.ts). */
    cycle: number[];
  };
  overlay: {
    hotkey: string;
    /** Shows the extended card of the flagged players. */
    detailHotkey: string;
    /** Steps forward through the players one card at a time, flagged or not. */
    cycleHotkey: string;
    /** Steps back through the players the same way. */
    previousHotkey: string;
    /** "overwolf": drawn in the game by Overwolf; "window": a see-through, click-through window on top of
     *  the game (needs CS2 in "Fullscreen Windowed"). */
    mode: "overwolf" | "window" | "none";
    /** Why there is no overlay (mode "none"), when it is known. */
    note?: string;
    visible: boolean;
    view: "lobby" | "detail" | "player";
    /** The slot of the player the "player" view shows; null when none (yet). */
    focusSlot: number | null;
    /** Play a siren when a HIGH player is found in the match. */
    siren: boolean;
  };
  /** The overlay hotkeys can be changed in Settings (the app's own overlay window; not with Overwolf). */
  hotkeysEditable: boolean;
  /** Start with Windows, minimized to the taskbar; null where it isn't offered (not an installed app). */
  startWithWindows: boolean | null;
  /** Open Steam's friends list window when it is closed (only does anything with Steam's debug port on). */
  autoOpenFriendsList: boolean;
  /** Bumped when a HIGH player is found in the current match; the overlay plays the siren on a change. */
  alert: { seq: number; names: string[] };
  /** The newest release GitHub reported: `available` shows the banner; `checked` once GitHub has answered (a failed check is no answer). */
  update: { available: boolean; remoteVersion: string | null; checked: boolean };
}

/** What the windows may ask the main process to do (exposed by the preload script). */
export interface Bridge {
  getState(): Promise<AppState>;
  onState(listener: (state: AppState) => void): () => void;
  /** Checks the key with Leetify and saves it when accepted; false (with a notice) when not. */
  setApiKey(key: string): Promise<boolean>;
  clearApiKey(): Promise<void>;
  /** Changes one overlay hotkey (an Electron accelerator such as "Shift+F2"); false if it can't be used. */
  setHotkey(which: "lobby" | "detail" | "cycle" | "previous", hotkey: string): Promise<boolean>;
  resetHotkeys(): Promise<boolean>;
  setStartWithWindows(on: boolean): Promise<void>;
  setAutoOpenFriendsList(on: boolean): Promise<void>;
  /** Turns the hotkeys off while Settings waits for a key press, so the press reaches the page. */
  pauseHotkeys(paused: boolean): Promise<void>;
  /** Reads the match's players again now (Steam's players list) instead of at the next scheduled read. */
  rescan(): Promise<void>;
  /** Puts the diagnostics (version, system, what the app saw of Steam's players list; no names or IDs) on the clipboard. */
  copyDiagnostics(): Promise<void>;
  toggleOverlay(): Promise<void>;
  toggleDetail(): Promise<void>;
  /**
   * The overlay page tells the main process how big it is (its box and margin, CSS pixels) and the overlay window
   * follows: nothing in a click-through window can be scrolled, so the window has to fit the page (shared/overlay-layout.ts).
   */
  setOverlaySize(width: number, height: number): Promise<void>;
  /** Shows the next player's card; after the last player, hides the overlay. */
  cyclePlayer(): Promise<void>;
  /** Shows the previous player's card (the last one to start with); before the first player, hides the overlay. */
  previousPlayer(): Promise<void>;
  setSiren(on: boolean): Promise<void>;
  testSiren(): Promise<void>;
  /** Opens the siren ignore list (a text file of SteamIDs the siren leaves out) in the person's text editor. */
  openSirenIgnoreList(): Promise<void>;
  openPlayer(steamId: string): Promise<void>;
  /**
   * Adds a player by SteamID64, SteamID2/3 or a Steam or Leetify profile link, so the lobby checks them like anyone
   * else, in a match or not (they are the whole list when there is no match). False (with a notice) when the text
   * names no player or the player can't be added.
   */
  addPlayer(input: string): Promise<boolean>;
  /** Takes a player added by hand off the list. */
  removePlayer(steamId: string): Promise<void>;
  /** Opens leetify.com (the "Data Provided by Leetify" link). */
  openLeetify(): Promise<void>;
  /** Opens leetify.com/app/developer (the API key page). */
  openDeveloperPage(): Promise<void>;
  /** Opens steamcommunity.com/dev/apikey in the browser. */
  openSteamDeveloper(): Promise<void>;
  /** Saves a Steam Web API key; returns false if empty. */
  setSteamApiKey(key: string): Promise<boolean>;
  /** Removes the saved Steam Web API key. */
  clearSteamApiKey(): Promise<void>;
  /** Checks for a newer release now (the once-a-day limit is for the automatic check at start-up only). */
  updateCheck(): Promise<UpdateResult>;
  /** Opens the GitHub releases page. */
  openReleases(): Promise<void>;
}
