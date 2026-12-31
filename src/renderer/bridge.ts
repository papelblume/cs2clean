// The app's API as the windows see it. Inside the app it comes from the preload script; in a plain
// browser (`npm run dev:ui`) a simulation stands in, so every screen can be looked at without the app.
// Pick a screen with ?screen=nokey | lobby | detail | player | waiting | community | problem | hint (default: lobby).

import { DEFAULT_HOTKEYS, hotkeyProblem } from "../shared/hotkeys";
import { cycleStep, visibleOrder } from "../shared/lobby-order";
import { pressViewKey } from "../shared/overlay-keys";
import type { PlayerReputation } from "../shared/reputation-types";
import type { AppState, Bridge, LobbyRow, MatchSummary, PlayerDetail, PlayerMetrics } from "../shared/types";

declare global {
  interface Window {
    cs2clean?: Bridge;
  }
}

const ROSTER: [string, "T" | "CT", LobbyRow["classification"], number, LobbyRow["status"]][] = [
  ["Nova", "CT", "NORMAL", 30, "ok"],
  ["Kestrel", "CT", "NORMAL", 18, "ok"],
  ["mintleaf", "CT", "INSUFFICIENT_DATA", 3, "ok"],
  ["Oberon_7", "CT", "ELEVATED", 28, "ok"],
  ["pixelwolf", "CT", "NORMAL", 30, "ok"],
  ["Brakk", "T", "VERY_HIGH", 30, "ok"],
  ["n0va", "T", "VERY_HIGH", 0, "ok"],
  ["sundial", "T", null, 0, "loading"],
  ["Tamsin", "T", null, 0, "no-steam-id"],
  ["quietfox", "T", "NORMAL", 33, "ok"],
  ["late_joiner", "CT", null, 0, "skipped"],   // beyond the first 10 players: not looked up
  ["late_joiner2", "T", null, 0, "skipped"],
];

/** Fake friendship groups for dev mode: Nova/Kestrel/Oberon are friends, Brakk/n0va are friends. */
const FAKE_GROUPS: Record<number, { groupId: string | null; groupName: string | null }> = {
  0: { groupId: "group-alpha", groupName: "3 friends" },  // Nova
  1: { groupId: "group-alpha", groupName: "3 friends" },  // Kestrel
  3: { groupId: "group-alpha", groupName: "3 friends" },  // Oberon_7
  5: { groupId: "group-beta", groupName: "2 friends" },   // Brakk
  6: { groupId: "group-beta", groupName: "2 friends" },   // n0va
};

/** Fake Steam profile countries for dev mode; some players show none. */
const FAKE_COUNTRIES: Record<string, string> = {
  Nova: "SE", Kestrel: "FI", Oberon_7: "BR", pixelwolf: "US", Brakk: "DE", n0va: "PL", sundial: "JP", quietfox: "CA",
};

/** A typical player's Leetify numbers (as the API sends them), with overrides. */
const metrics = (o: Partial<PlayerMetrics> = {}): PlayerMetrics => ({
  leetify: 0.4, aim: 48.2, positioning: 47.9, utility: 45.1, clutch: 0.02, opening: -0.01,
  preaim: 11.8, reactionMs: 612, headAccuracy: 15.2, headshotKills: null, sprayAccuracy: 34.7,
  spottedAccuracy: 38.5, counterStrafing: 68.4,
  ctOpeningDuel: 47, tOpeningDuel: 46, premier: 14800, faceit: 7, faceitElo: 1840, totalMatches: 420, winrate: 0.55, ...o,
});

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const matchesOf = (avgRating: number, strongShare: number, ratings: number[]): MatchSummary => ({
  count: 30, avgRating, strongShare,
  recent: ratings.map((rating, i) => ({ map: ["de_mirage", "de_ancient", "de_inferno", "de_nuke", "de_dust2"][i % 5], rating, playedAt: daysAgo(1 + i * 2) })),
});

const DETAIL: Record<string, PlayerDetail> = {
  Brakk: {
    score: 99, outlier: 91, levels: { rating: "HIGH", aim: "HIGH", clutch: "MEDIUM" },
    metrics: metrics({ leetify: 7.1, aim: 98.3, positioning: 31.2, utility: 12.5, clutch: 0.24, opening: 0.09, preaim: 3.1, reactionMs: 290,
                       headAccuracy: 54.8, sprayAccuracy: 69.2, counterStrafing: 41.3, ctOpeningDuel: 71, tOpeningDuel: 70, premier: 9000, faceit: 10, faceitElo: 2870, totalMatches: 61 }),
    source: "leetify",
    matches: matchesOf(7.8, 0.87, [9.4, 6.1, 8.2, 7.7, 8.9]),
  },
  Oberon_7: {
    score: 74, outlier: 44, levels: { rating: "MEDIUM", aim: "MEDIUM", clutch: "LOW" },
    metrics: metrics({ leetify: 3.1, aim: 71.2, positioning: 62.5, utility: 55.4, clutch: 0.1, preaim: 6.9, reactionMs: 520, headAccuracy: 41.2, premier: 22300, faceit: null, faceitElo: null, totalMatches: 380 }),
    source: "leetify",
    matches: matchesOf(3.1, 0.4, [4.4, 1.2, 3.9]),
  },
  // A private profile: the card is built from the aggregates alone, with no match rows.
  Kestrel: {
    score: 69, outlier: 31, levels: { rating: "MEDIUM", aim: "MEDIUM", clutch: "LOW" },
    metrics: metrics({ leetify: 2.4, aim: 66.3, clutch: 0.09, premier: null, faceit: 5, faceitElo: 1250, totalMatches: 912 }),
    source: "leetify",
    matches: null,
  },
  // A player from the csst.at fallback: no ranks, no match list, and the win rate goes on the matches row.
  pixelwolf: {
    score: 58, outlier: 21, levels: { rating: "MEDIUM", aim: "MEDIUM", clutch: "LOW" },
    metrics: metrics({ leetify: 1.1, aim: 55.4, positioning: null, utility: 51.1, clutch: null, opening: null, preaim: 8.6, reactionMs: 585, headAccuracy: 15.6, headshotKills: 41.4,
                       sprayAccuracy: 17.7, spottedAccuracy: 29.9, counterStrafing: 69.6, ctOpeningDuel: null, tOpeningDuel: null, premier: null, faceit: null, faceitElo: null, totalMatches: 30, winrate: 0.43 }),
    source: "csst.at",
    matches: null,
  },
};

/** What an unremarkable player's card looks like; everyone without their own entry above gets it. */
const ordinary = (): PlayerDetail => ({
  score: 52, outlier: 12, levels: { rating: "LOW", aim: "LOW", clutch: "LOW" }, metrics: metrics(), source: "leetify", matches: matchesOf(0.4, 0.1, [-1.2, 2, 0.4]),
});

const REPUTATION: Record<string, PlayerReputation> = {
  Brakk: {
    score: 14, tier: "VERY_SUSPICIOUS", confidence: 1,
    reasons: ["Crosshair placement (3.1°) is unusually tight for this rank", "Time to damage (290 ms) is unusually fast for this rank",
              "Aim rating 98 but positioning 31 and utility 13"],
  },
  Oberon_7: { score: 58, tier: "WATCH", confidence: 0.9, reasons: ["Head accuracy (41.2%) is unusually high for this rank"] },
  n0va: { score: 0, tier: "BANNED", confidence: 1, reasons: ["Ban on record (faceit) since 2026-08-14"] },
};
const TRUSTED: PlayerReputation = { score: 100, tier: "TRUSTED", confidence: 1, reasons: [] };

function simulated(): Bridge {
  const screen = new URLSearchParams(location.search).get("screen") ?? "lobby";
  const inGame = screen === "lobby" || screen === "detail" || screen === "player" || screen === "hint";
  // ?fallback=off previews the window with the csst.at fallback unavailable.
  const fallbackOff = new URLSearchParams(location.search).get("fallback") === "off";
  const rows: LobbyRow[] = inGame ? ROSTER.map(([name, side, classification, totalMatches, status], slot) => ({
    slot, name, side, classification, totalMatches, status, isLocal: slot === 0,
    detail: DETAIL[name] ?? (totalMatches >= 20 ? ordinary() : null),
    reputation: REPUTATION[name] ?? (totalMatches >= 20 ? TRUSTED : null),
    note: status === "skipped" ? "Not checked: only the first 10 players of a lobby are looked up"
      : classification === "INSUFFICIENT_DATA" ? "Only 3 Leetify matches" : name === "n0va" ? "Ban on record (faceit) since 2026-08-14" : null,
    steamId: status === "no-steam-id" ? null : String(76561198000000001n + BigInt(slot)),
    groupId: FAKE_GROUPS[slot]?.groupId ?? null,
    groupName: FAKE_GROUPS[slot]?.groupName ?? null,
    country: status === "skipped" ? null : FAKE_COUNTRIES[name] ?? null,
  })) : [];
  let state: AppState = {
    version: "1.0.0",
    leetify: {
      hasKey: screen !== "nokey",
      reachable: true,
      fallback: fallbackOff
        ? { working: false, reason: "The csst.at fallback's network library (wreq-js) couldn't be loaded on this system: invalid ELF header." }
        : { working: true, reason: null },
    },
    steam: { hasKey: false },
    notice: null,
    game: {
      source: "steam",
      running: inGame || screen === "waiting" || screen === "community" || screen === "late" || screen === "invisible",
      rosterUnavailable: screen === "community" || screen === "late", // ?screen=late: Steam hasn't listed the players yet
      rosterGaveUp: screen === "community",
      rosterInvisible: screen === "invisible", // ?screen=invisible: set to Invisible in Steam
      problem: screen === "problem"
        ? "Steam isn't running (or isn't signed in). Start Steam and try again."
        : null,
      hint: screen === "hint"
        ? "Friends of yours are playing CS2. Run `status` in the CS2 console to find the ones in your match (tip: `bind <key> status` once, then press that key)."
        : null,
    },
    match: inGame ? { map: "de_mirage", mode: "premier", phase: "warmup" } : null,
    lobby: {
      rows,
      updatedAt: inGame ? new Date().toISOString() : null,
      error: null,
      cycle: visibleOrder(rows).map((r) => r.slot), // the real app also puts API players before scraped ones
    },
    overlay: {
      hotkey: DEFAULT_HOTKEYS.lobby, detailHotkey: DEFAULT_HOTKEYS.detail, cycleHotkey: DEFAULT_HOTKEYS.cycle, previousHotkey: DEFAULT_HOTKEYS.previous, mode: "window", visible: false,
      view: screen === "detail" ? "detail" : screen === "player" ? "player" : "lobby", focusSlot: screen === "player" ? 1 : null, siren: true,
    },
    hotkeysEditable: true,
    startWithWindows: false,
    autoOpenFriendsList: true,
    alert: { seq: 0, names: [] },
    update: { available: false, remoteVersion: null, checked: false },
  };
  const listeners = new Set<(s: AppState) => void>();
  const set = (patch: Partial<AppState>) => {
    state = { ...state, ...patch };
    listeners.forEach((l) => l(state));
  };
  /** The same walk through the players as the real controller's F6 / Shift+F6. */
  const step = (dir: 1 | -1) => {
    const o = state.overlay;
    const next = cycleStep(state.lobby.cycle, o.focusSlot, dir, o.visible && o.view === "player");
    set({ overlay: next.hide ? { ...o, visible: false, focusSlot: null } : { ...o, visible: true, view: "player", focusSlot: next.slot } });
  };
  return {
    getState: async () => state,
    onState: (l) => (listeners.add(l), () => listeners.delete(l)),
    setApiKey: async (key) => (set({ leetify: { ...state.leetify, hasKey: key.trim() !== "" } }), key.trim() !== ""),
    clearApiKey: async () => set({ leetify: { ...state.leetify, hasKey: false } }),
    setHotkey: async (which, hotkey) => {
      const problem = hotkeyProblem(hotkey);
      const field = { lobby: "hotkey", detail: "detailHotkey", cycle: "cycleHotkey", previous: "previousHotkey" }[which];
      set(problem ? { notice: problem } : { notice: null, overlay: { ...state.overlay, [field]: hotkey } });
      return !problem;
    },
    resetHotkeys: async () => (set({ overlay: { ...state.overlay, hotkey: DEFAULT_HOTKEYS.lobby, detailHotkey: DEFAULT_HOTKEYS.detail, cycleHotkey: DEFAULT_HOTKEYS.cycle, previousHotkey: DEFAULT_HOTKEYS.previous } }), true),
    pauseHotkeys: async () => {},
    setStartWithWindows: async (on) => set({ startWithWindows: on }),
    setAutoOpenFriendsList: async (on) => set({ autoOpenFriendsList: on }),
    rescan: async () => {},
    copyDiagnostics: async () => {},
    // The same answer as the real controller's (shared/overlay-keys.ts).
    toggleOverlay: async () => set({ overlay: pressViewKey(state.overlay, "lobby") }),
    toggleDetail: async () => set({ overlay: pressViewKey(state.overlay, "detail") }),
    setOverlaySize: async () => {}, // the browser has no overlay window to resize
    cyclePlayer: async () => step(1),
    previousPlayer: async () => step(-1),
    setSiren: async (siren) => set({ overlay: { ...state.overlay, siren } }),
    testSiren: async () => set({ alert: { seq: state.alert.seq + 1, names: [] } }),
    openSirenIgnoreList: async () => {},
    openPlayer: async () => {},
    addPlayer: async (input) => input.trim() !== "",
    removePlayer: async () => {},
    openLeetify: async () => {},
    openDeveloperPage: async () => {},
    openSteamDeveloper: async () => {},
    setSteamApiKey: async (key) => (key.trim() !== ""),
    clearSteamApiKey: async () => {},
    updateCheck: async () => ({ status: "current" }),
    openReleases: async () => {},
  };
}

export const bridge: Bridge = window.cs2clean ?? simulated();
