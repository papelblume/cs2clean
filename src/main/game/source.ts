// Where live match data comes from. The default is SteamSource (Steam's players list plus CS2's game state
// feed, no Overwolf); OverwolfSource uses Overwolf's CS2 game events; the replay source plays a recorded
// (or hand-written) session so the app can be tried without CS2.

import { EventEmitter } from "node:events";
import type { GameSourceKind, MatchState } from "../../shared/types";
import { GepState, type InfoUpdate } from "./gep";

export const CS2_GAME_ID = 22730;

/** One line of a recording (JSON Lines). `t` is milliseconds since the recording started. */
export type RecordedLine =
  | { t: number; kind: "info"; feature?: string; category: string; key: string; value: unknown }
  | { t: number; kind: "running"; value: boolean };

export interface GameSourceEvents {
  match: [MatchState];
  running: [boolean];
  problem: [string | null];
  /** A suggestion that isn't a problem (e.g. how to find friends in the match), or null when there is none. */
  hint: [string | null];
  line: [RecordedLine];
}

/** What addPlayer did: "unsupported" (this source has no manual players), "full" (MAX_MANUAL are already added). */
export type AddPlayerResult = "added" | "duplicate" | "full" | "unsupported";

export abstract class GameSource extends EventEmitter<GameSourceEvents> {
  abstract readonly kind: GameSourceKind;
  protected state = new GepState();
  private started = Date.now();
  private pending = false;

  abstract start(): void;
  abstract stop(): void;

  /** Ask for fresh data now (e.g. after a hotkey). Sources that are pushed to can ignore it. */
  refresh(): void {}

  /** Plain text on what this source last saw, for a bug report (no names or Steam IDs). Most sources have nothing to say. */
  diagnostics(): string {
    return "";
  }

  /** Adds a player the roster is missing (a community server's players aren't listed anywhere). Most sources can't. */
  addPlayer(_steamId: string): AddPlayerResult {
    return "unsupported";
  }

  /** Puts a name on a player added by hand once it is known (they are added as "Unknown player"); false when nothing changed. */
  setPlayerName(_steamId: string, _name: string): boolean {
    return false;
  }

  /** Takes a player added by hand off again; false when there was none by that ID. */
  removePlayer(_steamId: string): boolean {
    return false;
  }

  protected currentMatch(): MatchState {
    return this.state.match();
  }

  protected setRunning(running: boolean): void {
    this.emit("line", { t: Date.now() - this.started, kind: "running", value: running });
    if (!running) this.state.reset();
    this.emit("running", running);
    this.scheduleMatch();
  }

  protected applyInfo(u: InfoUpdate): void {
    this.emit("line", { t: Date.now() - this.started, kind: "info", feature: u.feature, category: u.category, key: u.key, value: u.value });
    if (this.state.apply(u)) this.scheduleMatch();
  }

  /** Several roster updates usually arrive together; tell listeners once. */
  protected scheduleMatch(): void {
    if (this.pending) return;
    this.pending = true;
    setImmediate(() => {
      this.pending = false;
      this.emit("match", this.currentMatch());
    });
  }
}
