import { describe, expect, it } from "vitest";
import { LeetifyClient, LeetifyError, lookupLobby, type LeetifyProfile } from "../src/main/leetify";
import type { LobbyAnswer } from "../src/main/lobby";
import { CSST_READY, type CsstProblem, type CsstScrape, type CsstStatus } from "../src/main/csst-scrape";
import { AVERAGE, HIGH } from "./profiles";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** A fake Leetify: `answers[steamId]` is a profile or a ready Response. */
function fake(answers: Record<string, unknown>, o: { key?: string; delayMs?: number } = {}) {
  const log = { urls: [] as string[], headers: [] as Headers[], inFlight: 0, maxInFlight: 0 };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    log.urls.push(url);
    const h = new Headers(init?.headers);
    log.headers.push(h);
    log.maxInFlight = Math.max(log.maxInFlight, ++log.inFlight);
    try {
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      const u = new URL(url);
      const sent = h.get("_leetify_key") ?? h.get("Authorization")?.replace("Bearer ", "");
      if (o.key && sent !== o.key) return json(401, { error: "unauthorized" });
      if (u.pathname === "/api-key/validate") return json(200, {});
      const a = answers[u.searchParams.get("steam64_id") ?? ""];
      if (a instanceof Response) return a.clone();
      return a ? json(200, a) : json(404, { error: "not found" });
    } finally {
      log.inFlight--;
    }
  }) as typeof fetch;
  return { fetchImpl, log };
}

const ID = (n: number) => String(76561198000000000n + BigInt(n));

/** A stand-in for the csst.at fallback: `found` are the profiles it returns, `status` how the fallback itself fared. */
function scraper(found: Record<string, LeetifyProfile>, status: CsstStatus = CSST_READY, failed: Record<string, string> = {}) {
  const calls: string[][] = [];
  const scrape = async (ids: string[]): Promise<CsstScrape> => {
    calls.push(ids);
    return {
      profiles: new Map(Object.entries(found).filter(([id]) => ids.includes(id))),
      status,
      failed: new Map(Object.entries(failed).filter(([id]) => ids.includes(id))),
    };
  };
  return { scrape, calls };
}

const broken = (problem: CsstProblem, reason: string): CsstStatus => ({ state: "unavailable", problem, reason, detail: null });

describe("LeetifyClient", () => {
  it("asks for /v3/profile with the SteamID64 and sends the key both ways", async () => {
    const f = fake({ [ID(1)]: AVERAGE() }, { key: "secret" });
    const p = await new LeetifyClient("secret", f.fetchImpl).profile(ID(1));
    expect(p.name).toBe("player");
    expect(f.log.urls[0]).toBe(`https://api-public.cs-prod.leetify.com/v3/profile?steam64_id=${ID(1)}`);
    expect(f.log.headers[0].get("Authorization")).toBe("Bearer secret");
    expect(f.log.headers[0].get("_leetify_key")).toBe("secret");
  });

  it("sends no key header without a key", async () => {
    const f = fake({ [ID(1)]: AVERAGE() });
    await new LeetifyClient(null, f.fetchImpl).profile(ID(1));
    expect(f.log.headers[0].has("Authorization")).toBe(false);
    expect(f.log.headers[0].has("_leetify_key")).toBe(false);
  });

  it("names the kind of failure", async () => {
    const kind = async (res: Response | Error) => {
      const fetchImpl = (async () => { if (res instanceof Error) throw res; return res; }) as typeof fetch;
      return new LeetifyClient("k", fetchImpl).profile(ID(1)).then(() => "ok", (e: LeetifyError) => `${e.kind}:${e.retryAfterMs}`);
    };
    expect(await kind(json(401, {}))).toBe("invalid-key:null");
    expect(await kind(json(404, {}))).toBe("not-found:null");
    expect(await kind(json(403, {}))).toBe("not-found:null");
    expect(await kind(json(429, {}, { "Retry-After": "7" }))).toBe("rate-limited:7000");
    expect(await kind(json(429, {}))).toBe("rate-limited:null");
    expect(await kind(json(500, {}))).toBe("server:null");
    expect(await kind(new Response("<html>", { status: 200 }))).toBe("bad-response:null");
    expect(await kind(new TypeError("fetch failed"))).toBe("network:null");
    expect(await kind(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe("timeout:null");
  });

  it("validates a key", async () => {
    const f = fake({}, { key: "good" });
    expect(await new LeetifyClient("good", f.fetchImpl).validateKey()).toBe(true);
    expect(await new LeetifyClient("bad", f.fetchImpl).validateKey()).toBe(false);
  });
});

describe("lookupLobby", () => {
  it("classifies every player and keeps their order", async () => {
    const f = fake({ [ID(1)]: HIGH(), [ID(2)]: AVERAGE() });
    const out = await lookupLobby(new LeetifyClient("k", f.fetchImpl), [ID(2), ID(1)]);
    expect(out.map((a) => [a.steamId, a.classification])).toEqual([[ID(2), "NORMAL"], [ID(1), "HIGH"]]);
    expect(out[1].detail?.outlier).toBeGreaterThan(60);
    expect(out[1].totalMatches).toBe(30);
  });

  it("treats a player without a public profile as an answer, not a failure", async () => {
    const out = await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1)], { scrape: scraper({}).scrape });
    expect(out[0]).toMatchObject({ classification: "INSUFFICIENT_DATA", note: "Not on Leetify, or the profile isn't public" });
    expect(out[0].transient).toBeUndefined();
  });

  it("marks rate limits and network problems as temporary, with Retry-After", async () => {
    const f = fake({ [ID(1)]: json(429, {}, { "Retry-After": "12" }), [ID(2)]: HIGH() });
    const out = await lookupLobby(new LeetifyClient("k", f.fetchImpl), [ID(1), ID(2)]);
    expect(out[0]).toMatchObject({ classification: null, transient: true, retryAfterMs: 12_000 });
    expect(out[1].classification).toBe("HIGH");
  });

  it("stops and throws when the key is rejected", async () => {
    const f = fake({ [ID(1)]: HIGH() }, { key: "good" });
    const ids = [1, 2, 3, 4, 5, 6].map(ID);
    await expect(lookupLobby(new LeetifyClient("bad", f.fetchImpl), ids, { concurrency: 1 })).rejects.toThrow(/rejected the API key/);
    expect(f.log.urls).toHaveLength(1); // no point asking the other five
  });

  describe("a 403", () => {
    const forbid = (...ns: number[]) => Object.fromEntries(ns.map((n) => [ID(n), json(403, { error: "forbidden" })]));

    it("is a missing profile for one player among others that Leetify answers", async () => {
      const sc = scraper({});
      const out = await lookupLobby(new LeetifyClient("k", fake({ ...forbid(2), [ID(1)]: HIGH(), [ID(3)]: AVERAGE() }).fetchImpl), [ID(1), ID(2), ID(3)], { scrape: sc.scrape });
      expect(out.map((a) => a.classification)).toEqual(["HIGH", "INSUFFICIENT_DATA", "NORMAL"]);
      expect(sc.calls).toEqual([[ID(2)]]); // and csst.at is asked about that one
    });

    it("is a refused key when it is the answer for every player of a lobby, and the fallback is left out of it", async () => {
      const sc = scraper({});
      const ids = [1, 2, 3, 4, 5].map(ID);
      const f = fake(forbid(1, 2, 3, 4, 5));
      await expect(lookupLobby(new LeetifyClient("k", f.fetchImpl), ids, { scrape: sc.scrape })).rejects.toMatchObject({
        kind: "invalid-key",
        message: expect.stringMatching(/refused every request \(HTTP 403\)/),
      });
      expect(sc.calls).toEqual([]);
    });

    it("is still a missing profile when the lobby is too small to say (one or two players)", async () => {
      const out = await lookupLobby(new LeetifyClient("k", fake(forbid(1, 2)).fetchImpl), [ID(1), ID(2)], { scrape: scraper({}).scrape });
      expect(out.map((a) => a.classification)).toEqual(["INSUFFICIENT_DATA", "INSUFFICIENT_DATA"]);
    });

    it("is still a missing profile when some of the others are plain 404s", async () => {
      const out = await lookupLobby(new LeetifyClient("k", fake(forbid(1, 2)).fetchImpl), [ID(1), ID(2), ID(3)], { scrape: scraper({}).scrape });
      expect(out.map((a) => a.classification)).toEqual(["INSUFFICIENT_DATA", "INSUFFICIENT_DATA", "INSUFFICIENT_DATA"]);
    });
  });

  it("limits the requests in flight", async () => {
    const answers = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [ID(n), AVERAGE()]));
    const f = fake(answers, { delayMs: 5 });
    const out = await lookupLobby(new LeetifyClient("k", f.fetchImpl), Object.keys(answers), { concurrency: 3 });
    expect(out).toHaveLength(8);
    expect(f.log.maxInFlight).toBe(3);
  });

  describe("the csst.at fallback", () => {
    it("is asked only about players Leetify doesn't know, and its profile becomes the answer", async () => {
      const sc = scraper({ [ID(2)]: AVERAGE() });
      const sources: [string, string | null][] = [];
      const out = await lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: HIGH() }).fetchImpl), [ID(1), ID(2)], {
        scrape: sc.scrape,
        onSource: (id, s) => sources.push([id, s]),
      });
      expect(sc.calls).toEqual([[ID(2)]]);
      expect(out[0].classification).toBe("HIGH");
      expect(out[1]).toMatchObject({ classification: "NORMAL", note: expect.stringMatching(/csst\.at/) });
      expect(sources).toContainEqual([ID(2), "scrape"]);
    });

    it("is not asked at all when Leetify knows everybody", async () => {
      const sc = scraper({});
      await lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: HIGH() }).fetchImpl), [ID(1)], { scrape: sc.scrape });
      expect(sc.calls).toEqual([]);
    });

    describe("while it is still running", () => {
      /** A fallback that answers only when the test lets it. */
      function slowScraper(found: Record<string, LeetifyProfile>) {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const calls: [string[], number | undefined][] = [];
        const scrape = async (ids: string[], delayMs?: number): Promise<CsstScrape> => {
          calls.push([ids, delayMs]);
          await gate;
          return { profiles: new Map(Object.entries(found).filter(([id]) => ids.includes(id))), status: CSST_READY };
        };
        return { scrape, release, calls };
      }
      const tick = () => new Promise((r) => setTimeout(r, 20));

      it("hands over the players Leetify answered for, without waiting for it", async () => {
        const sc = slowScraper({ [ID(2)]: AVERAGE() });
        const early: LobbyAnswer[][] = [];
        let finished = false;
        const done = lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: HIGH() }).fetchImpl), [ID(1), ID(2)], {
          scrape: sc.scrape,
          onEarly: (a) => early.push(a),
        }).then((out) => ((finished = true), out));
        await tick();
        expect(sc.calls).toHaveLength(1); // the fallback is out...
        expect(finished).toBe(false);
        expect(early).toHaveLength(1); // ...and Leetify's answer is already out too
        expect(early[0].map((a) => [a.steamId, a.classification])).toEqual([[ID(1), "HIGH"]]);

        sc.release();
        const out = await done;
        expect(out.map((a) => [a.steamId, a.classification])).toEqual([[ID(1), "HIGH"], [ID(2), "NORMAL"]]); // the final list has everybody
        expect(early).toHaveLength(1);
      });

      it("hands over each csst.at player as the fallback settles it, and doesn't answer them again at the end", async () => {
        let settle!: (id: string, p: LeetifyProfile | null) => void;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const scrape = async (_ids: string[], _d?: number, _w?: number, onSettled?: (id: string, p: LeetifyProfile | null) => void): Promise<CsstScrape> => {
          settle = onSettled!;
          await gate;
          // ID(3) is only in the returned list: a fallback that doesn't report one by one still works.
          return { profiles: new Map([[ID(2), AVERAGE()], [ID(3), HIGH()]]), status: CSST_READY };
        };
        const early: LobbyAnswer[][] = [];
        const sources: [string, string | null][] = [];
        const done = lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: HIGH() }).fetchImpl), [ID(1), ID(2), ID(3), ID(4)], {
          scrape,
          onEarly: (a) => early.push(a),
          onSource: (id, s) => sources.push([id, s]),
        });
        await tick();
        expect(early.map((a) => a.map((x) => x.steamId))).toEqual([[ID(1)]]); // Leetify's

        settle(ID(2), AVERAGE());
        expect(early[1].map((a) => [a.steamId, a.classification])).toEqual([[ID(2), "NORMAL"]]);
        expect(early[1][0].note).toMatch(/csst\.at/);
        settle(ID(4), null);
        expect(early[2][0]).toMatchObject({ steamId: ID(4), classification: "INSUFFICIENT_DATA", note: "Not on Leetify, or the profile isn't public" });
        expect(early[2][0].recheckAfterMs).toBeUndefined(); // csst.at really has nothing: settled for good
        settle(ID(2), null); // a second report for the same player changes nothing
        expect(early).toHaveLength(3);

        release();
        const out = await done;
        expect(out.map((a) => [a.steamId, a.classification])).toEqual([[ID(1), "HIGH"], [ID(2), "NORMAL"], [ID(3), "HIGH"], [ID(4), "INSUFFICIENT_DATA"]]);
        expect(early).toHaveLength(3); // ID(3) wasn't reported early, and isn't now
        expect(sources.filter(([id]) => id === ID(2))).toEqual([[ID(2), "scrape"]]); // once, not again at the end
        expect(sources.filter(([id]) => id === ID(3))).toEqual([[ID(3), "scrape"]]);
        expect(sources.filter(([id]) => id === ID(4))).toEqual([[ID(4), null]]);
      });

      it("keeps the answer of a player csst.at settled even if the fallback fails for the rest", async () => {
        let settle!: (id: string, p: LeetifyProfile | null) => void;
        const scrape = async (_ids: string[], _d?: number, _w?: number, onSettled?: (id: string, p: LeetifyProfile | null) => void): Promise<CsstScrape> => {
          settle = onSettled!;
          settle(ID(2), null);
          return { profiles: new Map(), status: { state: "unavailable", problem: "blocked", reason: "csst.at turned the request away", detail: null } };
        };
        const out = await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(2), ID(3)], { scrape });
        // csst.at answered "nothing" for ID(2) before it turned away: that stays a plain answer, not "couldn't check"
        expect(out[0]).toMatchObject({ classification: "INSUFFICIENT_DATA", note: "Not on Leetify, or the profile isn't public" });
        expect(out[0].transient).toBeUndefined();
        expect(out[0].recheckAfterMs).toBeUndefined();
        expect(out[1]).toMatchObject({ transient: true }); // the one it never answered for is asked again
      });

      it("includes a temporary failure among the early answers, so the caller can tell it from 'still out'", async () => {
        const sc = slowScraper({});
        const early: LobbyAnswer[][] = [];
        const f = fake({ [ID(1)]: json(429, {}, { "Retry-After": "12" }) });
        const done = lookupLobby(new LeetifyClient("k", f.fetchImpl), [ID(1), ID(2)], { scrape: sc.scrape, onEarly: (a) => early.push(a) });
        await tick();
        expect(early[0]).toHaveLength(1);
        expect(early[0][0]).toMatchObject({ steamId: ID(1), transient: true, retryAfterMs: 12_000 });
        sc.release();
        await done;
      });

      it("says nothing early when Leetify knows everybody, or when nobody was settled", async () => {
        const early: LobbyAnswer[][] = [];
        await lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: HIGH() }).fetchImpl), [ID(1)], { scrape: scraper({}).scrape, onEarly: (a) => early.push(a) });
        await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1), ID(2)], { scrape: scraper({}).scrape, onEarly: (a) => early.push(a) });
        expect(early).toEqual([]);
      });

      it("is not failed by a listener that throws", async () => {
        const out = await lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: HIGH() }).fetchImpl), [ID(1), ID(2)], {
          scrape: scraper({ [ID(2)]: AVERAGE() }).scrape,
          onEarly: () => { throw new Error("listener bug"); },
        });
        expect(out.map((a) => a.classification)).toEqual(["HIGH", "NORMAL"]);
      });

      it("leaves the pause between players to the fallback", async () => {
        const sc = slowScraper({});
        sc.release();
        await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1)], { scrape: sc.scrape });
        expect(sc.calls).toEqual([[[ID(1)], undefined]]);
      });
    });

    it("says why when it is broken for good, instead of guessing the profile is private", async () => {
      const reason = "The csst.at fallback's network library (wreq-js) couldn't be loaded on this system: invalid ELF header.";
      const sc = scraper({}, broken("native-load", reason));
      const out = await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1)], { scrape: sc.scrape });
      expect(out[0]).toMatchObject({ classification: "INSUFFICIENT_DATA" });
      expect(out[0].note).toContain("The csst.at fallback couldn't check");
      expect(out[0].note).toContain(reason);
      expect(out[0].transient).toBeUndefined(); // settled: asking again in a minute wouldn't change a build problem
      expect(out[0].recheckAfterMs).toBe(5 * 60_000); // but not for the cache's six hours either: a fix made meanwhile is noticed
    });

    it.each<CsstProblem>(["crashed", "native-load", "layout"])(
      "settles the answer but looks again in five minutes when the fallback broke without saying why (%s)", async (problem) => {
        const sc = scraper({}, broken(problem, "stopped unexpectedly"));
        const out = await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1)], { scrape: sc.scrape });
        expect(out[0]).toMatchObject({ classification: "INSUFFICIENT_DATA", recheckAfterMs: 5 * 60_000 });
        expect(out[0].transient).toBeUndefined(); // a transient answer would hold the rest of the lobby back
        expect(out[0].note).toContain("stopped unexpectedly");
      });

    it.each<CsstProblem>(["site-unreachable", "blocked", "timeout"])(
      "asks again later when the problem can clear up by itself (%s)", async (problem) => {
        const sc = scraper({}, broken(problem, "try later"));
        const out = await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1)], { scrape: sc.scrape });
        expect(out[0]).toMatchObject({ classification: null, transient: true, retryAfterMs: 60_000 });
        expect(out[0].note).toContain("try later");
      });

    it("keeps the plain answer when the fallback works and csst.at has nothing on the player", async () => {
      const out = await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1)], { scrape: scraper({}).scrape });
      expect(out[0].note).toBe("Not on Leetify, or the profile isn't public");
      expect(out[0].recheckAfterMs).toBeUndefined(); // a real "nothing there" keeps the usual cache time
    });

    it("asks again soon about a player csst.at failed for, not about the ones it has nothing on", async () => {
      const sc = scraper({ [ID(2)]: AVERAGE() }, CSST_READY, { [ID(3)]: "HTTP 503\n    at somewhere" });
      const out = await lookupLobby(new LeetifyClient("k", fake({}).fetchImpl), [ID(1), ID(2), ID(3)], { scrape: sc.scrape });
      expect(out[0]).toMatchObject({ classification: "INSUFFICIENT_DATA", note: "Not on Leetify, or the profile isn't public" });
      expect(out[1].classification).toBe("NORMAL");
      expect(out[2]).toMatchObject({ classification: null, transient: true, retryAfterMs: 60_000 });
      expect(out[2].note).toBe("Not on Leetify, and csst.at couldn't answer for this player: HTTP 503");
    });
  });

  describe("one player's data can't break the others", () => {
    const unreadable = { ...AVERAGE(), bans: "none" } as unknown as LeetifyProfile; // bans has to be a list

    it("gives a profile the analysis can't read its own answer, and the others keep theirs", async () => {
      const seen: [string, string | null][] = [];
      const f = fake({ [ID(1)]: HIGH(), [ID(2)]: unreadable, [ID(3)]: AVERAGE() });
      const out = await lookupLobby(new LeetifyClient("k", f.fetchImpl), [ID(1), ID(2), ID(3)], { onSource: (id, source) => seen.push([id, source]) });
      expect(out.map((a) => [a.steamId, a.classification])).toEqual([[ID(1), "HIGH"], [ID(2), "INSUFFICIENT_DATA"], [ID(3), "NORMAL"]]);
      expect(out[1].note).toBe("Leetify sent a profile the app couldn't read");
      expect(out[1].transient).toBeUndefined(); // settled: the same data would fail the same way in 15 s
      expect(seen).toContainEqual([ID(2), null]);
      expect(seen).not.toContainEqual([ID(2), "api"]);
    });

    it("does the same for a scraped profile", async () => {
      const sc = scraper({ [ID(2)]: unreadable, [ID(3)]: HIGH() });
      const out = await lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: AVERAGE() }).fetchImpl), [ID(1), ID(2), ID(3)], { scrape: sc.scrape });
      expect(out.map((a) => a.classification)).toEqual(["NORMAL", "INSUFFICIENT_DATA", "HIGH"]);
      expect(out[1].note).toBe("csst.at sent a profile the app couldn't read");
      expect(out[1].transient).toBeUndefined();
    });

    it("keeps the others' answers when the fallback itself throws", async () => {
      const scrape = async (): Promise<CsstScrape> => { throw new Error("boom"); };
      const out = await lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: HIGH() }).fetchImpl), [ID(1), ID(2)], { scrape });
      expect(out[0].classification).toBe("HIGH");
      expect(out[1]).toMatchObject({ classification: "INSUFFICIENT_DATA" });
      expect(out[1].note).toContain("The csst.at fallback couldn't check");
      expect(out[1].note).toContain("boom");
      expect(out[1].transient).toBeUndefined();
    });

    it("makes an unexpected error while fetching one profile that player's temporary failure", async () => {
      const client = new LeetifyClient("k", fake({ [ID(1)]: HIGH(), [ID(2)]: AVERAGE() }).fetchImpl);
      const real = client.profile.bind(client);
      client.profile = async (id: string) => { if (id === ID(2)) throw new TypeError("boom"); return real(id); };
      const out = await lookupLobby(client, [ID(1), ID(2)]);
      expect(out[0].classification).toBe("HIGH");
      expect(out[1]).toMatchObject({ classification: null, transient: true });
      expect(out[1].note).toContain("boom");
    });
  });

  it("reports whether Leetify could be reached", async () => {
    const seen: boolean[] = [];
    const down = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    await lookupLobby(new LeetifyClient("k", down), [ID(1)], { onReach: (ok) => seen.push(ok) });
    await lookupLobby(new LeetifyClient("k", fake({ [ID(1)]: AVERAGE() }).fetchImpl), [ID(1)], { onReach: (ok) => seen.push(ok) });
    expect(seen).toEqual([false, true]);
  });
});
