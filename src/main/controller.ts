// The app's state and flows (API key, lobby lookups, overlay), without any Electron code so it can be
// tested directly. main.ts connects it to windows, IPC and Overwolf.

import { EventEmitter } from "node:events";
import { cleanHotkeys, DEFAULT_HOTKEYS, duplicateHotkey, HOTKEY_NAMES, hotkeyProblem, type HotkeyName, type Hotkeys } from "../shared/hotkeys";
import { cycleStep, listOrder, visibleOrder } from "../shared/lobby-order";
import { isSameMatch } from "../shared/match-identity";
import { describeDisplay } from "./display-backend";
import { pressViewKey } from "../shared/overlay-keys";
import { MAX_MANUAL } from "../shared/lobby-size";
import { parseSteamInput } from "../shared/steam-id";
import type { AppState, LobbyRow, MatchState } from "../shared/types";
import type { GameSource } from "./game/source";
import { LeetifyClient, LeetifyError, lookupLobby, type DataSource, type LookupOptions } from "./leetify";
import { LobbyService, LookupBlocked, type LobbyAnswer, type LobbyOptions } from "./lobby";
import { fetchCountries } from "./steam/countries";
import { validateSteamKey } from "./steam/friends";
import { lookupPlayerName } from "./steam/player-name";
import { resolveVanity } from "./steam/vanity";
import type { UpdateResult } from "./update-checker";

export interface Settings {
  /** The user's Leetify API key (https://leetify.com/app/developer). */
  leetifyKey?: string | null;
  /** The user's Steam Web API key (https://steamcommunity.com/dev/apikey). */
  steamApiKey?: string | null;
  /** Siren when a HIGH player is found (default on). */
  siren?: boolean;
  /** Open Steam's friends list window when it is closed, to find friends in the match (default on). */
  autoOpenFriendsList?: boolean;
  /** Overlay hotkeys chosen in Settings (default Shift+F2, F7 and F6). */
  hotkeys?: Partial<Hotkeys>;
}

export interface SettingsStore {
  load(): Settings;
  save(s: Settings): void;
}

export interface ControllerDeps {
  version: string;
  source: GameSource;
  store: SettingsStore;
  /** A key from the environment (LEETIFY_API_KEY), used when none is saved. */
  envKey?: string | null;
  /** Steam Web API key from STEAM_API_KEY environment variable. */
  steamApiKey?: string | null;
  overlay: AppState["overlay"];
  fetchImpl?: typeof fetch;
  lobby?: LobbyOptions;
  /** Requests to Leetify in flight at once. */
  leetifyConcurrency?: number;
  /** The csst.at fallback; absent in the app (the real one), a stand-in in tests. */
  scrape?: LookupOptions["scrape"];
  /** Registers the overlay hotkeys with the system; returns why it failed (e.g. taken by another program). */
  applyHotkeys?: (h: Hotkeys) => string | null;
  /** Starting with Windows (a login item); absent where it isn't offered. */
  startup?: { get(): boolean; set(on: boolean): void };
  /** The SteamID64s the siren leaves out (the person's siren ignore list); asked only when it is about to go off. */
  sirenIgnore?: () => ReadonlySet<string>;
}

export class Controller extends EventEmitter<{ state: [AppState] }> {
  readonly leetify: LeetifyClient;
  private lobby: LobbyService;
  /** Takes this controller's listeners off the game source; null while they aren't on it (before start(), after stop()). */
  private detachSource: (() => void) | null = null;
  private settings: Settings;
  /** Players the siren already went off for, in the current match. */
  private alerted = new Set<string>();
  /** True from stop() until the next start(): a name that turns up after that has nowhere to go. */
  private stopped = false;
  /** Where each player's data in the current match came from; players without data have no entry. */
  private sources = new Map<string, DataSource>();
  /** The lobby as last announced (null: none); told apart from a new match by isSameMatch. */
  private lastMatch: MatchState | null = null;
  state: AppState;

  constructor(private deps: ControllerDeps) {
    super();
    this.settings = { ...deps.store.load() };
    const key = this.settings.leetifyKey || deps.envKey || null;
    this.leetify = new LeetifyClient(key, deps.fetchImpl);
    const steamKey = this.steamKey;
    this.lobby = this.createLobby();
    this.state = {
      version: deps.version,
      leetify: { hasKey: !!key, reachable: null, fallback: { working: null, reason: null } },
      steam: { hasKey: !!steamKey },
      notice: null,
      game: { source: deps.source.kind, running: false, problem: null, hint: null, rosterUnavailable: false, rosterGaveUp: false, rosterInvisible: false },
      match: null,
      lobby: { rows: [], updatedAt: null, error: null, cycle: [] },
      overlay: { ...deps.overlay, siren: this.settings.siren ?? true },
      hotkeysEditable: !!deps.applyHotkeys,
      startWithWindows: deps.startup ? deps.startup.get() : null,
      autoOpenFriendsList: this.settings.autoOpenFriendsList ?? true,
      alert: { seq: 0, names: [] },
      update: { available: false, remoteVersion: null, checked: false },
    };
  }

  /** A lobby with the options the controller gives it: the Steam key in use now, its calls, and notices for the window. */
  private createLobby(): LobbyService {
    const countries = (ids: string[], key: string) => fetchCountries(ids, key, this.deps.fetchImpl);
    const lobbyOpts = { ...this.deps.lobby, steamApiKey: this.steamKey, countries, onFriendshipError: (count: number) => this.update({ notice: `Steam Web API errors for ${count} player${count > 1 ? "s" : ""}: friendship groups unavailable.` }), onFriendshipKeyError: (msg: string) => this.update({ notice: "Your Steam Web API key is invalid or missing." }) };
    return new LobbyService((ids, onEarly) => this.lookup(ids, onEarly), () => this.publish(), lobbyOpts);
  }

  start(): void {
    if (this.detachSource) return; // already started
    if (this.stopped) {
      // A lobby that was disposed by stop() is finished for good: this one starts empty, and the game source, which
      // announces its match again on every scan, fills it.
      this.lobby = this.createLobby();
      this.publish();
    }
    this.stopped = false;
    this.startHotkeys();
    const src = this.deps.source;
    const onRunning = (running: boolean) => this.update({ game: { ...this.state.game, running } });
    const onProblem = (problem: string | null) => this.update({ game: { ...this.state.game, problem } });
    const onHint = (hint: string | null) => this.update({ game: { ...this.state.game, hint } });
    const onMatch = (m: MatchState) => this.onMatch(m);
    src.on("running", onRunning);
    src.on("problem", onProblem);
    src.on("hint", onHint);
    src.on("match", onMatch);
    this.detachSource = () => {
      src.off("running", onRunning);
      src.off("problem", onProblem);
      src.off("hint", onHint);
      src.off("match", onMatch);
    };
    src.start();
  }

  stop(): void {
    this.stopped = true;
    this.detachSource?.(); // what the source says after this has nowhere to go; start() listens again
    this.detachSource = null;
    this.deps.source.stop();
    this.lobby.dispose();
  }

  /** The csst.at fallback's status (main/csst-scrape.ts): the window shows when it can't be used, and why. */
  setFallback(s: { state: "ready" | "unavailable"; reason: string | null }): void {
    const next = { working: s.state === "ready", reason: s.state === "ready" ? null : s.reason };
    const cur = this.state.leetify.fallback;
    if (cur.working === next.working && cur.reason === next.reason) return;
    this.update({ leetify: { ...this.state.leetify, fallback: next } });
  }

  /**
   * What an update check found: a newer release shows a banner with its version and a link to the releases page, and
   * "up to date" takes a banner down. A check that failed says nothing about either, so the window keeps what it had.
   */
  setUpdateResult(result: UpdateResult): void {
    if (result.status === "failed") return;
    const update = result.status === "available"
      ? { available: true, remoteVersion: result.remoteVersion, checked: true }
      : { available: false, remoteVersion: null, checked: true };
    this.update({ update });
  }

  // ------------------------------------------------------------------ API key

  /** Checks the key with Leetify and saves it when Leetify accepts it. */
  async setApiKey(raw: string): Promise<boolean> {
    const key = raw.trim();
    if (!key) return false;
    const probe = new LeetifyClient(key, this.deps.fetchImpl);
    try {
      if (!(await probe.validateKey())) {
        this.update({ notice: "Leetify rejected that API key." });
        return false;
      }
    } catch (e) {
      this.update({ notice: `Couldn't check the key with Leetify: ${message(e)}` });
      return false;
    }
    this.useKey(key);
    this.update({ notice: null });
    return true;
  }

  clearApiKey(): void {
    this.useKey(null);
  }

  /** The Steam Web API key in use: the one saved in Settings, else STEAM_API_KEY; null when there is neither. */
  get steamKey(): string | null {
    return this.settings.steamApiKey || this.deps.steamApiKey || null;
  }

  /** Checks the Steam key is non-empty, validates it, and saves it. */
  async setSteamApiKey(raw: string): Promise<boolean> {
    const key = raw.trim();
    if (!key) return false;
    try {
      if (!(await validateSteamKey(key))) {
        this.update({ notice: "Your Steam Web API key is invalid or missing." });
        return false;
      }
    } catch (e) {
      this.update({ notice: `Couldn't check the key with Steam: ${message(e)}` });
      return false;
    }
    this.settings = { ...this.settings, steamApiKey: key };
    this.deps.store.save(this.settings);
    // The running lobby keeps its match and its lookups; it only groups friends with the new key.
    this.lobby.setSteamApiKey(key);
    this.update({ steam: { hasKey: true }, notice: null }); // like setApiKey: an old complaint about the key is settled
    return true;
  }

  /** Removes the key saved in Settings. A STEAM_API_KEY, if there is one, takes over, as the Leetify key's does. */
  clearSteamApiKey(): void {
    this.settings = { ...this.settings, steamApiKey: null };
    this.deps.store.save(this.settings);
    this.lobby.setSteamApiKey(this.steamKey);
    this.update({ steam: { hasKey: !!this.steamKey } });
  }

  private useKey(key: string | null): void {
    this.settings = { ...this.settings, leetifyKey: key };
    this.deps.store.save(this.settings);
    this.leetify.apiKey = key || this.deps.envKey || null;
    this.state.leetify = { ...this.state.leetify, hasKey: !!this.leetify.apiKey };
    this.lobby.clear(); // asks again with the new key
  }

  // ------------------------------------------------------------------ settings

  /** The saved hotkeys; if the system refuses them (another program took one), the defaults. */
  private startHotkeys(): void {
    const saved = cleanHotkeys(this.settings.hotkeys);
    if (!this.deps.applyHotkeys) return;
    let err = this.deps.applyHotkeys(saved);
    let h = saved;
    if (err && HOTKEY_NAMES.some((n) => saved[n] !== DEFAULT_HOTKEYS[n])) {
      h = { ...DEFAULT_HOTKEYS };
      err = this.deps.applyHotkeys(h) ? err : `${err} Using the default hotkeys instead.`;
    }
    this.state.overlay = { ...this.state.overlay, hotkey: h.lobby, detailHotkey: h.detail, cycleHotkey: h.cycle, previousHotkey: h.previous };
    if (err) this.state.notice = err;
  }

  private get hotkeys(): Hotkeys {
    const o = this.state.overlay;
    return { lobby: o.hotkey, detail: o.detailHotkey, cycle: o.cycleHotkey, previous: o.previousHotkey };
  }

  /** Changes one overlay hotkey; returns false (with a notice) when it can't be used. */
  setHotkey(which: HotkeyName, hotkey: string): boolean {
    return this.setHotkeys({ ...this.hotkeys, [which]: hotkey });
  }

  resetHotkeys(): boolean {
    return this.setHotkeys({ ...DEFAULT_HOTKEYS });
  }

  private setHotkeys(next: Hotkeys): boolean {
    const dup = duplicateHotkey(next);
    const problem = HOTKEY_NAMES.map((n) => hotkeyProblem(next[n])).find((p) => p !== null)
      ?? (dup ? `${dup} is already another overlay hotkey.` : null)
      ?? this.deps.applyHotkeys?.(next)
      ?? null;
    if (problem) {
      this.deps.applyHotkeys?.(this.hotkeys);
      this.update({ notice: problem });
      return false;
    }
    this.settings = { ...this.settings, hotkeys: next };
    this.deps.store.save(this.settings);
    this.update({ notice: null, overlay: { ...this.state.overlay, hotkey: next.lobby, detailHotkey: next.detail, cycleHotkey: next.cycle, previousHotkey: next.previous } });
    return true;
  }

  /** The Rescan button: read the game source again now (Steam's players list) instead of at its next scheduled read. */
  rescan(): void {
    this.deps.source.refresh();
  }

  /**
   * Plain text for a bug report: the app's version and system, and what the game source last saw (for Steam: how its
   * players list read). No player names and no Steam IDs.
   */
  diagnostics(): string {
    const g = this.state.game;
    return [
      `CS2Clean ${this.state.version} on ${process.platform} ${process.arch}, ${new Date().toISOString()}`,
      ...(process.platform === "linux" ? [`display: ${describeDisplay(process.env, process.argv)}`] : []),
      `source: ${g.source}, CS2 ${g.running ? "running" : "not running"}, problem: ${g.problem ?? "none"}`,
      this.deps.source.diagnostics(),
    ].filter(Boolean).join("\n");
  }

  setOverlayVisible(visible: boolean): void {
    this.update({ overlay: { ...this.state.overlay, visible } });
  }

  /** Lobby hotkey: show the lobby list, or hide the overlay if the list is already showing. */
  toggleOverlay(): void {
    const overlay = pressViewKey(this.state.overlay, "lobby");
    this.update({ overlay });
    if (overlay.visible) this.deps.source.refresh();
  }

  /** Detail hotkey (F7): show the extended card of the flagged players, or hide it again. */
  toggleDetail(): void {
    this.update({ overlay: pressViewKey(this.state.overlay, "detail") });
  }

  /**
   * Cycle hotkey (F6): the card of the first player, then the next one on each press, and the overlay hides
   * again after the last. Every player with something to show, flagged or not, yourself included. The order is
   * cycleOrder(): API players first, then scraped ones. It is published as lobby.cycle, and the overlay's hints
   * come from the same walk.
   */
  cyclePlayer(): void {
    this.stepPlayer(1);
  }

  /**
   * Previous hotkey (Shift+F6): the same walk backwards. Starts at the last player, then each press goes one back,
   * and the overlay hides again before the first.
   */
  previousPlayer(): void {
    this.stepPlayer(-1);
  }

  /**
   * The order the cycle hotkeys walk: players with Leetify API data first, then players scraped from csst.at,
   * then players without any data. Inside each group the list order stays (CT, then T). Only the walk is
   * grouped; the list in the overlay keeps its own order.
   */
  private cycleOrder(all: LobbyRow[]) {
    const rows = visibleOrder(all);
    const group = (r: (typeof rows)[number]): number => {
      const source = r.steamId ? this.sources.get(r.steamId) : undefined;
      return source === "api" ? 0 : source === "scrape" ? 1 : 2;
    };
    // Array.prototype.sort is stable, so players of one group keep their relative order.
    return [...rows].sort((a, b) => group(a) - group(b));
  }

  /** One press of F6 or Shift+F6, on the walk the overlay was last told about (so it is what its hints say). */
  private stepPlayer(dir: 1 | -1): void {
    const o = this.state.overlay;
    const running = o.visible && o.view === "player";
    const step = cycleStep(this.state.lobby.cycle, o.focusSlot, dir, running);
    this.update({ overlay: step.hide ? { ...o, visible: false, focusSlot: null } : { ...o, visible: true, view: "player", focusSlot: step.slot } });
  }

  setStartWithWindows(on: boolean): void {
    if (!this.deps.startup) return;
    this.deps.startup.set(on);
    this.update({ startWithWindows: this.deps.startup.get() });
  }

  setAutoOpenFriendsList(on: boolean): void {
    this.settings = { ...this.settings, autoOpenFriendsList: on };
    this.deps.store.save(this.settings);
    this.update({ autoOpenFriendsList: on });
  }

  setSiren(on: boolean): void {
    this.settings = { ...this.settings, siren: on };
    this.deps.store.save(this.settings);
    this.update({ overlay: { ...this.state.overlay, siren: on } });
  }

  testSiren(): void {
    this.update({ alert: { seq: this.state.alert.seq + 1, names: [] } });
  }

  // ------------------------------------------------------------------ match

  private onMatch(m: MatchState): void {
    // Players added by hand are a list of their own with no match behind them: no overlay popping up, no siren, no
    // "match" in the window. A real match has us (or anyone else) in it.
    const inMatch = m.players.some((p) => p.via !== "manual");
    const prev = this.state.match;
    const current = inMatch ? m : null;
    if (!isSameMatch(this.lastMatch, current)) {
      // Another match (or none): the siren may go off again for the new lobby. The same match announced again, say
      // with its map name arriving after its roster, keeps what it had.
      this.alerted.clear();
      this.sources.clear();
      this.state.overlay = { ...this.state.overlay, focusSlot: null };
    }
    this.lastMatch = current; // always the newest announcement: it knows the most (the map, the players found since)
    this.state.match = inMatch ? { map: m.map, mode: m.mode, phase: m.phase } : null;
    const o = this.state.overlay;
    if (inMatch && !prev && m.phase !== "live") {
      // The lobby just appeared in warm-up: show it without a key press.
      this.state.overlay = { ...o, visible: true, view: "lobby" };
    } else if (inMatch && m.phase === "live" && prev?.phase !== "live") {
      // The match started: out of the way until a hotkey brings it back.
      this.state.overlay = { ...o, visible: false };
    } else if (!inMatch && prev) {
      // Game closed: hide the overlay if it's still open.
      this.state.overlay = { ...o, visible: false };
    }
    const unavailable = m.rosterUnavailable === true, gaveUp = m.rosterGaveUp === true, invisible = m.rosterInvisible === true;
    if (this.state.game.rosterUnavailable !== unavailable || this.state.game.rosterGaveUp !== gaveUp || this.state.game.rosterInvisible !== invisible)
      this.state.game = { ...this.state.game, rosterUnavailable: unavailable, rosterGaveUp: gaveUp, rosterInvisible: invisible };
    this.lobby.setMatch(m.players.length > 0 ? m : null);
    this.lobby.setLocalSteamId(m.localSteamId);
  }

  /**
   * Adds a player to the current match by what the person pasted: a SteamID64, SteamID2/3, or a Steam or Leetify
   * profile link (a custom /id/ link is looked up at Steam). The lobby then checks them like any other player, siren
   * and overlay cards included. False, with a notice saying why, when nothing was added.
   */
  async addPlayer(raw: string): Promise<boolean> {
    const input = parseSteamInput(raw);
    if (!input) {
      this.update({ notice: "That isn't a SteamID64 or a link to a Steam or Leetify profile." });
      return false;
    }
    let steamId: string;
    if (input.kind === "id") steamId = input.steamId;
    else {
      const r = await resolveVanity(input.name, this.steamKey, this.deps.fetchImpl);
      if (!r.ok) {
        this.update({ notice: r.reason === "not-found" ? `Steam has no profile called "${input.name}".`
          : r.reason === "bad-key" ? "Your Steam Web API key is invalid or missing."
          : "Couldn't reach Steam to look that profile name up. Try the player's SteamID64 instead." });
        return false;
      }
      steamId = r.steamId;
    }
    const result = this.deps.source.addPlayer(steamId);
    if (result === "added") {
      this.update({ notice: null });
      void this.nameAddedPlayer(steamId);
      return true;
    }
    this.update({ notice: {
      duplicate: "That player is already in the list.",
      full: `You can add up to ${MAX_MANUAL} players at a time. Remove one first.`,
      unsupported: "This game source can't add players by hand.",
    }[result] });
    return false;
  }

  /**
   * Gives a player added by hand their Steam name: their row says "Unknown player" until it arrives. From the Steam Web API
   * when there is a key, else from Steam's mini-profile page (steam/player-name.ts). The row keeps "Unknown player" when
   * neither knows them; a player taken off the list meanwhile is simply not there to name.
   */
  private async nameAddedPlayer(steamId: string): Promise<void> {
    const name = await lookupPlayerName(steamId, this.steamKey, this.deps.fetchImpl).catch(() => null);
    if (name && !this.stopped) this.deps.source.setPlayerName(steamId, name);
  }

  /** Takes a player added by hand off the list. */
  removePlayer(steamId: string): void {
    this.deps.source.removePlayer(steamId);
  }

  /**
   * Siren once per HIGH player per match (the overlay plays it when alert.seq changes). With the siren off nobody is
   * announced, and nobody is marked as announced either: turning it on in the middle of a match sounds it for the
   * flagged players it hasn't gone off for.
   */
  private checkAlerts(): void {
    if (!this.state.match || !this.state.overlay.siren) return;
    const flagged = this.state.lobby.rows.filter((r) => (r.classification === "HIGH" || r.classification === "VERY_HIGH") && r.steamId && !r.isLocal && !this.alerted.has(r.steamId));
    if (flagged.length === 0) return;
    // A player on the ignore list is left out and not marked as announced, so taking them off it mid-match lets the siren go off for them.
    const ignored = this.deps.sirenIgnore?.();
    const fresh = ignored?.size ? flagged.filter((r) => !ignored.has(r.steamId!)) : flagged;
    if (fresh.length === 0) return;
    for (const r of fresh) this.alerted.add(r.steamId!);
    this.state.alert = { seq: this.state.alert.seq + 1, names: fresh.map((r) => r.name) };
  }

  /** The player's Leetify profile; only for a real SteamID64, so nothing else ends up in a URL. */
  playerUrl(steamId: string): string | null {
    return /^\d{17}$/.test(steamId) ? `https://leetify.com/app/profile/${steamId}` : null;
  }

  // ------------------------------------------------------------------ lobby

  private async lookup(steamIds: string[], onEarly?: (answers: LobbyAnswer[]) => void) {
    try {
      return await lookupLobby(this.leetify, steamIds, {
        concurrency: this.deps.leetifyConcurrency,
        scrape: this.deps.scrape,
        onEarly,
        onSource: (steamId, source) => {
          if (source) this.sources.set(steamId, source);
          else this.sources.delete(steamId);
        },
        onReach: (ok) => {
          if (this.state.leetify.reachable !== ok) this.state.leetify = { ...this.state.leetify, reachable: ok };
        },
      });
    } catch (e) {
      // A missing or rejected key fails the same way every time: tell the lobby, which then waits for a new key (or a new match).
      if (e instanceof LeetifyError && e.kind === "invalid-key") throw new LookupBlocked(message(e));
      throw new Error(message(e));
    }
  }

  // ------------------------------------------------------------------ state

  private update(patch: Partial<AppState>): void {
    Object.assign(this.state, patch);
    this.publish();
  }

  private publish(): void {
    const rows = this.lobby.rows();
    this.state.lobby = { rows, updatedAt: this.lobby.updatedAt, error: this.lobby.error, cycle: this.cycleOrder(rows).map((r) => r.slot) };
    this.checkAlerts();
    this.emit("state", this.state);
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
