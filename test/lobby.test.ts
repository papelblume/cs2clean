import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MatchState } from "../src/shared/types";
import { LobbyService, LookupBlocked, type LobbyAnswer } from "../src/main/lobby";
import { MAX_LOOKUPS, MAX_MANUAL } from "../src/shared/lobby-size";

// The Steam Web API call behind the friendship groups; the tests count and steer it.
const groupPlayers = vi.hoisted(() =>
  vi.fn(async (ids: string[], _key: string) => ({ groups: ids.map((id) => [id]), private: [] as string[], errors: [] as string[] })));
vi.mock("../src/main/steam/friends", () => ({ groupPlayers }));

type Grouping = { groups: string[][]; private: string[]; errors: string[] };
/** The next `n` calls of groupPlayers stay open until the test settles them. */
function holdGrouping(n: number) {
  const open: { resolve: (r: Grouping) => void; reject: (e: Error) => void }[] = [];
  for (let i = 0; i < n; i++)
    groupPlayers.mockImplementationOnce(() => new Promise<Grouping>((resolve, reject) => { open.push({ resolve, reject }); }));
  return open;
}

const player = (slot: number, steamId: string | null) => ({ slot, name: `p${slot}`, steamId, side: "CT" as const, isLocal: false });
const match = (...ids: (string | null)[]): MatchState => ({ map: null, mode: null, localSteamId: null, players: ids.map((id, i) => player(i, id)) });
const matchOn = (map: string, ...ids: string[]): MatchState => ({ ...match(...ids), map, mode: "competitive" });

const A = "76561198000000001", B = "76561198000000002", C = "76561198000000003", D = "76561198000000004", E = "76561198000000005";
const ok = (steamId: string) => ({ steamId, classification: "NORMAL" as const, totalMatches: 3 });
const limited = (steamId: string, retryAfterMs: number) =>
  ({ steamId, classification: null, totalMatches: 0, transient: true, retryAfterMs, note: "Leetify's request limit was hit" });

describe("LobbyService", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("asks once for a filling lobby, and not again for known players", async () => {
    const lookup = vi.fn(async (ids: string[]) => ids.map((steamId) => ({ steamId, classification: "NORMAL" as const, totalMatches: 3 })));
    const lobby = new LobbyService(lookup, () => {}, { debounceMs: 100 });
    lobby.setMatch(match("76561198000000001"));
    lobby.setMatch(match("76561198000000001", "76561198000000002", null));
    expect(lobby.rows().map((r) => r.status)).toEqual(["loading", "loading", "no-steam-id"]);
    await vi.advanceTimersByTimeAsync(150);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls[0][0]).toEqual(["76561198000000001", "76561198000000002"]);
    expect(lobby.rows()[0]).toMatchObject({ status: "ok", classification: "NORMAL", totalMatches: 3 });

    // Same players again (e.g. a kills update): no new request.
    lobby.setMatch(match("76561198000000002", "76561198000000001"));
    await vi.advanceTimersByTimeAsync(500);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("looks up players added by hand on top of the lobby's size", async () => {
    const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
    const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, maxPlayers: 2 });
    const manual = (slot: number, id: string) => ({ ...player(slot, id), via: "manual" as const });
    lobby.setMatch({ ...match(A, B, C), players: [player(0, A), player(1, B), player(2, C), manual(3, D)] });
    expect(lobby.rows().map((r) => r.status)).toEqual(["loading", "loading", "skipped", "loading"]); // C is over the cap, D was added
    await vi.advanceTimersByTimeAsync(50);
    expect(lookup.mock.calls.flatMap((c) => c[0]).sort()).toEqual([A, B, D]);
    expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok", "skipped", "ok"]);

    // Adding another one is a roster change: it gets looked up too.
    lobby.setMatch({ ...match(A, B, C), players: [player(0, A), player(1, B), player(2, C), manual(3, D), manual(4, E)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(lookup.mock.calls.flatMap((c) => c[0])).toContain(E);
    expect(lobby.rows()[4].status).toBe("ok");
  });

  it("shows the error and retries", async () => {
    let fail = true;
    const lookup = vi.fn(async (ids: string[]) => {
      if (fail) throw new Error("the server can't be reached");
      return ids.map((steamId) => ({ steamId, classification: "HIGH" as const, totalMatches: 9 }));
    });
    const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 1000 });
    lobby.setMatch(match("76561198000000001"));
    await vi.advanceTimersByTimeAsync(20);
    expect(lobby.error).toBe("the server can't be reached");
    expect(lobby.rows()[0].status).toBe("error");
    fail = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(lobby.error).toBeNull();
    expect(lobby.rows()[0]).toMatchObject({ status: "ok", classification: "HIGH" });
  });

  it("asks again later for a player Leetify rate-limited, and not for the others", async () => {
    let limited = true;
    const lookup = vi.fn(async (ids: string[]) =>
      ids.map((steamId) => steamId === "76561198000000002" && limited
        ? { steamId, classification: null, totalMatches: 0, transient: true, retryAfterMs: 5000, note: "Leetify's request limit was hit" }
        : { steamId, classification: "NORMAL" as const, totalMatches: 30 }));
    const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 1000 });
    lobby.setMatch(match("76561198000000001", "76561198000000002"));
    await vi.advanceTimersByTimeAsync(20);
    expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "error"]);
    expect(lobby.rows()[1].note).toMatch(/request limit/);
    expect(lobby.error).toMatch(/request limit/);

    await vi.advanceTimersByTimeAsync(4000); // inside Retry-After: nothing yet
    expect(lookup).toHaveBeenCalledTimes(1);
    limited = false;
    await vi.advanceTimersByTimeAsync(1500);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[1][0]).toEqual(["76561198000000002"]); // only the one that failed
    expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok"]);
    expect(lobby.error).toBeNull();
  });

  describe("a lookup that hands over some answers early", () => {
    /** A lookup that gives `early` right away and the full list only when `release()` is called. */
    function slowLookup(early: (ids: string[]) => LobbyAnswer[], final: (ids: string[]) => LobbyAnswer[]) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const lookup = vi.fn(async (ids: string[], onEarly?: (a: LobbyAnswer[]) => void) => {
        onEarly?.(early(ids));
        await gate;
        return final(ids);
      });
      return { lookup, release };
    }

    it("shows them while the rest is still out, and the others stay 'loading'", async () => {
      const { lookup, release } = slowLookup((ids) => [ok(ids[0])], (ids) => ids.map(ok));
      let changes = 0;
      const lobby = new LobbyService(lookup, () => changes++, { debounceMs: 10 });
      lobby.setMatch(match(A, B));
      await vi.advanceTimersByTimeAsync(20);
      expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "loading"]);
      expect(lobby.rows()[0]).toMatchObject({ classification: "NORMAL", totalMatches: 3 });
      expect(lobby.updatedAt).not.toBeNull();
      const before = changes;
      expect(before).toBeGreaterThan(1); // the window was told when the early answer came, not only at the end

      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok"]);
      expect(changes).toBeGreaterThan(before);
      expect(lookup).toHaveBeenCalledTimes(1); // nobody is asked twice
    });

    it("shows each early answer as it comes, when the lookup hands them over one by one", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let early!: (a: LobbyAnswer[]) => void;
      const lookup = vi.fn(async (ids: string[], onEarly?: (a: LobbyAnswer[]) => void) => {
        early = onEarly!;
        await gate;
        return ids.map(ok);
      });
      let changes = 0;
      const lobby = new LobbyService(lookup, () => changes++, { debounceMs: 10 });
      lobby.setMatch(match(A, B, C));
      await vi.advanceTimersByTimeAsync(20);
      expect(lobby.rows().map((r) => r.status)).toEqual(["loading", "loading", "loading"]);

      early([ok(B)]);
      expect(lobby.rows().map((r) => r.status)).toEqual(["loading", "ok", "loading"]);
      const afterFirst = changes;
      early([ok(A)]);
      expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok", "loading"]);
      expect(changes).toBeGreaterThan(afterFirst); // the window was told each time

      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
      expect(lookup).toHaveBeenCalledTimes(1);
    });

    it("leaves a temporary failure to the final answers: no 'error' row, no retry timer, until they arrive", async () => {
      const { lookup, release } = slowLookup((ids) => [limited(ids[0], 5000)], (ids) => [limited(ids[0], 5000), ok(ids[1])]);
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10 });
      lobby.setMatch(match(A, B));
      await vi.advanceTimersByTimeAsync(20);
      expect(lobby.rows().map((r) => r.status)).toEqual(["loading", "loading"]);
      expect(lobby.error).toBeNull();

      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(lobby.rows().map((r) => r.status)).toEqual(["error", "ok"]);
      expect(lobby.error).toMatch(/request limit/);
      await vi.advanceTimersByTimeAsync(4000); // still inside Retry-After
      expect(lookup).toHaveBeenCalledTimes(1);
    });

    it("counts the local player as looked up once their early answer is in", async () => {
      const { lookup, release } = slowLookup((ids) => [ok(ids[0])], (ids) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A });
      lobby.setMatch(match(A, B));
      await vi.advanceTimersByTimeAsync(20);
      release();
      await vi.advanceTimersByTimeAsync(2000);
      lobby.setMatch(match(A, B, C)); // a player joins: only the new one is asked about
      await vi.advanceTimersByTimeAsync(20);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(lookup.mock.calls[1][0]).toEqual([C]);
    });

    it("drops an early answer that arrives after the service was disposed", async () => {
      let late!: (a: LobbyAnswer[]) => void;
      const lookup = vi.fn((_ids: string[], onEarly?: (a: LobbyAnswer[]) => void) => new Promise<LobbyAnswer[]>(() => { late = onEarly!; }));
      let changes = 0;
      const lobby = new LobbyService(lookup, () => changes++, { debounceMs: 10 });
      lobby.setMatch(match(A));
      await vi.advanceTimersByTimeAsync(20);
      const before = changes;
      lobby.dispose();
      late([ok(A)]);
      expect(changes).toBe(before);
      expect(lobby.rows()[0].status).toBe("loading");
    });
  });

  // SteamSource re-announces the match on every GSI post and every scan (every 10 s or less). The tests below pass
  // `localSteamId`, as the app does; without it the per-match state that used to be reset on each call stays hidden.
  describe("a match that is announced again", () => {
    beforeEach(() => { groupPlayers.mockClear(); }); // braces: a returned function would run as a teardown

    it("looks the local player up once per match, even if they have no Leetify profile", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map((steamId) =>
        steamId === A ? { steamId, classification: null, totalMatches: 0, note: "No Leetify profile" } : ok(steamId)));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A });
      for (let i = 0; i < 5; i++) {
        lobby.setMatch(matchOn("de_dust2", A, B));
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0][0]).toEqual([A, B]);
    });

    it("is still the same match when its map name arrives after its roster", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A, steamApiKey: "key" });
      lobby.setMatch(match(A, B)); // found in Steam's list before the game said which map this is
      await vi.advanceTimersByTimeAsync(50);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(groupPlayers).toHaveBeenCalledTimes(1);

      lobby.setMatch(matchOn("de_mirage", A, B));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lookup).toHaveBeenCalledTimes(1); // the local player isn't looked up again for a "new" match
      expect(groupPlayers).toHaveBeenCalledTimes(1);
    });

    it("groups friends once for an unchanged roster, and again when a player joins", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A, steamApiKey: "key" });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50);
      expect(groupPlayers).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 4; i++) {
        lobby.setMatch(matchOn("de_dust2", A, B));
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(groupPlayers).toHaveBeenCalledTimes(1);

      // A late joiner must still end up in the groups, although the match itself is the same.
      lobby.setMatch(matchOn("de_dust2", A, B, C));
      await vi.advanceTimersByTimeAsync(50);
      expect(groupPlayers).toHaveBeenCalledTimes(2);
      expect(groupPlayers.mock.calls[1][0]).toEqual([A, B, C]);
    });

    it("keeps a Retry-After backoff, also when the roster changes meanwhile", async () => {
      let limit = true;
      const lookup = vi.fn(async (ids: string[]) => ids.map((id) => (id === B && limit ? limited(id, 60_000) : ok(id))));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 1000, localSteamId: A });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(20);
      expect(lookup).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 5; i++) { // 50 s of heartbeats; C joins from the third on
        lobby.setMatch(i >= 2 ? matchOn("de_dust2", A, B, C) : matchOn("de_dust2", A, B));
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(lookup).toHaveBeenCalledTimes(1);

      limit = false;
      await vi.advanceTimersByTimeAsync(11_000); // past the 60 s
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(lookup.mock.calls[1][0]).toEqual([B, C]);
    });

    it("keeps the retry after a failed lookup, too", async () => {
      let fail = true;
      const lookup = vi.fn(async (ids: string[]) => { if (fail) throw new Error("offline"); return ids.map(ok); });
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 30_000, localSteamId: A });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(20);
      for (let i = 0; i < 2; i++) { lobby.setMatch(matchOn("de_dust2", A, B)); await vi.advanceTimersByTimeAsync(10_000); }
      expect(lookup).toHaveBeenCalledTimes(1);
      fail = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lookup).toHaveBeenCalledTimes(2);
    });

    describe("when asking again can't help (LookupBlocked)", () => {
      const WHY = "Leetify wants an API key. Add one under Settings.";

      it("asks once, shows the reason (also for players who join later), and waits for a new key", async () => {
        let blocked = true;
        const lookup = vi.fn(async (ids: string[]) => { if (blocked) throw new LookupBlocked(WHY); return ids.map(ok); });
        const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 1000, localSteamId: A });
        lobby.setMatch(matchOn("de_dust2", A, B));
        await vi.advanceTimersByTimeAsync(20);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(lobby.error).toBe(WHY);
        expect(lobby.rows()[0]).toMatchObject({ status: "error", note: WHY });

        for (let i = 0; i < 6; i++) { // a minute of heartbeats; C joins from the third on
          lobby.setMatch(i >= 2 ? matchOn("de_dust2", A, B, C) : matchOn("de_dust2", A, B));
          await vi.advanceTimersByTimeAsync(10_000);
        }
        expect(lookup).toHaveBeenCalledTimes(1); // no retry every 15 seconds, no lookup for the player who joined
        expect(lobby.rows()[2]).toMatchObject({ status: "error", note: WHY }); // and not a "loading" that never ends

        blocked = false; // the key was changed
        lobby.clear();
        await vi.advanceTimersByTimeAsync(20);
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(lookup.mock.calls[1][0]).toEqual([A, B, C]);
        expect(lobby.error).toBeNull();
        expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
      });

      it("asks once more for every new match", async () => {
        const lookup = vi.fn(async (_ids: string[]): Promise<LobbyAnswer[]> => { throw new LookupBlocked(WHY); });
        const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 1000, localSteamId: A });
        lobby.setMatch(matchOn("de_dust2", A, B));
        await vi.advanceTimersByTimeAsync(20);
        lobby.setMatch(matchOn("de_inferno", A, B)); // another map: another match
        await vi.advanceTimersByTimeAsync(20);
        expect(lookup).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(lookup).toHaveBeenCalledTimes(2);
      });

      it("is not told apart from a hiccup by a plain Error: that one is still retried", async () => {
        const lookup = vi.fn(async (_ids: string[]): Promise<LobbyAnswer[]> => { throw new Error("offline"); });
        const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 1000, localSteamId: A });
        lobby.setMatch(matchOn("de_dust2", A, B));
        await vi.advanceTimersByTimeAsync(20 + 3000);
        expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(3);
      });

      it("drops a refusal that was already out when the key changed", async () => {
        const out: ((e: Error) => void)[] = [];
        const lookup = vi.fn((ids: string[]) =>
          out.length === 0 ? new Promise<LobbyAnswer[]>((_, reject) => out.push(reject)) : Promise.resolve(ids.map(ok)));
        const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, retryMs: 1000, localSteamId: A });
        lobby.setMatch(matchOn("de_dust2", A, B));
        await vi.advanceTimersByTimeAsync(20);
        expect(lookup).toHaveBeenCalledTimes(1); // out, with the old key
        lobby.clear(); // the new key
        out[0](new LookupBlocked(WHY)); // the old key's answer arrives
        await vi.advanceTimersByTimeAsync(2000);
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(lobby.error).toBeNull();
        expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok"]);
      });
    });

    it("starts fresh for another match: after a gap, on another map, and for a new lobby on the same map", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A, steamApiKey: "key" });
      const settle = () => vi.advanceTimersByTimeAsync(50);

      lobby.setMatch(matchOn("de_dust2", A, B));
      await settle();
      expect(lookup).toHaveBeenCalledTimes(1);

      lobby.setMatch(null); // the game left the lobby in between
      lobby.setMatch(matchOn("de_dust2", A, B));
      await settle();
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(lookup.mock.calls[1][0]).toEqual([A]); // the local player again; B is still known

      lobby.setMatch(matchOn("de_mirage", A, B));
      await settle();
      expect(lookup).toHaveBeenCalledTimes(3);

      lobby.setMatch(matchOn("de_mirage", A, D, E)); // back to back, same map: none of the old opponents is left
      await settle();
      expect(lookup).toHaveBeenCalledTimes(4);
      expect(lookup.mock.calls[3][0]).toEqual([A, D, E]);
      expect(groupPlayers).toHaveBeenCalledTimes(4);
    });

    it("looks the local player up again when the first attempt in a match was rate-limited", async () => {
      let limit = false;
      const lookup = vi.fn(async (ids: string[]) => ids.map((id) => (id === A && limit ? limited(id, 5000) : ok(id))));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(20);
      lobby.setMatch(null);

      limit = true; // next match: A is cached from before, but the fresh lookup is refused
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(20);
      expect(lookup).toHaveBeenCalledTimes(2);
      limit = false;
      await vi.advanceTimersByTimeAsync(6000);
      expect(lookup).toHaveBeenCalledTimes(3);
      expect(lookup.mock.calls[2][0]).toEqual([A]);
    });

    it("drops a friendship result that arrives after the roster has moved on", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const open = holdGrouping(2);
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A, steamApiKey: "key" });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50); // pass 1 for [A, B] is in flight
      lobby.setMatch(matchOn("de_dust2", A, B, C));
      await vi.advanceTimersByTimeAsync(50); // pass 2 for [A, B, C]
      expect(open).toHaveLength(2);

      open[1].resolve({ groups: [[A, B, C]], private: [], errors: [] });
      await vi.advanceTimersByTimeAsync(0);
      open[0].resolve({ groups: [[A], [B]], private: [], errors: [] }); // the old, partial answer comes last
      await vi.advanceTimersByTimeAsync(0);
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["3 friends", "3 friends", "3 friends"]);
    });
  });
  describe("the Steam key changes while a match is on", () => {
    beforeEach(() => { groupPlayers.mockClear(); });
    const grouped = (ids: string[]) => ({ groups: [ids], private: [] as string[], errors: [] as string[] });

    it("groups the current lobby right away with a new key, and drops the groups when the key is removed", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50);
      expect(groupPlayers).not.toHaveBeenCalled();

      groupPlayers.mockImplementationOnce(async (ids) => grouped(ids));
      lobby.setSteamApiKey("key");
      await vi.advanceTimersByTimeAsync(0);
      expect(groupPlayers).toHaveBeenCalledTimes(1);
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["2 friends", "2 friends"]);

      lobby.setSteamApiKey(null);
      expect(lobby.rows().map((r) => r.groupName)).toEqual([null, null]);
      expect(lobby.rows().map((r) => r.status)).toEqual(["ok", "ok"]); // the lookups are kept
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(groupPlayers).toHaveBeenCalledTimes(1);
    });

    it("ignores a pass that started with the old key, and its complaint about it", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const open = holdGrouping(2);
      const onFriendshipKeyError = vi.fn();
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A, steamApiKey: "old", onFriendshipKeyError });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50); // pass 1, old key, in flight
      lobby.setSteamApiKey("new");
      await vi.advanceTimersByTimeAsync(0); // pass 2, new key
      expect(open).toHaveLength(2);
      expect(groupPlayers.mock.calls.map((c) => c[1])).toEqual(["old", "new"]);

      open[1].resolve(grouped([A, B]));
      await vi.advanceTimersByTimeAsync(0);
      open[0].reject(new Error("Steam API key invalid or missing: forbidden"));
      await vi.advanceTimersByTimeAsync(0);
      expect(onFriendshipKeyError).not.toHaveBeenCalled();
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["2 friends", "2 friends"]);
    });
  });

  describe("friendship grouping that Steam couldn't answer in full", () => {
    beforeEach(() => { groupPlayers.mockClear(); });
    const grouped = (ids: string[]) => ({ groups: [ids], private: [] as string[], errors: [] as string[] });
    const singles = (ids: string[], errors: string[]) => ({ groups: ids.map((id) => [id]), private: [] as string[], errors });
    const setup = (o: { onFriendshipError?: (n: number) => void; onFriendshipKeyError?: (m: string) => void } = {}) => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: A, steamApiKey: "key", friendshipRetryMs: 1000, ...o });
      return lobby;
    };

    it("is asked again after a while when Steam answered for only some players, without any notice if that fixes it", async () => {
      const onFriendshipError = vi.fn();
      const lobby = setup({ onFriendshipError });
      groupPlayers.mockImplementationOnce(async (ids) => singles(ids, [B])); // B's friends list failed
      groupPlayers.mockImplementationOnce(async (ids) => grouped(ids));
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50);
      expect(groupPlayers).toHaveBeenCalledTimes(1);
      expect(lobby.rows().map((r) => r.groupName)).toEqual([null, null]);

      await vi.advanceTimersByTimeAsync(1000);
      expect(groupPlayers).toHaveBeenCalledTimes(2);
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["2 friends", "2 friends"]);

      await vi.advanceTimersByTimeAsync(10 * 60_000); // a complete answer is not asked for again
      expect(groupPlayers).toHaveBeenCalledTimes(2);
      expect(onFriendshipError).not.toHaveBeenCalled();
    });

    it("is asked again when the call fails outright, but not when Steam rejects the key", async () => {
      const onFriendshipKeyError = vi.fn();
      const lobby = setup({ onFriendshipKeyError });
      groupPlayers.mockRejectedValueOnce(new Error("fetch failed"));
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50);
      expect(groupPlayers).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(groupPlayers).toHaveBeenCalledTimes(2); // the default answer is a complete one

      groupPlayers.mockClear();
      const rejected = setup({ onFriendshipKeyError });
      groupPlayers.mockRejectedValueOnce(new Error("Steam API key invalid or missing: Forbidden"));
      rejected.setMatch(matchOn("de_mirage", A, D));
      await vi.advanceTimersByTimeAsync(50);
      expect(onFriendshipKeyError).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(groupPlayers).toHaveBeenCalledTimes(1); // a rejected key stays rejected: no retries
      expect(onFriendshipKeyError).toHaveBeenCalledTimes(1);
    });

    it("gives up after three retries, and only then says that grouping is unavailable", async () => {
      const onFriendshipError = vi.fn();
      const lobby = setup({ onFriendshipError });
      for (let i = 0; i < 4; i++) groupPlayers.mockImplementationOnce(async (ids) => singles(ids, [B]));
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(2000);
      expect(groupPlayers).toHaveBeenCalledTimes(3);
      expect(onFriendshipError).not.toHaveBeenCalled(); // still trying

      await vi.advanceTimersByTimeAsync(1000);
      expect(groupPlayers).toHaveBeenCalledTimes(4);
      expect(onFriendshipError).toHaveBeenCalledTimes(1);
      expect(onFriendshipError).toHaveBeenCalledWith(1);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(groupPlayers).toHaveBeenCalledTimes(4); // the first try and three retries, no more
      expect(onFriendshipError).toHaveBeenCalledTimes(1);
    });

    it("lets a player who joins meanwhile take over: the waiting retry is dropped", async () => {
      const lobby = setup();
      groupPlayers.mockImplementationOnce(async (ids) => singles(ids, [B]));
      groupPlayers.mockImplementationOnce(async (ids) => grouped(ids));
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50); // [A, B] came up short; a retry is waiting
      lobby.setMatch(matchOn("de_dust2", A, B, C));
      await vi.advanceTimersByTimeAsync(50); // [A, B, C] is grouped straight away
      expect(groupPlayers).toHaveBeenCalledTimes(2);
      expect(groupPlayers.mock.calls[1][0]).toEqual([A, B, C]);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(groupPlayers).toHaveBeenCalledTimes(2);
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["3 friends", "3 friends", "3 friends"]);
    });

    it("gets a full set of retries for a new Steam key", async () => {
      const onFriendshipError = vi.fn();
      const lobby = setup({ onFriendshipError });
      for (let i = 0; i < 4; i++) groupPlayers.mockImplementationOnce(async (ids) => singles(ids, [B]));
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(5000);
      expect(onFriendshipError).toHaveBeenCalledTimes(1); // out of retries

      groupPlayers.mockImplementationOnce(async (ids) => singles(ids, [B]));
      groupPlayers.mockImplementationOnce(async (ids) => grouped(ids));
      lobby.setSteamApiKey("new-key");
      await vi.advanceTimersByTimeAsync(1100);
      expect(groupPlayers).toHaveBeenCalledTimes(6); // the new key's first try, and one retry that worked
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["2 friends", "2 friends"]);
      expect(onFriendshipError).toHaveBeenCalledTimes(1);
    });

    it("doesn't show the previous match's groups on the next match's players while it groups them", async () => {
      const lobby = setup();
      groupPlayers.mockImplementationOnce(async (ids) => grouped(ids));
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(50);
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["2 friends", "2 friends"]);

      const open = holdGrouping(1);
      lobby.setMatch(null);
      lobby.setMatch(matchOn("de_mirage", A, B)); // another match, the same two players
      await vi.advanceTimersByTimeAsync(50);
      expect(open).toHaveLength(1); // the new pass is out
      expect(lobby.rows().map((r) => r.groupName)).toEqual([null, null]);

      open[0].resolve(grouped([A, B]));
      await vi.advanceTimersByTimeAsync(0);
      expect(lobby.rows().map((r) => r.groupName)).toEqual(["2 friends", "2 friends"]);
    });
  });

  describe("an answer that may change soon", () => {
    it("is asked again after its own, shorter time; settled answers keep the usual one", async () => {
      let broken = true;
      const lookup = vi.fn(async (ids: string[]) => ids.map((steamId) => steamId === B && broken
        ? { steamId, classification: "INSUFFICIENT_DATA" as const, totalMatches: 0, note: "the fallback was broken", recheckAfterMs: 5 * 60_000 }
        : ok(steamId)));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10 });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(20);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lobby.rows()[1]).toMatchObject({ status: "ok", classification: "INSUFFICIENT_DATA" });

      broken = false;
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      lobby.setMatch(matchOn("de_dust2", A, B)); // the game announces the same match again, inside the five minutes
      await vi.advanceTimersByTimeAsync(1000);
      expect(lookup).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(61_000);
      lobby.setMatch(matchOn("de_dust2", A, B)); // ...and again after them
      await vi.advanceTimersByTimeAsync(1000);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(lookup.mock.calls[1][0]).toEqual([B]); // only the provisional answer is asked again
      expect(lobby.rows()[1]).toMatchObject({ classification: "NORMAL" });

      await vi.advanceTimersByTimeAsync(60 * 60_000);
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(1000);
      expect(lookup).toHaveBeenCalledTimes(2); // B's new answer is a settled one: the usual six hours apply
    });
  });

  // A full lobby is MAX_LOOKUPS players, and players the user adds by hand come on top of them. When that came to more than
  // ten IDs at one time, the overflow was parked in a queue that nothing ever drained, so a player removed again was
  // asked about once a second for the rest of the match.
  describe("more players than a lobby holds", () => {
    const sid = (n: number) => `7656119800000${String(n).padStart(4, "0")}`;
    const lobbyIds = Array.from({ length: MAX_LOOKUPS }, (_, i) => sid(100 + i));
    const manual = (slot: number, steamId: string) => ({ ...player(slot, steamId), via: "manual" as const });
    /** A full lobby, with the given players added by hand after it. */
    const withManual = (...ids: string[]): MatchState => ({
      ...matchOn("de_dust2", ...lobbyIds),
      players: [...lobbyIds.map((id, i) => player(i, id)), ...ids.map((id, i) => manual(lobbyIds.length + i, id))],
    });

    it("stops asking about a player who was added by hand while the whole lobby was unknown, and removed again", async () => {
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: lobbyIds[0] });
      lobby.setMatch(withManual(sid(200))); // one more than a full lobby, all unknown: they are asked about together
      await vi.advanceTimersByTimeAsync(1000);
      expect(lookup.mock.calls.flatMap((c) => c[0]).sort()).toEqual([...lobbyIds, sid(200)].sort());

      const asked = lookup.mock.calls.length;
      lobby.setMatch(withManual()); // "Remove": the player is off the list
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookup).toHaveBeenCalledTimes(asked); // it used to ask about the removed player every debounce, for good
      expect(vi.getTimerCount()).toBe(0);
    });

    it("looks up a full lobby and the most players that can be added by hand on top of it, each once", async () => {
      const added = Array.from({ length: MAX_MANUAL }, (_, i) => sid(200 + i));
      const lookup = vi.fn(async (ids: string[]) => ids.map(ok));
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: lobbyIds[0] });
      lobby.setMatch(withManual(...added));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookup.mock.calls.flatMap((c) => c[0]).sort()).toEqual([...lobbyIds, ...added].sort()); // all of them, none twice
      expect(lobby.rows().every((r) => r.status === "ok")).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("looks up a player added by hand while the lobby's lookup is still out, once that is back", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const lookup = vi.fn(async (ids: string[], onEarly?: (a: LobbyAnswer[]) => void) => {
        if (ids.length > 1) { onEarly?.(ids.slice(0, 7).map(ok)); await gate; } // seven answered, three still out (a slow csst.at scrape)
        return ids.map(ok);
      });
      const lobby = new LobbyService(lookup, () => {}, { debounceMs: 10, localSteamId: lobbyIds[0] });
      lobby.setMatch(withManual());
      await vi.advanceTimersByTimeAsync(50);
      lobby.setMatch(withManual(sid(200))); // added by hand meanwhile
      await vi.advanceTimersByTimeAsync(5000);
      expect(lookup).toHaveBeenCalledTimes(1); // one lookup at a time: the three aren't asked twice, the new player waits
      expect(lobby.rows()[MAX_LOOKUPS].status).toBe("loading");

      release();
      await vi.advanceTimersByTimeAsync(50);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(lookup.mock.calls[1][0]).toEqual([sid(200)]);
      expect(lobby.rows().every((r) => r.status === "ok")).toBe(true);
    });
  });

  describe("a disposed service", () => {
    it("does nothing more: no timers, no lookups, no changes, also for a lookup that was already out", async () => {
      type Answers = ReturnType<typeof limited>[];
      let release: (a: Answers) => void = () => {};
      let held = true;
      const lookup = vi.fn((ids: string[]) =>
        held ? new Promise<Answers>((resolve) => { release = resolve; }) : Promise.resolve(ids.map((id) => limited(id, 100))));
      const onChange = vi.fn();
      const lobby = new LobbyService(lookup, onChange, { debounceMs: 10, retryMs: 100, localSteamId: A });
      lobby.setMatch(matchOn("de_dust2", A, B));
      await vi.advanceTimersByTimeAsync(20);
      expect(lookup).toHaveBeenCalledTimes(1); // in flight

      lobby.dispose();
      held = false;
      const changes = onChange.mock.calls.length;
      release([A, B].map((id) => limited(id, 100))); // it answers "ask again in 100 ms" after the dispose
      await vi.advanceTimersByTimeAsync(10_000);
      lobby.setMatch(matchOn("de_dust2", A, B, C));
      lobby.clear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledTimes(changes);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("countries", () => {
    const lookup = async (ids: string[]) => ids.map(ok);
    const answer = async (ids: string[]) => new Map<string, string | null>(ids.map((id) => [id, id === A ? "SE" : null]));
    const opts = { debounceMs: 10, steamApiKey: "key", countryRetryMs: 1000 };

    it("asks once for each checked player, players added by hand included, and not for skipped ones", async () => {
      const countries = vi.fn(answer);
      const lobby = new LobbyService(lookup, () => {}, { ...opts, maxPlayers: 2, countries });
      const roster = [player(0, A), player(1, B), player(2, C)];
      lobby.setMatch({ ...match(), players: roster });
      await vi.advanceTimersByTimeAsync(50);
      lobby.setMatch({ ...match(), players: [...roster, { ...player(3, D), via: "manual" }] });
      await vi.advanceTimersByTimeAsync(50);
      expect(countries.mock.calls.map((c) => c[0])).toEqual([[A, B], [D]]);
      expect(lobby.rows().map((r) => r.country)).toEqual(["SE", null, null, null]);
      lobby.dispose();
    });

    it("has them while the check itself is still out", async () => {
      const lobby = new LobbyService(() => new Promise<LobbyAnswer[]>(() => {}), () => {}, { ...opts, countries: answer });
      lobby.setMatch(match(A));
      await vi.advanceTimersByTimeAsync(50);
      expect(lobby.rows()[0]).toMatchObject({ status: "loading", country: "SE" });
      lobby.dispose();
    });

    it("tries a failed request again a few times, then leaves it", async () => {
      const countries = vi.fn(async () => null);
      const lobby = new LobbyService(lookup, () => {}, { ...opts, countries });
      lobby.setMatch(match(A));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(countries).toHaveBeenCalledTimes(4); // once and three retries
      expect(lobby.rows()[0].country).toBeNull();
      lobby.dispose();
    });

    it("drops an answer that was asked for with a key that has since been removed", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const lobby = new LobbyService(lookup, () => {}, { ...opts, countries: async (ids) => { await gate; return answer(ids); } });
      lobby.setMatch(match(A));
      await vi.advanceTimersByTimeAsync(50);
      lobby.setSteamApiKey(null);
      release();
      await vi.advanceTimersByTimeAsync(50);
      expect(lobby.rows()[0].country).toBeNull();
      lobby.dispose();
    });
  });
});
