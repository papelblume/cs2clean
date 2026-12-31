import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Controller, type ControllerDeps, type Settings } from "../src/main/controller";
import { ReplaySource } from "../src/main/game/replay";
import { GameSource, type AddPlayerResult, type RecordedLine } from "../src/main/game/source";
import type { LeetifyProfile } from "../src/main/leetify";
import { CSST_READY, type CsstScrape } from "../src/main/csst-scrape";
import { SirenIgnoreList } from "../src/main/siren-ignore";
import { cycleHints, listOrder } from "../src/shared/lobby-order";
import type { MatchState } from "../src/shared/types";
import { AVERAGE, ELEVATED, HIGH, VERY_HIGH } from "./profiles";

// The two Steam Web API calls behind the Steam key: checking a key, and the friendship groups.
const steam = vi.hoisted(() => ({
  validateSteamKey: vi.fn(async (_key: string) => true),
  groupPlayers: vi.fn(async (ids: string[], _key: string) => ({ groups: [ids], private: [] as string[], errors: [] as string[] })),
}));
vi.mock("../src/main/steam/friends", () => steam);

// Looking a custom profile name up at Steam (the network part of adding a player by link).
const vanity = vi.hoisted(() => ({ resolveVanity: vi.fn(async (_name: string, _key: string | null, _f?: unknown): Promise<unknown> => ({ ok: true, steamId: "76561198000000009" })) }));
vi.mock("../src/main/steam/vanity", () => vanity);

// Looking the name of a player added by hand up at Steam (the network part of naming them).
const playerName = vi.hoisted(() => ({ lookupPlayerName: vi.fn(async (_steamId: string, _key: string | null, _f?: unknown): Promise<string | null> => null) }));
vi.mock("../src/main/steam/player-name", () => playerName);

/**
 * A fake Leetify public API: profiles by SteamID64 (default: an average player), and the one key it accepts. It also
 * answers Steam's GetPlayerSummaries (the countries), from `countries`, without counting that as a Leetify request.
 */
function fakeLeetify() {
  const s = { lookups: [] as string[], keys: [] as (string | null)[], goodKey: "good-key" as string | null, requireKey: false,
              profiles: {} as Record<string, LeetifyProfile>, missing: new Set<string>(), down: false,
              /** Every profile request, answered or not; and the 403 for all of them that a key without access gets. */
              attempts: 0, forbidAll: false,
              countries: {} as Record<string, string>, countryKeys: [] as string[] };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (s.down) throw new TypeError("fetch failed");
    const u = new URL(url);
    if (u.pathname === "/ISteamUser/GetPlayerSummaries/v0002/") {
      s.countryKeys.push(u.searchParams.get("key") ?? "");
      const players = (u.searchParams.get("steamids") ?? "").split(",").map((steamid) => ({ steamid, loccountrycode: s.countries[steamid] }));
      return json(200, { response: { players } });
    }
    const key = new Headers(init?.headers).get("_leetify_key");
    if (u.pathname === "/api-key/validate") return key && key === s.goodKey ? json(200, {}) : json(401, { error: "bad key" });
    s.attempts++;
    if (s.requireKey && key !== s.goodKey) return json(401, { error: "bad key" });
    if (s.forbidAll && key !== s.goodKey) return json(403, { error: "forbidden" });
    const id = u.searchParams.get("steam64_id") ?? "";
    s.lookups.push(id);
    s.keys.push(key);
    if (s.missing.has(id)) return json(404, { error: "not found" });
    return json(200, s.profiles[id] ?? AVERAGE());
  }) as typeof fetch;
  return { s, fetchImpl };
}

const LINES: RecordedLine[] = [
  { t: 0, kind: "running", value: true },
  { t: 10, kind: "info", category: "match_info", key: "roster_0", value: JSON.stringify({ nickname: "a", steamid: "76561198000000001", team: "CT", is_local: "1" }) },
  { t: 10, kind: "info", category: "match_info", key: "roster_1", value: JSON.stringify({ nickname: "b", steamid: "76561198000000002", team: "T" }) },
];

/** A source the test drives directly. */
class FakeSource extends GameSource {
  readonly kind = "steam" as const;
  refreshed = 0;
  start() {}
  stop() {}
  refresh() {
    this.refreshed++;
  }
  send(m: Partial<MatchState>) {
    this.emit("match", { map: "de_dust2", mode: "competitive", phase: "warmup", localSteamId: null, players: [], ...m });
  }
}

const P = (n: number, name = `p${n}`) => ({ slot: n, name, steamId: String(76561198000000000n + BigInt(n)), side: null, isLocal: n === 0 });

function setup(settings: Settings = {}, source: GameSource = new ReplaySource(LINES), extra: Partial<ControllerDeps> = {}) {
  const server = fakeLeetify();
  let saved: Settings = settings;
  const c = new Controller({
    version: "test",
    source,
    store: { load: () => saved, save: (x) => (saved = x) },
    overlay: { hotkey: "Shift+F2", detailHotkey: "F7", cycleHotkey: "F6", previousHotkey: "Shift+F6", mode: "window", visible: false, view: "lobby", focusSlot: null, siren: true },
    fetchImpl: server.fetchImpl,
    lobby: { debounceMs: 5 },
    ...extra,
  });
  return { c, server, saved: () => saved };
}

describe("Controller", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("looks up every player of the match on Leetify and classifies them", async () => {
    const { c, server } = setup();
    server.s.profiles["76561198000000002"] = VERY_HIGH();
    c.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.rows).toHaveLength(2);
    expect(server.s.lookups.sort()).toEqual(["76561198000000001", "76561198000000002"]);
    expect(c.state.lobby.rows.map((r) => r.classification)).toEqual(["NORMAL", "VERY_HIGH"]);
    expect(c.state.lobby.rows[1].detail?.outlier).toBeGreaterThanOrEqual(80);
    expect(c.state.leetify.reachable).toBe(true);
    c.stop();
  });

  it("shows the players Leetify knows while the csst.at fallback is still working on the others", async () => {
    const src = new FakeSource();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const scrape = async (ids: string[]): Promise<CsstScrape> => {
      await gate;
      return { profiles: new Map(ids.map((id) => [id, AVERAGE()])), status: CSST_READY, failed: new Map() };
    };
    const { c, server } = setup({}, src, { scrape });
    server.s.missing.add(P(2).steamId); // not on Leetify: only csst.at may know them
    server.s.profiles[P(1).steamId] = VERY_HIGH();
    c.start();
    src.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(100);
    expect(c.state.lobby.rows.map((r) => r.status)).toEqual(["ok", "ok", "loading"]);
    expect(c.state.lobby.rows[1].classification).toBe("VERY_HIGH");
    expect(c.state.alert.seq).toBe(1); // and the siren doesn't wait for the fallback either

    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(c.state.lobby.rows.map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
    expect(c.state.alert.seq).toBe(1); // not again for the same player
    c.stop();
  });

  it("works without an API key, and uses the one from the environment when none is saved", async () => {
    const a = setup();
    expect(a.c.state.leetify.hasKey).toBe(false);
    a.c.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(a.server.s.keys.every((k) => k === null)).toBe(true);
    expect(a.c.state.lobby.rows[0].classification).toBe("NORMAL");
    a.c.stop();

    const b = setup({}, undefined, { envKey: "env-key" });
    expect(b.c.state.leetify.hasKey).toBe(true);
    b.c.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(new Set(b.server.s.keys)).toEqual(new Set(["env-key"]));
    b.c.stop();

    // A saved key wins over the environment.
    const d = setup({ leetifyKey: "saved-key" }, undefined, { envKey: "env-key" });
    d.c.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(new Set(d.server.s.keys)).toEqual(new Set(["saved-key"]));
    d.c.stop();
  });

  it("checks an API key with Leetify before saving it, then asks again with it", async () => {
    const { c, server, saved } = setup();
    server.s.requireKey = true;
    c.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.error).toMatch(/wants an API key/);
    expect(c.state.lobby.rows.every((r) => r.classification === null)).toBe(true);

    expect(await c.setApiKey("wrong")).toBe(false);
    expect(c.state.notice).toMatch(/rejected that API key/);
    expect(saved().leetifyKey).toBeUndefined();
    expect(c.state.leetify.hasKey).toBe(false);

    expect(await c.setApiKey("  good-key ")).toBe(true);
    expect(saved().leetifyKey).toBe("good-key");
    expect(c.state.leetify.hasKey).toBe(true);
    expect(c.state.notice).toBeNull();
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.error).toBeNull();
    expect(c.state.lobby.rows.map((r) => r.classification)).toEqual(["NORMAL", "NORMAL"]);

    c.clearApiKey();
    expect(saved().leetifyKey).toBeNull();
    expect(c.state.leetify.hasKey).toBe(false);
    c.stop();
  });

  it("doesn't ask Leetify every 15 seconds while the key is missing or rejected, only again with a new key or in a new match", async () => {
    const source = new FakeSource();
    const { c, server } = setup({}, source);
    server.s.requireKey = true;
    c.start();
    source.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.error).toMatch(/wants an API key/);
    const asked = server.s.attempts;
    expect(asked).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    source.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.s.attempts).toBe(asked);
    expect(c.state.lobby.rows.map((r) => [r.status, r.note])).toEqual(Array(3).fill(["error", expect.stringMatching(/wants an API key/)]));

    source.send({ map: "de_nuke", players: [P(0), P(1), P(2)] }); // a new match: one more try
    await vi.advanceTimersByTimeAsync(50);
    expect(server.s.attempts).toBeGreaterThan(asked);
    const again = server.s.attempts;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.s.attempts).toBe(again);

    expect(await c.setApiKey("good-key")).toBe(true); // the key fixes it, without waiting for the next match
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.error).toBeNull();
    expect(c.state.lobby.rows.map((r) => r.classification)).toEqual(["NORMAL", "NORMAL", "NORMAL"]);
    c.stop();
  });

  it("takes Leetify's 403 for every player of a lobby for a refused key: an error to fix, not three 'no data' answers", async () => {
    const source = new FakeSource();
    const { c, server } = setup({ leetifyKey: "no-access" }, source);
    server.s.forbidAll = true;
    c.start();
    source.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.error).toMatch(/refused every request/);
    expect(c.state.lobby.rows.map((r) => r.status)).toEqual(["error", "error", "error"]); // not "ok" with INSUFFICIENT_DATA, which the cache keeps for hours
    const asked = server.s.attempts;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.s.attempts).toBe(asked);
    c.stop();
  });

  it("keeps the lobby, with its lookups, when the Steam key is saved or removed in the middle of a match", async () => {
    const source = new FakeSource();
    const { c, server, saved } = setup({}, source);
    c.start();
    source.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.rows.map((r) => r.classification)).toEqual(["NORMAL", "NORMAL", "NORMAL"]);
    const lookups = server.s.lookups.length;

    expect(await c.setSteamApiKey("steam-key")).toBe(true);
    expect(saved().steamApiKey).toBe("steam-key");
    expect(c.state.match).not.toBeNull();
    expect(c.state.lobby.rows.map((r) => r.classification)).toEqual(["NORMAL", "NORMAL", "NORMAL"]);
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.rows.map((r) => r.groupName)).toEqual(["3 friends", "3 friends", "3 friends"]); // grouped without a new match event

    c.clearSteamApiKey();
    expect(saved().steamApiKey).toBeNull();
    expect(c.state.lobby.rows).toHaveLength(3);
    expect(c.state.lobby.rows.map((r) => r.groupName)).toEqual([null, null, null]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.s.lookups).toHaveLength(lookups); // Leetify wasn't asked again
    c.stop();
  });

  it("shows each checked player's Steam profile country, only while there is a Steam key", async () => {
    const source = new FakeSource();
    const { c, server } = setup({}, source);
    server.s.countries = { [P(0).steamId]: "SE", [P(1).steamId]: "br" }; // P(2) shows none
    c.start();
    source.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.rows.map((r) => r.country)).toEqual([null, null, null]);
    expect(server.s.countryKeys).toEqual([]); // no key, no request

    expect(await c.setSteamApiKey("steam-key")).toBe(true); // saved mid-match: the players already checked get theirs
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.lobby.rows.map((r) => r.country)).toEqual(["SE", "BR", null]);
    expect(server.s.countryKeys).toEqual(["steam-key"]);

    c.clearSteamApiKey();
    expect(c.state.lobby.rows.map((r) => r.country)).toEqual([null, null, null]);
    c.stop();
  });

  it("uses the Steam key saved in Settings, else STEAM_API_KEY", async () => {
    expect(setup().c.steamKey).toBeNull();
    expect(setup({}, undefined, { steamApiKey: "env-key" }).c.steamKey).toBe("env-key");
    const { c } = setup({ steamApiKey: "saved-key" }, undefined, { steamApiKey: "env-key" });
    expect(c.steamKey).toBe("saved-key");
    expect(await c.setSteamApiKey("new-key")).toBe(true);
    expect(c.steamKey).toBe("new-key"); // read at once, so the friend names don't go on with the old key
  });

  it("goes on with STEAM_API_KEY when the Steam key saved in Settings is removed, as the Leetify key does", async () => {
    const source = new FakeSource();
    const { c, saved } = setup({ steamApiKey: "saved-key" }, source, { steamApiKey: "env-key" });
    c.start();
    source.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(steam.groupPlayers.mock.calls.at(-1)?.[1]).toBe("saved-key");

    c.clearSteamApiKey();
    expect(saved().steamApiKey).toBeNull();
    expect(c.state.steam.hasKey).toBe(true); // the environment's key is still in use
    await vi.advanceTimersByTimeAsync(50);
    expect(steam.groupPlayers.mock.calls.at(-1)?.[1]).toBe("env-key");
    expect(c.state.lobby.rows.map((r) => r.groupName)).toEqual(["3 friends", "3 friends", "3 friends"]);
    c.stop();
  });

  it("says there is no Steam key once the saved one is removed and there is no STEAM_API_KEY either", async () => {
    const { c } = setup({ steamApiKey: "saved-key" });
    expect(c.state.steam.hasKey).toBe(true);
    c.clearSteamApiKey();
    expect(c.state.steam.hasKey).toBe(false);
    expect(c.steamKey).toBeNull();
  });

  it("looks a custom profile name up with the Steam key in use, STEAM_API_KEY included", async () => {
    vanity.resolveVanity.mockClear();
    const { c } = setup({}, new FakeSource(), { steamApiKey: "env-key" });
    await c.addPlayer("https://steamcommunity.com/id/someone");
    expect(vanity.resolveVanity.mock.calls[0].slice(0, 2)).toEqual(["someone", "env-key"]);
    expect(await c.setSteamApiKey("saved-key")).toBe(true);
    await c.addPlayer("https://steamcommunity.com/id/someone");
    expect(vanity.resolveVanity.mock.calls[1].slice(0, 2)).toEqual(["someone", "saved-key"]);
  });

  it("shows one unreadable profile as that player's answer, without failing the lobby or asking again and again", async () => {
    const source = new FakeSource();
    const { c, server } = setup({}, source);
    server.s.profiles[P(1).steamId] = { ...AVERAGE(), bans: "none" } as unknown as LeetifyProfile; // bans has to be a list
    c.start();
    source.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(60_000); // four of the 15 s retries the lobby used to make
    expect(c.state.lobby.rows.map((r) => [r.status, r.classification])).toEqual([["ok", "NORMAL"], ["ok", "INSUFFICIENT_DATA"], ["ok", "NORMAL"]]);
    expect(server.s.lookups).toHaveLength(3); // each player once
    c.stop();
  });

  it("tells the user the Steam key is invalid when Steam answers 403 to the friend lists", async () => {
    const real = await vi.importActual<typeof import("../src/main/steam/friends")>("../src/main/steam/friends");
    steam.groupPlayers.mockImplementationOnce((ids, key) => real.groupPlayers(ids, key)); // the real thing, over a stubbed network
    const steamApi = vi.fn(async () => new Response("<html><body>Forbidden</body></html>", { status: 403 }));
    vi.stubGlobal("fetch", steamApi);
    try {
      const source = new FakeSource();
      const { c } = setup({ steamApiKey: "bad-key" }, source);
      c.start();
      source.send({ players: [P(0), P(1)] });
      await vi.advanceTimersByTimeAsync(20_000); // longer than any retrying could take for two players
      expect(c.state.notice).toBe("Your Steam Web API key is invalid or missing.");
      expect(steamApi).toHaveBeenCalledTimes(1);
      c.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears the Steam key notice when a valid Steam key is saved, whichever way the notice came up", async () => {
    // A key that fails the check on saving.
    const a = setup();
    steam.validateSteamKey.mockResolvedValueOnce(false);
    expect(await a.c.setSteamApiKey("bad")).toBe(false);
    expect(a.c.state.notice).toMatch(/Steam Web API key is invalid/);
    expect(await a.c.setSteamApiKey("good")).toBe(true);
    expect(a.c.state.notice).toBeNull();

    // A saved key that Steam turns down in the middle of a match.
    const source = new FakeSource();
    const b = setup({ steamApiKey: "stale" }, source);
    steam.groupPlayers.mockRejectedValueOnce(new Error("Steam API key invalid or missing: forbidden"));
    b.c.start();
    source.send({ players: [P(0), P(1)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(b.c.state.notice).toMatch(/Steam Web API key is invalid/);
    expect(await b.c.setSteamApiKey("fresh")).toBe(true);
    expect(b.c.state.notice).toBeNull();
    await vi.advanceTimersByTimeAsync(50); // the lobby groups with the new key, without a new complaint
    expect(b.c.state.notice).toBeNull();
    expect(b.c.state.lobby.rows.map((r) => r.groupName)).toEqual(["2 friends", "2 friends"]);
    b.c.stop();
  });

  it("doesn't save a key when Leetify can't be reached to check it", async () => {
    const { c, server, saved } = setup();
    server.s.down = true;
    expect(await c.setApiKey("good-key")).toBe(false);
    expect(c.state.notice).toMatch(/Couldn't check the key/);
    expect(saved().leetifyKey).toBeUndefined();
  });

  it("doesn't save a Steam key when Steam can't be reached to check it, and says so", async () => {
    const { c, saved } = setup();
    steam.validateSteamKey.mockRejectedValueOnce(new Error("fetch failed"));
    expect(await c.setSteamApiKey("steam-key")).toBe(false);
    expect(c.state.notice).toMatch(/Couldn't check the key with Steam: fetch failed/);
    expect(saved().steamApiKey).toBeUndefined();
    expect(c.state.steam.hasKey).toBe(false);

    expect(await c.setSteamApiKey("steam-key")).toBe(true); // Steam is back
    expect(saved().steamApiKey).toBe("steam-key");
    expect(c.state.notice).toBeNull();
  });

  it("shows when Leetify can't be reached, and recovers", async () => {
    const { c, server } = setup({}, undefined, { lobby: { debounceMs: 5, retryMs: 1000 } });
    server.s.down = true;
    c.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(c.state.leetify.reachable).toBe(false);
    expect(c.state.lobby.rows[0].status).toBe("error");
    server.s.down = false;
    await vi.advanceTimersByTimeAsync(1100);
    expect(c.state.leetify.reachable).toBe(true);
    expect(c.state.lobby.rows[0].classification).toBe("NORMAL");
    c.stop();
  });

  it("shows when the csst.at fallback can't be used, why, and when it recovers", () => {
    const { c } = setup();
    const seen: unknown[] = [];
    c.on("state", (s) => seen.push(s.leetify.fallback));
    expect(c.state.leetify.fallback).toEqual({ working: null, reason: null }); // not checked yet: no accusation

    c.setFallback({ state: "unavailable", reason: "Couldn't start Node 22: the file isn't there (ENOENT)." });
    expect(c.state.leetify.fallback).toEqual({ working: false, reason: "Couldn't start Node 22: the file isn't there (ENOENT)." });

    const n = seen.length;
    c.setFallback({ state: "unavailable", reason: "Couldn't start Node 22: the file isn't there (ENOENT)." });
    expect(seen).toHaveLength(n); // same status again: the window isn't told twice

    c.setFallback({ state: "ready", reason: null });
    expect(c.state.leetify.fallback).toEqual({ working: true, reason: null });
  });

  it("builds Leetify profile links only for Steam IDs", async () => {
    const { c } = setup();
    expect(c.playerUrl("76561198000000002")).toBe("https://leetify.com/app/profile/76561198000000002");
    expect(c.playerUrl("../evil")).toBeNull();
  });

  it("shows the overlay in warm-up, hides it when the match goes live, and hotkeys bring it back", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(c.state.overlay.visible).toBe(false);

    src.send({ players: [P(0), P(1), P(2)] });
    expect(c.state.overlay).toMatchObject({ visible: true, view: "lobby" });

    src.send({ phase: "live", players: [P(0), P(1), P(2)] });
    expect(c.state.overlay.visible).toBe(false);
    src.send({ phase: "live", players: [P(0), P(1), P(2)] }); // stays hidden on later updates
    expect(c.state.overlay.visible).toBe(false);

    c.toggleDetail();
    expect(c.state.overlay).toMatchObject({ visible: true, view: "detail" });
    c.toggleOverlay(); // switches to the list instead of hiding
    expect(c.state.overlay).toMatchObject({ visible: true, view: "lobby" });
    expect(src.refreshed).toBe(1);
    c.toggleOverlay();
    expect(c.state.overlay.visible).toBe(false);
    c.stop();
  });

  it("Shift+F2 switches an open F6 or F7 card to the list, and hides the overlay only when the list itself is showing", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    src.send({ phase: "live", players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(3000);
    const shown = () => (c.state.overlay.visible ? c.state.overlay.view : "hidden");

    c.cyclePlayer(); // F6
    expect(shown()).toBe("player");
    c.toggleOverlay(); // Shift+F2: the list, not a closed overlay
    expect(shown()).toBe("lobby");
    c.toggleDetail(); // F7
    expect(shown()).toBe("detail");
    c.toggleOverlay();
    expect(shown()).toBe("lobby");
    c.toggleOverlay(); // the list itself was showing: now it hides
    expect(shown()).toBe("hidden");
    c.toggleOverlay(); // nothing open: it opens
    expect(shown()).toBe("lobby");
    expect(src.refreshed).toBe(3); // each time the list came up
    c.stop();
  });

  it("raises the siren once per HIGH or VERY_HIGH player per match, unless turned off", async () => {
    const src = new FakeSource();
    const { c, server, saved } = setup({}, src);
    server.s.profiles[P(2).steamId] = HIGH();
    c.start();
    await vi.advanceTimersByTimeAsync(20);

    src.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(900);
    expect(c.state.alert).toEqual({ seq: 1, names: ["p2"] });

    src.send({ players: [P(0), P(1), P(2), P(3)] }); // more players found: no second siren for p2
    await vi.advanceTimersByTimeAsync(900);
    expect(c.state.alert.seq).toBe(1);

    src.send({ map: null, players: [] }); // back to the menu, then a new match with the same player
    src.send({ map: "de_nuke", players: [P(0), P(2)] });
    await vi.advanceTimersByTimeAsync(20);
    expect(c.state.alert.seq).toBe(2);

    c.setSiren(false);
    expect(saved().siren).toBe(false);
    src.send({ map: null, players: [] });
    src.send({ map: "de_inferno", players: [P(0), P(2)] });
    await vi.advanceTimersByTimeAsync(20);
    expect(c.state.alert.seq).toBe(2);
    c.testSiren();
    expect(c.state.alert.seq).toBe(3);
    c.stop();
  });

  it("doesn't use up a flagged player's siren while it is off: turning it on mid-match sounds it once", async () => {
    const src = new FakeSource();
    const { c, server } = setup({ siren: false }, src);
    server.s.profiles[P(2).steamId] = HIGH();
    c.start();
    await vi.advanceTimersByTimeAsync(20);
    src.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(900);
    expect(c.state.lobby.rows.find((r) => r.name === "p2")?.classification).toBe("HIGH");
    expect(c.state.alert.seq).toBe(0); // off: silent

    c.setSiren(true); // p2 is flagged and the siren never went off for them
    expect(c.state.alert).toEqual({ seq: 1, names: ["p2"] });

    src.send({ players: [P(0), P(1), P(2), P(3)] });
    await vi.advanceTimersByTimeAsync(900);
    c.setSiren(false);
    c.setSiren(true);
    expect(c.state.alert.seq).toBe(1); // once per player per match, as ever
    c.stop();
  });

  describe("stopped and started again", () => {
    it("looks the lobby up again after the restart, and doesn't listen to the source while it is stopped", async () => {
      const src = new FakeSource();
      const { c, server } = setup({}, src);
      server.s.profiles[P(2).steamId] = HIGH();
      c.start();
      await vi.advanceTimersByTimeAsync(20);
      src.send({ players: [P(0), P(1), P(2)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.lobby.rows.map((r) => [r.name, r.classification])).toEqual([["p0", "NORMAL"], ["p1", "NORMAL"], ["p2", "HIGH"]]);
      expect(src.listenerCount("match")).toBe(1);

      c.stop();
      expect(src.listenerCount("match")).toBe(0);
      src.send({ map: "de_nuke", players: [P(0), P(1)] }); // said while stopped: nobody is listening
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.match?.map).toBe("de_dust2");

      c.start();
      expect(src.listenerCount("match")).toBe(1);
      server.s.lookups.length = 0;
      src.send({ players: [P(0), P(1), P(2), P(3)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.lobby.rows.map((r) => [r.name, r.classification])).toEqual([["p0", "NORMAL"], ["p1", "NORMAL"], ["p2", "HIGH"], ["p3", "NORMAL"]]);
      expect(server.s.lookups.sort()).toEqual([0, 1, 2, 3].map((n) => P(n).steamId)); // a new lobby: everybody is asked about again
      c.stop();
    });

    it("keeps one set of listeners when started twice in a row", () => {
      const src = new FakeSource();
      const { c } = setup({}, src);
      c.start();
      c.start();
      expect(src.listenerCount("match")).toBe(1);
      c.stop();
      c.stop();
      expect(src.listenerCount("match")).toBe(0);
    });

    it("gives the new lobby the Steam key in use at the restart", async () => {
      const src = new FakeSource();
      const { c } = setup({}, src);
      c.start();
      c.stop();
      await c.setSteamApiKey("steam-key"); // saved while stopped
      c.start();
      steam.groupPlayers.mockClear();
      src.send({ players: [P(0), P(1), P(2)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(steam.groupPlayers).toHaveBeenCalled();
      expect(steam.groupPlayers.mock.calls[0][1]).toBe("steam-key");
      c.stop();
    });
  });

  describe("the siren ignore list", () => {
    it("keeps a listed player out of the siren, and the siren still goes off for the others", async () => {
      const src = new FakeSource();
      const ignored = new Set([P(2).steamId]);
      const { c, server } = setup({}, src, { sirenIgnore: () => ignored });
      server.s.profiles[P(2).steamId] = HIGH();
      server.s.profiles[P(3).steamId] = VERY_HIGH();
      c.start();
      await vi.advanceTimersByTimeAsync(20);

      src.send({ players: [P(0), P(1), P(2), P(3)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.alert).toEqual({ seq: 1, names: ["p3"] }); // p2 is flagged HIGH but not announced
      expect(c.state.lobby.rows.find((r) => r.steamId === P(2).steamId)?.classification).toBe("HIGH");
      c.testSiren();
      expect(c.state.alert.seq).toBe(2); // the test button doesn't look at the list
      c.stop();
    });

    it("stays quiet when the only flagged player is listed", async () => {
      const src = new FakeSource();
      const { c, server } = setup({}, src, { sirenIgnore: () => new Set([P(2).steamId]) });
      server.s.profiles[P(2).steamId] = HIGH();
      c.start();
      await vi.advanceTimersByTimeAsync(20);
      src.send({ players: [P(0), P(1), P(2)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.alert.seq).toBe(0);
      c.stop();
    });

    it("lets the siren go off for a player once they come off the list, as the list is read again", async () => {
      const src = new FakeSource();
      const ignored = new Set([P(2).steamId]);
      const { c, server } = setup({}, src, { sirenIgnore: () => ignored });
      server.s.profiles[P(2).steamId] = HIGH();
      c.start();
      await vi.advanceTimersByTimeAsync(20);
      src.send({ players: [P(0), P(1), P(2)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.alert.seq).toBe(0);

      ignored.clear(); // the person edited the file; the next update checks again
      src.send({ players: [P(0), P(1), P(2), P(3)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.alert).toEqual({ seq: 1, names: ["p2"] });
      c.stop();
    });

    it("works when the siren is off, and doesn't use up the announcement of a player it skipped", async () => {
      const src = new FakeSource();
      const ignored = new Set([P(2).steamId]);
      const { c, server } = setup({ siren: false }, src, { sirenIgnore: () => ignored });
      server.s.profiles[P(2).steamId] = HIGH();
      c.start();
      await vi.advanceTimersByTimeAsync(20);
      src.send({ players: [P(0), P(1), P(2)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.alert.seq).toBe(0);
      c.setSiren(true);
      ignored.clear();
      src.send({ players: [P(0), P(1), P(2), P(3)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.alert.seq).toBe(1);
      c.stop();
    });

    it("follows the file as the person edits it during a match", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cs2clean-siren-"));
      try {
        const file = join(dir, "siren-ignore.txt");
        writeFileSync(file, `# friends\n${P(2).steamId}   # p2\n`);
        const list = new SirenIgnoreList(file, () => {});
        const src = new FakeSource();
        const { c, server } = setup({}, src, { sirenIgnore: () => list.ids() });
        server.s.profiles[P(2).steamId] = HIGH();
        c.start();
        await vi.advanceTimersByTimeAsync(20);
        src.send({ players: [P(0), P(1), P(2)] });
        await vi.advanceTimersByTimeAsync(900);
        expect(c.state.alert.seq).toBe(0); // listed in the file

        writeFileSync(file, "# nobody now\n"); // the person takes them off
        src.send({ players: [P(0), P(1), P(2), P(3)] });
        await vi.advanceTimersByTimeAsync(900);
        expect(c.state.alert).toEqual({ seq: 1, names: ["p2"] });
        c.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("is asked only when the siren is about to go off, not at every update", async () => {
      const src = new FakeSource();
      const asked = vi.fn(() => new Set<string>());
      const { c, server } = setup({}, src, { sirenIgnore: asked });
      server.s.profiles[P(2).steamId] = HIGH();
      c.start();
      await vi.advanceTimersByTimeAsync(20);
      src.send({ players: [P(0), P(1)] }); // nobody flagged
      await vi.advanceTimersByTimeAsync(900);
      expect(asked).not.toHaveBeenCalled();
      src.send({ players: [P(0), P(1), P(2)] });
      await vi.advanceTimersByTimeAsync(900);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(c.state.alert.seq).toBe(1);
      c.stop();
    });
  });

  it("doesn't start a new match, or sound the siren again, when the map name arrives after the roster", async () => {
    const src = new FakeSource();
    const { c, server } = setup({}, src);
    server.s.profiles[P(2).steamId] = HIGH();
    c.start();
    await vi.advanceTimersByTimeAsync(20);

    // The players are found in Steam's list before the game-state feed has said which map this is.
    src.send({ map: null, mode: null, players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(900);
    expect(c.state.alert).toEqual({ seq: 1, names: ["p2"] });
    c.cyclePlayer();
    const shown = c.state.overlay.focusSlot;
    expect(shown).not.toBeNull();

    src.send({ map: "de_mirage", mode: "competitive", players: [P(0), P(1), P(2)] }); // the same match, now with a map
    await vi.advanceTimersByTimeAsync(900);
    expect(c.state.alert.seq).toBe(1);
    expect(c.state.overlay.focusSlot).toBe(shown);
    c.stop();
  });

  it("starts a new match when another lobby fills the same map", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    await vi.advanceTimersByTimeAsync(20);
    src.send({ players: [P(0), P(1), P(2)] });
    await vi.advanceTimersByTimeAsync(900);
    c.cyclePlayer();
    expect(c.state.overlay.focusSlot).not.toBeNull();

    src.send({ players: [P(0), P(1), P(2), P(3)] }); // the same lobby gains a player: still this match
    expect(c.state.overlay.focusSlot).not.toBeNull();
    src.send({ players: [P(0), P(5), P(6)] });       // same map and mode, nobody from before: the next game
    expect(c.state.overlay.focusSlot).toBeNull();
    c.stop();
  });

  it("changes the overlay hotkeys, and keeps the old ones when a new one can't be used", () => {
    const applied: string[] = [];
    const taken = new Set(["Ctrl+F9"]);
    const applyHotkeys = (h: { lobby: string; detail: string; cycle: string; previous: string }) => {
      applied.push(`${h.lobby} ${h.detail} ${h.cycle} ${h.previous}`);
      return [h.lobby, h.detail, h.cycle, h.previous].some((k) => taken.has(k)) ? "Ctrl+F9 is already used by another program." : null;
    };
    const { c, saved } = setup({}, undefined, { applyHotkeys });
    c.start();
    expect(applied).toEqual(["Shift+F2 F7 F6 Shift+F6"]);
    expect(c.state.hotkeysEditable).toBe(true);

    expect(c.setHotkey("lobby", "F8")).toBe(true);
    expect(c.state.overlay.hotkey).toBe("F8");
    expect(saved().hotkeys).toEqual({ lobby: "F8", detail: "F7", cycle: "F6", previous: "Shift+F6" });

    // A plain letter would stop the user typing it anywhere.
    expect(c.setHotkey("detail", "K")).toBe(false);
    expect(c.state.notice).toMatch(/Ctrl or Alt/);
    expect(c.setHotkey("detail", "F8")).toBe(false);
    expect(c.state.notice).toMatch(/other overlay hotkey/);
    expect(c.setHotkey("detail", "Ctrl+F9")).toBe(false);
    expect(c.state.notice).toMatch(/another program/);
    expect(applied.at(-1)).toBe("F8 F7 F6 Shift+F6"); // the old keys are registered again
    expect(c.state.overlay.detailHotkey).toBe("F7");

    expect(c.setHotkey("detail", "Ctrl+Alt+K")).toBe(true);

    // The cycle key follows the same rules as the other two.
    expect(c.setHotkey("cycle", "F8")).toBe(false);               // the list's key
    expect(c.state.notice).toMatch(/another overlay hotkey/);
    expect(c.setHotkey("cycle", "Ctrl+F9")).toBe(false);          // taken by another program
    expect(c.state.overlay.cycleHotkey).toBe("F6");
    expect(c.setHotkey("cycle", "Insert")).toBe(true);
    expect(c.state.overlay.cycleHotkey).toBe("Insert");
    expect(c.setHotkey("previous", "Insert")).toBe(false);        // the next-player key
    expect(c.setHotkey("previous", "Delete")).toBe(true);
    expect(c.state.overlay.previousHotkey).toBe("Delete");
    expect(saved().hotkeys).toEqual({ lobby: "F8", detail: "Ctrl+Alt+K", cycle: "Insert", previous: "Delete" });

    expect(c.resetHotkeys()).toBe(true);
    expect(c.state.overlay).toMatchObject({ hotkey: "Shift+F2", detailHotkey: "F7", cycleHotkey: "F6", previousHotkey: "Shift+F6" });
    c.stop();
  });

  it("F6 steps through every player, yourself included (CT, then T), and hides after the last", async () => {
    const src = new FakeSource();
    const { c, server } = setup({}, src);
    server.s.profiles[P(3).steamId] = VERY_HIGH(); // one flagged player: F6 doesn't care
    c.start();
    await vi.advanceTimersByTimeAsync(20);
    // Slots 0 (me, CT), 1 (T), 2 (CT), 3 (side unknown), 4 (T): the cycle goes 0, 2, 1, 4, 3.
    src.send({ phase: "live", players: [{ ...P(0), side: "CT" }, { ...P(1), side: "T" }, { ...P(2), side: "CT" }, P(3), { ...P(4), side: "T" }] });
    await vi.advanceTimersByTimeAsync(900);
    expect(c.state.overlay.visible).toBe(false);

    const shown = () => (c.state.overlay.visible ? `${c.state.overlay.view}:${c.state.overlay.focusSlot}` : "hidden");
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      c.cyclePlayer();
      seen.push(shown());
    }
    expect(seen).toEqual(["player:0", "player:2", "player:1", "player:4", "player:3", "hidden"]);

    // Other keys switch views, and F6 then starts again from the first player.
    c.toggleOverlay();
    expect(c.state.overlay).toMatchObject({ visible: true, view: "lobby" });
    c.cyclePlayer();
    expect(shown()).toBe("player:0");
    c.toggleDetail();
    c.cyclePlayer();
    expect(shown()).toBe("player:0");

    // A new match forgets who was shown.
    c.cyclePlayer();
    expect(shown()).toBe("player:2");
    src.send({ map: "de_nuke", phase: "live", players: [{ ...P(0), side: "CT" }, { ...P(1), side: "T" }] });
    expect(c.state.overlay.focusSlot).toBeNull();
    c.stop();
  });

  it("Shift+F6 walks the same list backwards: the last player first, and it hides before the first", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    await vi.advanceTimersByTimeAsync(20);
    // Same lobby as the F6 test: the list is 0 (me, CT), 2 (CT), 1 (T), 4 (T), 3 (side unknown).
    src.send({ phase: "live", players: [{ ...P(0), side: "CT" }, { ...P(1), side: "T" }, { ...P(2), side: "CT" }, P(3), { ...P(4), side: "T" }] });
    await vi.advanceTimersByTimeAsync(900);

    const shown = () => (c.state.overlay.visible ? `${c.state.overlay.view}:${c.state.overlay.focusSlot}` : "hidden");
    const seen: string[] = [];
    for (let i = 0; i < 7; i++) {
      c.previousPlayer();
      seen.push(shown());
    }
    expect(seen).toEqual(["player:3", "player:4", "player:1", "player:2", "player:0", "hidden", "player:3"]);

    // F6 and Shift+F6 move along the same walk.
    c.previousPlayer();                       // player:4
    c.cyclePlayer();                          // back to 3
    expect(shown()).toBe("player:3");
    c.cyclePlayer();                          // after the last: hides
    expect(shown()).toBe("hidden");
    c.cyclePlayer();                          // F6 starts at the first player...
    expect(shown()).toBe("player:0");
    c.previousPlayer();                       // ...and Shift+F6 before the first hides
    expect(shown()).toBe("hidden");

    // Another key switches views, and Shift+F6 then starts again from the last player.
    c.toggleOverlay();
    c.previousPlayer();
    expect(shown()).toBe("player:3");
    c.stop();
  });

  it("Shift+F6 with nobody in the lobby shows the overlay once and hides it on the next press", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    c.previousPlayer();
    expect(c.state.overlay).toMatchObject({ visible: true, view: "player", focusSlot: null });
    c.previousPlayer();
    expect(c.state.overlay.visible).toBe(false);
    c.stop();
  });

  describe("the walk of F6 and Shift+F6, and what the overlay says about it", () => {
    /**
     * Slots 0 (me, CT) and 3 (side unknown) are found on csst.at, 1 (T), 2 (CT) and 4 (T) on Leetify, and 5 (T) on
     * neither. On screen the list goes 0, 2, 1, 4, 5, 3, but the keys walk the Leetify players first: 2, 1, 4, 0, 3.
     */
    async function mixedLobby() {
      const src = new FakeSource();
      const scrape = async (ids: string[]): Promise<CsstScrape> => ({
        profiles: new Map(ids.filter((id) => id !== P(5).steamId).map((id) => [id, AVERAGE()])), status: CSST_READY, failed: new Map(),
      });
      const { c, server } = setup({}, src, { scrape });
      for (const n of [0, 3, 5]) server.s.missing.add(P(n).steamId);
      c.start();
      await vi.advanceTimersByTimeAsync(20);
      src.send({ phase: "live", players: [{ ...P(0), side: "CT" }, { ...P(1), side: "T" }, { ...P(2), side: "CT" }, P(3), { ...P(4), side: "T" }, { ...P(5), side: "T" }] });
      await vi.advanceTimersByTimeAsync(3000);
      return { c, src };
    }
    const WALK = [2, 1, 4, 0, 3];
    const shown = (c: Controller) => (c.state.overlay.visible ? `${c.state.overlay.view}:${c.state.overlay.focusSlot}` : "hidden");
    /** Brings the overlay up on the i-th player of the walk (0-based), the way a person would: F6 from the first. */
    const goTo = (c: Controller, i: number) => {
      c.toggleDetail(); // another view: F6 then starts again from the first player
      for (let k = 0; k <= i; k++) c.cyclePlayer();
    };

    it("publishes the walk: players from Leetify, then from csst.at, and not the one with nothing to show", async () => {
      const { c } = await mixedLobby();
      expect(c.state.lobby.cycle).toEqual(WALK);
      expect(listOrder(c.state.lobby.rows).map((r) => r.slot)).toEqual([0, 2, 1, 4, 5, 3]); // the list on screen is another order, with 5 in it
      const seen: string[] = [];
      for (let i = 0; i < 6; i++) {
        c.cyclePlayer();
        seen.push(shown(c));
      }
      expect(seen).toEqual(["player:2", "player:1", "player:4", "player:0", "player:3", "hidden"]);
      c.stop();
    });

    it("tells the position and what each key does from every card of the walk, as the keys do it", async () => {
      const { c } = await mixedLobby();
      for (let i = 0; i < WALK.length; i++) {
        goTo(c, i);
        const hints = cycleHints(c.state.lobby.cycle, c.state.overlay.focusSlot);
        expect(hints).toEqual({ position: i + 1, total: 5, previous: i > 0 ? "back" : "hide", next: i < 4 ? "next" : "hide" });

        c.previousPlayer();
        expect(shown(c)).toBe(hints.previous === "hide" ? "hidden" : `player:${WALK[i - 1]}`);
        goTo(c, i);
        c.cyclePlayer();
        expect(shown(c)).toBe(hints.next === "hide" ? "hidden" : `player:${WALK[i + 1]}`);
      }
      c.stop();
    });

    it("tells where a key jumps when the card shown has left the walk", async () => {
      const { c, src } = await mixedLobby();
      goTo(c, 4); // slot 3, the last
      src.send({ phase: "live", players: [{ ...P(0), side: "CT" }, { ...P(1), side: "T" }, { ...P(2), side: "CT" }] }); // 3 leaves; the same match
      await vi.advanceTimersByTimeAsync(900);
      expect(c.state.overlay).toMatchObject({ visible: true, view: "player", focusSlot: 3 });
      const walk = c.state.lobby.cycle;
      expect(walk).toEqual([2, 1, 0]);
      expect(cycleHints(walk, c.state.overlay.focusSlot)).toEqual({ position: null, total: 3, previous: "last", next: "first" });

      c.previousPlayer();
      expect(shown(c)).toBe("player:0"); // the last
      goTo(c, 1);
      c.toggleDetail();
      src.send({ phase: "live", players: [{ ...P(0), side: "CT" }, { ...P(1), side: "T" }, { ...P(2), side: "CT" }] });
      c.cyclePlayer();
      expect(shown(c)).toBe("player:2"); // the first
      c.stop();
    });
  });

  it("looks up only the first 10 players of a 12-player lobby", async () => {
    const src = new FakeSource();
    const { c, server } = setup({}, src);
    c.start();
    await vi.advanceTimersByTimeAsync(20);
    src.send({ players: Array.from({ length: 12 }, (_, i) => P(i)) });
    await vi.advanceTimersByTimeAsync(900);
    expect(server.s.lookups).toHaveLength(10);
    expect(new Set(server.s.lookups)).toEqual(new Set(Array.from({ length: 10 }, (_, i) => P(i).steamId)));
    const rows = c.state.lobby.rows;
    expect(rows.slice(10).map((r) => r.status)).toEqual(["skipped", "skipped"]);
    expect(rows.slice(0, 10).every((r) => r.classification === "NORMAL")).toBe(true);
    c.stop();
  });

  it("F6 with nobody in the lobby shows the overlay once and hides it on the next press", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    c.cyclePlayer();
    expect(c.state.overlay).toMatchObject({ visible: true, view: "player", focusSlot: null });
    c.cyclePlayer();
    expect(c.state.overlay.visible).toBe(false);
    c.stop();
  });

  it("falls back to the default hotkeys when a saved one is taken at start-up", () => {
    const applyHotkeys = (h: { lobby: string }) => (h.lobby === "F8" ? "F8 is already used by another program." : null);
    const { c } = setup({ hotkeys: { lobby: "F8", detail: "F7" } }, undefined, { applyHotkeys });
    c.start();
    expect(c.state.overlay.hotkey).toBe("Shift+F2");
    expect(c.state.overlay.cycleHotkey).toBe("F6");
    expect(c.state.notice).toMatch(/F8 is already used/);
    c.stop();
  });

  it("turns starting with Windows on and off where it's offered", () => {
    expect(setup().c.state.startWithWindows).toBeNull();
    let on = false;
    const { c } = setup({}, undefined, { startup: { get: () => on, set: (v) => (on = v) } });
    expect(c.state.startWithWindows).toBe(false);
    c.setStartWithWindows(true);
    expect(on).toBe(true);
    expect(c.state.startWithWindows).toBe(true);
  });

  describe("update check", () => {
    it("starts with nothing known, and shows a newer release", () => {
      const { c } = setup();
      expect(c.state.update).toEqual({ available: false, remoteVersion: null, checked: false });
      c.setUpdateResult({ status: "available", remoteVersion: "1.2.0" });
      expect(c.state.update).toEqual({ available: true, remoteVersion: "1.2.0", checked: true });
    });

    it("counts \"up to date\" as an answer, and takes down a banner for a release that is no longer the latest", () => {
      const { c } = setup();
      c.setUpdateResult({ status: "current" });
      expect(c.state.update).toEqual({ available: false, remoteVersion: null, checked: true });
      c.setUpdateResult({ status: "available", remoteVersion: "1.2.0" });
      c.setUpdateResult({ status: "current" });
      expect(c.state.update).toEqual({ available: false, remoteVersion: null, checked: true });
    });

    it("doesn't count a failed check as an answer: nothing is checked, and a banner stays", () => {
      const { c } = setup();
      let published = 0;
      c.on("state", () => published++);
      c.setUpdateResult({ status: "failed", reason: "can't reach GitHub (fetch failed)" });
      expect(c.state.update).toEqual({ available: false, remoteVersion: null, checked: false });
      expect(published).toBe(0);

      c.setUpdateResult({ status: "available", remoteVersion: "1.2.0" });
      c.setUpdateResult({ status: "failed", reason: "GitHub answered HTTP 403" });
      expect(c.state.update).toEqual({ available: true, remoteVersion: "1.2.0", checked: true });
    });
  });
  describe("adding a player by hand", () => {
    class ManualSource extends FakeSource {
      added: string[] = [];
      result: AddPlayerResult = "added";
      removed: string[] = [];
      named: [string, string][] = [];
      addPlayer(steamId: string): AddPlayerResult {
        this.added.push(steamId);
        return this.result;
      }
      setPlayerName(steamId: string, name: string): boolean {
        this.named.push([steamId, name]);
        return true;
      }
      removePlayer(steamId: string): boolean {
        this.removed.push(steamId);
        return true;
      }
    }
    const ID = "76561198000000007";

    it("adds a SteamID64, SteamID2 or profile link to the match, and clears an old notice", async () => {
      const src = new ManualSource();
      const { c } = setup({}, src);
      c.start();
      c.state.notice = "old";
      expect(await c.addPlayer(ID)).toBe(true);
      expect(await c.addPlayer(`https://steamcommunity.com/profiles/${ID}`)).toBe(true);
      expect(await c.addPlayer("STEAM_0:1:19867136")).toBe(true);
      expect(src.added).toEqual([ID, ID, "76561198000000001"]);
      expect(c.state.notice).toBeNull();
      c.stop();
    });

    it("says why when the text names no player, or the source won't take one", async () => {
      const src = new ManualSource();
      const { c } = setup({}, src);
      c.start();
      expect(await c.addPlayer("not a player")).toBe(false);
      expect(c.state.notice).toMatch(/isn't a SteamID64/);
      expect(src.added).toEqual([]);

      for (const [result, text] of [["duplicate", /already in the list/], ["full", /up to 5 players at a time/]] as const) {
        src.result = result;
        expect(await c.addPlayer(ID)).toBe(false);
        expect(c.state.notice).toMatch(text);
      }
      c.stop();

      const replay = setup({}).c; // a replay can't add players
      replay.start();
      expect(await replay.addPlayer(ID)).toBe(false);
      expect(replay.state.notice).toMatch(/can't add players/);
      replay.stop();
    });

    it("looks a custom profile name up at Steam, with the Steam key when there is one", async () => {
      const src = new ManualSource();
      const { c } = setup({ steamApiKey: "steam-key" }, src);
      c.start();
      vanity.resolveVanity.mockClear();
      expect(await c.addPlayer("https://steamcommunity.com/id/some_name")).toBe(true);
      expect(vanity.resolveVanity.mock.calls[0].slice(0, 2)).toEqual(["some_name", "steam-key"]);
      expect(src.added).toEqual(["76561198000000009"]);

      vanity.resolveVanity.mockResolvedValueOnce({ ok: false, reason: "not-found" });
      expect(await c.addPlayer("https://steamcommunity.com/id/nobody_here")).toBe(false);
      expect(c.state.notice).toMatch(/no profile called "nobody_here"/);
      vanity.resolveVanity.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
      expect(await c.addPlayer("https://steamcommunity.com/id/some_name")).toBe(false);
      expect(c.state.notice).toMatch(/SteamID64 instead/);
      expect(src.added).toEqual(["76561198000000009"]); // nothing was added by the failures
      c.stop();
    });

    describe("naming them", () => {
      beforeEach(() => playerName.lookupPlayerName.mockReset().mockResolvedValue(null));
      const lastLookup = () => playerName.lookupPlayerName.mock.calls.at(-1)?.slice(0, 2);

      it("looks the name up with the Steam key when there is one, and puts it on the player", async () => {
        const src = new ManualSource();
        const { c } = setup({ steamApiKey: "steam-key" }, src);
        c.start();
        playerName.lookupPlayerName.mockResolvedValueOnce("Some Name");
        expect(await c.addPlayer(ID)).toBe(true); // doesn't wait for the name
        await vi.advanceTimersByTimeAsync(10);
        expect(lastLookup()).toEqual([ID, "steam-key"]);
        expect(src.named).toEqual([[ID, "Some Name"]]);
        c.stop();
      });

      it("asks without a key when there is none, which is the mini-profile page's cue", async () => {
        const src = new ManualSource();
        const { c } = setup({}, src);
        c.start();
        await c.addPlayer(ID);
        await vi.advanceTimersByTimeAsync(10);
        expect(lastLookup()).toEqual([ID, null]);
        c.stop();
      });

      it("uses a Steam key from the environment too", async () => {
        const src = new ManualSource();
        const { c } = setup({}, src, { steamApiKey: "env-key" });
        c.start();
        await c.addPlayer(ID);
        await vi.advanceTimersByTimeAsync(10);
        expect(lastLookup()).toEqual([ID, "env-key"]);
        c.stop();
      });

      it("names a player added by profile link by the ID the link turned out to be", async () => {
        const src = new ManualSource();
        const { c } = setup({}, src);
        c.start();
        playerName.lookupPlayerName.mockResolvedValueOnce("Linked Name");
        await c.addPlayer("https://steamcommunity.com/id/some_name");
        await vi.advanceTimersByTimeAsync(10);
        expect(src.named).toEqual([["76561198000000009", "Linked Name"]]);
        c.stop();
      });

      it("leaves the name alone when Steam can't say, or the lookup fails", async () => {
        const src = new ManualSource();
        const { c } = setup({}, src);
        c.start();
        await c.addPlayer(ID); // null by default
        playerName.lookupPlayerName.mockRejectedValueOnce(new Error("boom"));
        await c.addPlayer(ID);
        await vi.advanceTimersByTimeAsync(10);
        expect(playerName.lookupPlayerName).toHaveBeenCalledTimes(2);
        expect(src.named).toEqual([]);
        expect(c.state.notice).toBeNull();
        c.stop();
      });

      it("doesn't look for a name when nobody was added", async () => {
        const src = new ManualSource();
        const { c } = setup({}, src);
        c.start();
        await c.addPlayer("not a player");
        for (const result of ["duplicate", "full", "unsupported"] as const) {
          src.result = result;
          await c.addPlayer(ID);
        }
        await vi.advanceTimersByTimeAsync(10);
        expect(playerName.lookupPlayerName).not.toHaveBeenCalled();
        c.stop();
      });

      it("drops a name that arrives after the controller was stopped", async () => {
        const src = new ManualSource();
        const { c } = setup({}, src);
        c.start();
        let arrive!: (name: string) => void;
        playerName.lookupPlayerName.mockReturnValueOnce(new Promise<string>((r) => (arrive = r)));
        await c.addPlayer(ID);
        c.stop();
        arrive("Late Name");
        await vi.advanceTimersByTimeAsync(10);
        expect(src.named).toEqual([]);
      });
    });

    it("lists added players with no match behind them as a list of their own: no match, no overlay, no siren", async () => {
      const src = new FakeSource();
      const { c, server } = setup({}, src);
      server.s.profiles[P(3).steamId] = VERY_HIGH();
      c.start();
      src.send({ players: [{ ...P(3), via: "manual" }] }); // what the source announces in the menu or with CS2 closed
      await vi.advanceTimersByTimeAsync(100);
      expect(c.state.match).toBeNull();
      expect(c.state.lobby.rows.map((r) => [r.steamId, r.classification])).toEqual([[P(3).steamId, "VERY_HIGH"]]);
      expect(c.state.overlay.visible).toBe(false);
      expect(c.state.alert.seq).toBe(0);

      src.send({ players: [P(0), P(1), { ...P(3), via: "manual" }] }); // a match begins: now it is one, and the siren is on
      await vi.advanceTimersByTimeAsync(100);
      expect(c.state.match).not.toBeNull();
      expect(c.state.alert.seq).toBe(1);
      c.stop();
    });

    it("takes an added player off the list through the source", () => {
      const src = new ManualSource();
      const { c } = setup({}, src);
      c.start();
      c.removePlayer(ID);
      expect(src.removed).toEqual([ID]);
      c.stop();
    });

    it("checks an added player on Leetify like anyone else, siren included", async () => {
      const src = new FakeSource();
      const { c, server } = setup({}, src);
      server.s.profiles[P(3).steamId] = VERY_HIGH();
      c.start();
      src.send({ players: [P(0), P(3)] }); // what the source announces once a player was added
      await vi.advanceTimersByTimeAsync(100);
      expect(c.state.lobby.rows.map((r) => r.classification)).toEqual(["NORMAL", "VERY_HIGH"]);
      expect(c.state.alert.seq).toBe(1);
      c.stop();
    });
  });

  it("passes on that a map has no players list, even with nobody in the lobby", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    expect(c.state.game.rosterUnavailable).toBe(false);
    src.send({ players: [], rosterUnavailable: true });
    expect(c.state.game.rosterUnavailable).toBe(true);
    expect(c.state.match).toBeNull(); // still no lobby to show
    src.send({ players: [P(0), P(1)], rosterUnavailable: true });
    expect(c.state.game.rosterUnavailable).toBe(true);
    expect(c.state.match).not.toBeNull();
    src.send({ players: [] });
    expect(c.state.game.rosterUnavailable).toBe(false);
    c.stop();
  });

  it("rescans on the Rescan button by asking the source to read again now", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.rescan();
    expect(src.refreshed).toBe(1);
  });

  it("passes on that Steam says the player is Invisible, and takes it back", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    expect(c.state.game.rosterInvisible).toBe(false);
    src.send({ players: [], rosterInvisible: true });
    expect(c.state.game.rosterInvisible).toBe(true);
    src.send({ players: [] });
    expect(c.state.game.rosterInvisible).toBe(false);
    c.stop();
  });

  it("makes a bug report text: version, system, and what the source saw", async () => {
    const src = new FakeSource();
    src.diagnostics = () => "reads of Steam's players list: 3";
    const { c } = setup({}, src);
    const text = c.diagnostics();
    expect(text).toContain(`CS2Clean ${c.state.version} on ${process.platform}`);
    if (process.platform === "linux") expect(text).toMatch(/\ndisplay: \w+ session, the app runs on /);
    expect(text).toContain("reads of Steam's players list: 3");
  });

  it("passes on that the source has given up on the players list, and takes it back", async () => {
    const src = new FakeSource();
    const { c } = setup({}, src);
    c.start();
    expect(c.state.game.rosterGaveUp).toBe(false);
    src.send({ players: [], rosterUnavailable: true });
    expect(c.state.game).toMatchObject({ rosterUnavailable: true, rosterGaveUp: false });
    src.send({ players: [], rosterUnavailable: true, rosterGaveUp: true });
    expect(c.state.game).toMatchObject({ rosterUnavailable: true, rosterGaveUp: true });
    src.send({ players: [] });
    expect(c.state.game).toMatchObject({ rosterUnavailable: false, rosterGaveUp: false });
    c.stop();
  });
});
