import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CSST_READY,
  checkCsst,
  classifyHttp,
  classifyRequestError,
  configureCsst,
  onCsstStatus,
  resetCsstState,
  scrapeCsstAtProfiles,
  unexpectedCsstFailure,
  type CsstStatus,
} from "../src/main/csst-scrape";

const ID = (n: number) => String(76561198000000000n + BigInt(n));

/** The part of csst.at's profile page the parser needs: a couple of stats for this player. */
const page = (id: string) =>
  `<span id="leetify-extra-meta-${id}" hidden></span>\n` +
  `<p id="leetify-aim-${id}" hx-swap-oob="true" class="text-white">41.3</p>\n` +
  `<span id="leetify-games-${id}" hx-swap-oob="outerHTML">30</span>\n`;

// A local server that stands in for csst.at. `handler` decides each answer; every request is recorded.
let server: Server;
let origin: string;
let requests: IncomingMessage[] = []; // GET /profile/<id>: the page
let fragmentRequests: IncomingMessage[] = []; // GET /<id>/leetify-extra: the light request
let handler: (req: IncomingMessage, res: ServerResponse, id: string) => void = () => {};
let fragmentHandler: (req: IncomingMessage, res: ServerResponse, id: string) => void = () => {};

beforeAll(async () => {
  server = createServer((req, res) => {
    const fragment = /^\/(\d{17})\/leetify-extra$/.exec(req.url ?? "")?.[1];
    if (fragment) {
      fragmentRequests.push(req);
      return fragmentHandler(req, res, fragment);
    }
    requests.push(req);
    const id = /^\/profile\/(\d{17})$/.exec(req.url ?? "")?.[1] ?? "";
    handler(req, res, id);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let dataDir: string;
const savedOrigin = process.env.CS2CLEAN_CSST_ORIGIN;

beforeEach(() => {
  requests = [];
  fragmentRequests = [];
  // csst.at has no light answer unless a test gives one: the page is asked, as before.
  fragmentHandler = (_req, res) => void res.writeHead(404).end("not found");
  handler = (_req, res, id) => void res.writeHead(200, { "content-type": "text/html" }).end(page(id));
  dataDir = mkdtempSync(join(tmpdir(), "cs2c-csst-"));
  configureCsst({ dataDir });
  resetCsstState();
  process.env.CS2CLEAN_CSST_ORIGIN = origin;
});
afterEach(() => {
  process.env.CS2CLEAN_CSST_ORIGIN = savedOrigin;
  rmSync(dataDir, { recursive: true, force: true });
});

const headers = { get: (_: string): string | null => null };
const withHeader = (name: string, value: string) => ({ get: (n: string) => (n.toLowerCase() === name ? value : null) });

describe("classifyRequestError", () => {
  it("calls a timeout a timeout, whatever the library's wording", () => {
    for (const text of ["request timed out", "operation timeout", "deadline has elapsed", "Timed-out"])
      expect(classifyRequestError(new Error(text), true)).toMatchObject({ problem: "timeout", siteWide: true });
  });

  it.each([
    ["error sending request for uri (https://csst.at/x): dns error: no such host", "DNS lookup failed"],
    ["client error (Connect): tcp connect error: Connection refused (os error 111)", "connection refused"],
    ["connection reset by peer", "connection reset"],
    ["invalid peer certificate: UnknownIssuer", "TLS handshake failed"],
    ["something else entirely", "connection failed"],
  ])("calls any other failure of the request the site being unreachable, naming the cause in few words (%s)", (text, cause) => {
    const f = classifyRequestError(new Error(text), true);
    expect(f).toMatchObject({ problem: "site-unreachable", siteWide: true, message: `csst.at couldn't be reached (${cause}).` });
    expect(f.detail).toBe(text); // the library's own words go to the log
  });

  it("blames the app, not the site, for an error the library doesn't own", () => {
    const f = classifyRequestError(new TypeError("x is not a function"), false);
    expect(f).toMatchObject({ problem: "crashed", siteWide: false });
    expect(f.detail).toContain("x is not a function");
  });
});

describe("classifyHttp", () => {
  it.each([403, 503])("takes %i to be the site turning the request away", (status) => {
    expect(classifyHttp(status, headers)).toMatchObject({ problem: "blocked", siteWide: true });
  });

  it("recognises a rate limit", () => {
    const f = classifyHttp(429, headers);
    expect(f).toMatchObject({ problem: "blocked", siteWide: true });
    expect(f.message).toContain("rate-limiting");
  });

  it("recognises a Cloudflare check by its header, and by its page", () => {
    const byHeader = classifyHttp(403, withHeader("cf-mitigated", "challenge"));
    expect(byHeader.message).toContain("browser check");
    const byPage = classifyHttp(200, headers, "<title>Just a moment...</title>");
    expect(byPage).toMatchObject({ problem: "blocked", siteWide: true });
    expect(byPage.detail).toContain("Just a moment");
  });

  it("treats any other status as that one player's request failing, not the site's", () => {
    expect(classifyHttp(500, headers)).toMatchObject({ problem: "site-unreachable", message: "HTTP 500", siteWide: false });
  });
});

describe("unexpectedCsstFailure", () => {
  it("turns a bug into a status instead of an exception", () => {
    const s = unexpectedCsstFailure(new Error("kaboom"));
    expect(s).toMatchObject({ state: "unavailable", problem: "crashed" });
    expect(s.reason).toContain("kaboom");
  });
});

describe("checkCsst", () => {
  it("loads wreq-js and says the fallback is ready, to whoever is listening", () => {
    const seen: CsstStatus[] = [];
    const stop = onCsstStatus((s) => seen.push(s));
    expect(checkCsst()).toEqual(CSST_READY);
    stop();
    expect(seen).toEqual([CSST_READY]);
  });
});

describe("scrapeCsstAtProfiles", () => {
  it("does nothing, and says the fallback is fine, when there is nobody to look up", async () => {
    expect(await scrapeCsstAtProfiles([], 0)).toEqual({ profiles: new Map(), status: CSST_READY });
    expect(requests).toHaveLength(0);
  });

  it("opens the player's profile page the way a browser does, and parses it", async () => {
    const r = await scrapeCsstAtProfiles([ID(1)], 0);
    expect(r.status).toEqual(CSST_READY);
    expect(r.profiles.get(ID(1))).toMatchObject({ steam64_id: ID(1), source: "csst.at", total_matches: 30, rating: { aim: 41.3 } });

    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req.method).toBe("GET");
    expect(req.url).toBe(`/profile/${ID(1)}`);
    // A page navigation, not an htmx call: csst.at stopped answering those (HTTP 403) in December 2026.
    expect(req.headers["hx-request"]).toBeUndefined();
    expect(req.headers["sec-fetch-mode"]).toBe("navigate");
    expect(req.headers.accept).toMatch(/^text\/html/);
    // No cookie is needed: csst.at only checks the connection looks like Chrome's.
    expect(req.headers.cookie).toBeUndefined();
    // The impersonated browser's own headers come with it.
    expect(req.headers["user-agent"]).toMatch(/Chrome\/\d+/);
  });

  it("looks players up one after the other, in order", async () => {
    const r = await scrapeCsstAtProfiles([ID(1), ID(2), ID(3)], 0);
    expect([...r.profiles.keys()]).toEqual([ID(1), ID(2), ID(3)]);
    expect(requests.map((q) => q.url)).toEqual([ID(1), ID(2), ID(3)].map((id) => `/profile/${id}`));
  });

  it("pauses between players, not after the last one", async () => {
    const t0 = Date.now();
    await scrapeCsstAtProfiles([ID(1), ID(2)], 300);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    const t1 = Date.now();
    await scrapeCsstAtProfiles([ID(3)], 5000);
    expect(Date.now() - t1).toBeLessThan(2000);
  });

  it("treats a 404, a Leetify section with no stats and a profile page without one as csst.at having no data: no profile, no failure", async () => {
    handler = (_req, res, id) => {
      if (id === ID(1)) return void res.writeHead(404).end("not found");
      if (id === ID(2)) return void res.writeHead(200).end(`<div class="profile-slot" data-slot="leetify"><p id="leetify-name-${id}">${id}</p></div>`);
      res.writeHead(200).end(`<main><div class="profile-slot" data-slot="faceit"></div></main>`);
    };
    const r = await scrapeCsstAtProfiles([ID(1), ID(2), ID(3)], 0);
    expect(r.profiles.size).toBe(0);
    expect(r.status).toEqual(CSST_READY);
    expect(r.failed?.size ?? 0).toBe(0);
  });

  it("says csst.at changed when every answer is a page it can't find a profile in, instead of \"no data\"", async () => {
    handler = (_req, res) => void res.writeHead(200).end(`<html><title>csst.at</title><body><div id="app" hx-get="/ui/profile-data"></div></body></html>`);
    const r = await scrapeCsstAtProfiles([ID(1), ID(2)], 0);
    expect(r.profiles.size).toBe(0);
    expect(r.status).toMatchObject({ state: "unavailable", problem: "layout" });
    expect(r.status.reason).toContain("Leetify section");
    // The log says what the page looks like, which is where to look for the new way to ask.
    expect(r.status.detail).toContain('title "csst.at"');
    expect(r.status.detail).toContain("loads: /ui/profile-data");
    expect(requests).toHaveLength(2); // one player's page is no proof about the next one's: both were asked
  });

  it("keeps asking after a page it can't read, and marks that player to be asked again", async () => {
    handler = (_req, res, id) => {
      if (id === ID(1)) return void res.writeHead(200).end("<html><title>oops</title></html>");
      res.writeHead(200).end(page(id));
    };
    const r = await scrapeCsstAtProfiles([ID(1), ID(2)], 0);
    expect([...r.profiles.keys()]).toEqual([ID(2)]);
    expect(r.status).toEqual(CSST_READY);
    expect(r.failed!.get(ID(1))).toContain("Leetify section");
  });

  /** What csst.at sent while it hadn't fetched the player's Leetify stats yet (probe: 322 KB, then 643 KB with them). */
  const skeleton = (id: string) =>
    `<html><title>${id} — CS2 Stats | csst.at</title><div class="profile-slot" data-slot="leetify"><div id="section-leetify-${id}" hx-get="/${id}/leetify" hx-trigger="load"></div></div></html>`;

  it("asks again when csst.at's first answer is the page without Leetify's stats yet, and gets them", async () => {
    let asked = 0;
    handler = (_req, res, id) => void res.writeHead(200).end(++asked === 1 ? skeleton(id) : page(id));
    const r = await scrapeCsstAtProfiles([ID(21)], 0, 0);
    expect([...r.profiles.keys()]).toEqual([ID(21)]);
    expect(r.status).toEqual(CSST_READY);
    expect(r.failed?.size ?? 0).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it("asks only the players csst.at hadn't loaded again, and keeps the ones it had", async () => {
    handler = (_req, res, id) => void res.writeHead(200).end(id === ID(22) ? skeleton(id) : page(id));
    const r = await scrapeCsstAtProfiles([ID(22), ID(23)], 0, 0);
    expect([...r.profiles.keys()]).toEqual([ID(23)]);
    expect(requests.filter((q) => q.url?.endsWith(ID(22)))).toHaveLength(3); // once, and twice again
    expect(requests.filter((q) => q.url?.endsWith(ID(23)))).toHaveLength(1);
    expect(r.failed!.get(ID(22))).toContain("hasn't loaded");
  });

  it("leaves a player csst.at never fills in as 'to ask again' once, then settles it as no data", async () => {
    handler = (_req, res, id) => void res.writeHead(200).end(skeleton(id));
    const first = await scrapeCsstAtProfiles([ID(24)], 0, 0);
    expect(first.profiles.size).toBe(0);
    expect(first.status).toEqual(CSST_READY);
    expect(first.failed!.get(ID(24))).toContain("hasn't loaded"); // not an answer: the lobby asks again in a minute
    const second = await scrapeCsstAtProfiles([ID(24)], 0, 0);
    expect(second.status).toEqual(CSST_READY);
    expect(second.failed?.size ?? 0).toBe(0); // no data, for good
    expect(requests).toHaveLength(6);
  });

  describe("reporting each player as soon as csst.at has settled it", () => {
    it("calls back for a player before the next one is even asked", async () => {
      const events: string[] = [];
      handler = (_req, res, id) => {
        events.push(`asked ${id.slice(-2)}`);
        res.writeHead(200).end(page(id));
      };
      await scrapeCsstAtProfiles([ID(51), ID(52), ID(53)], 0, 0, (id, profile) => events.push(`settled ${id.slice(-2)} ${profile ? "profile" : "none"}`));
      expect(events).toEqual(["asked 51", "settled 51 profile", "asked 52", "settled 52 profile", "asked 53", "settled 53 profile"]);
    });

    it("calls back with null for a player csst.at has nothing on, and not at all for one it couldn't answer for or hasn't loaded", async () => {
      const settled: [string, string][] = [];
      handler = (_req, res, id) => {
        if (id === ID(54)) return void res.writeHead(404).end("not found");
        if (id === ID(55)) return void res.writeHead(200).end("<html><title>oops</title></html>"); // a page it can't read: a failure
        if (id === ID(56)) return void res.writeHead(200).end(skeleton(id)); // not loaded yet, and not by the third ask
        res.writeHead(200).end(page(id));
      };
      const r = await scrapeCsstAtProfiles([ID(54), ID(55), ID(56), ID(57)], 0, 0, (id, profile) => settled.push([id, profile ? "profile" : "none"]));
      expect(settled).toEqual([[ID(54), "none"], [ID(57), "profile"]]);
      expect([...r.failed!.keys()].sort()).toEqual([ID(55), ID(56)]);
    });

    it("calls back for a player that was a skeleton at first once the stats are there, after the players that were ready", async () => {
      const order: string[] = [];
      let asked = 0;
      handler = (_req, res, id) => void res.writeHead(200).end(id === ID(58) && ++asked === 1 ? skeleton(id) : page(id));
      await scrapeCsstAtProfiles([ID(58), ID(59)], 0, 0, (id) => order.push(id));
      expect(order).toEqual([ID(59), ID(58)]);
    });

    it("calls back with null when it settles a player csst.at never loaded as one with no data", async () => {
      handler = (_req, res, id) => void res.writeHead(200).end(skeleton(id));
      const settled: string[] = [];
      await scrapeCsstAtProfiles([ID(61)], 0, 0, (id, profile) => settled.push(`${id} ${profile}`));
      expect(settled).toEqual([]); // asked again later
      await scrapeCsstAtProfiles([ID(61)], 0, 0, (id, profile) => settled.push(`${id} ${profile}`));
      expect(settled).toEqual([`${ID(61)} null`]);
    });

    it("is not stopped by a callback that throws", async () => {
      handler = (_req, res, id) => void res.writeHead(200).end(page(id));
      const r = await scrapeCsstAtProfiles([ID(62), ID(63)], 0, 0, () => {
        throw new Error("listener bug");
      });
      expect([...r.profiles.keys()]).toEqual([ID(62), ID(63)]);
      expect(r.status).toEqual(CSST_READY);
    });
  });

  it("reads the real profile page layout end to end", async () => {
    const fixture = readFileSync(join(__dirname, "..", "fixtures", "csst-profile-page.html"), "utf8");
    handler = (_req, res, id) => void res.writeHead(200).end(fixture.replaceAll("76561198000000001", id));
    const r = await scrapeCsstAtProfiles([ID(7)], 0);
    expect(r.status).toEqual(CSST_READY);
    expect(r.profiles.get(ID(7))).toMatchObject({ total_matches: 30, rating: { aim: 95.8 }, stats: { preaim: 5.2, reaction_time_ms: 402 } });
  });

  it("reports the players csst.at failed for while it answered for others, and the fallback stays ready", async () => {
    handler = (_req, res, id) => {
      if (id === ID(2)) return void res.writeHead(500).end("boom");
      res.writeHead(200).end(page(id));
    };
    const r = await scrapeCsstAtProfiles([ID(1), ID(2), ID(3)], 0);
    expect([...r.profiles.keys()]).toEqual([ID(1), ID(3)]);
    expect(r.status).toEqual(CSST_READY);
    expect(r.failed).toEqual(new Map([[ID(2), "HTTP 500"]]));
  });

  it("says the site turned the request away when it does so for everybody, and stops knocking after the first", async () => {
    handler = (_req, res) => void res.writeHead(403, { "cf-mitigated": "challenge" }).end("<title>Just a moment...</title>");
    const r = await scrapeCsstAtProfiles([ID(1), ID(2), ID(3)], 0);
    expect(r.profiles.size).toBe(0);
    expect(r.status).toMatchObject({ state: "unavailable", problem: "blocked" });
    expect(r.status.reason).toContain("browser check");
    expect(requests).toHaveLength(1);
  });

  it("keeps what it found before the site turned it away, and marks the rest to be asked again", async () => {
    handler = (_req, res, id) => {
      if (id === ID(1)) return void res.writeHead(200).end(page(id));
      res.writeHead(429).end("slow down");
    };
    const r = await scrapeCsstAtProfiles([ID(1), ID(2), ID(3)], 0);
    expect([...r.profiles.keys()]).toEqual([ID(1)]);
    expect(r.status).toEqual(CSST_READY);
    expect([...(r.failed ?? new Map()).keys()]).toEqual([ID(2), ID(3)]);
    expect(r.failed!.get(ID(3))).toContain("rate-limiting");
    expect(requests).toHaveLength(2);
  });

  it("calls an unreachable csst.at unreachable, and doesn't try every player", async () => {
    process.env.CS2CLEAN_CSST_ORIGIN = "http://127.0.0.1:1"; // nothing listens there
    const r = await scrapeCsstAtProfiles([ID(1), ID(2)], 0);
    expect(r.status).toMatchObject({ state: "unavailable", problem: "site-unreachable" });
    expect(r.status.reason).toContain("couldn't be reached");
    expect(r.profiles.size).toBe(0);
  });

  it("logs a problem in the data folder once, and says when it is over", async () => {
    handler = (_req, res) => void res.writeHead(503).end("down");
    await scrapeCsstAtProfiles([ID(1)], 0);
    await scrapeCsstAtProfiles([ID(1)], 0); // the same problem again: not logged twice
    handler = (_req, res, id) => void res.writeHead(200).end(page(id));
    await scrapeCsstAtProfiles([ID(1)], 0);

    const log = readFileSync(join(dataDir, "csst.log"), "utf8");
    expect(log.match(/\[blocked\]/g)).toHaveLength(1);
    expect(log).toContain("HTTP 503");
    expect(log).toContain("the csst.at fallback is working");
  });

  it("tells every listener when the status changes", async () => {
    const seen: CsstStatus[] = [];
    const stop = onCsstStatus((s) => seen.push(s));
    handler = (_req, res) => void res.writeHead(503).end("down");
    await scrapeCsstAtProfiles([ID(1)], 0);
    handler = (_req, res, id) => void res.writeHead(200).end(page(id));
    await scrapeCsstAtProfiles([ID(1)], 0);
    stop();
    expect(seen.map((s) => s.problem)).toEqual(["blocked", null]);
  });
});

describe("scrapeCsstAtProfiles: the light request (GET /<steamid>/leetify-extra)", () => {
  /** csst.at since December 2026: only a script's request (XHR headers) gets the fragment; page-navigation headers get 403. */
  const scriptsOnly = (req: IncomingMessage, res: ServerResponse, id: string) => {
    if (req.headers["sec-fetch-mode"] !== "cors" || req.headers["hx-request"] !== "true") return void res.writeHead(403).end();
    res.writeHead(200, { "content-type": "text/html" }).end(page(id));
  };

  it("asks the way the page's own script does, parses the numbers and never opens the page", async () => {
    fragmentHandler = scriptsOnly;
    const r = await scrapeCsstAtProfiles([ID(31)], 0);
    expect(r.status).toEqual(CSST_READY);
    expect(r.profiles.get(ID(31))).toMatchObject({ total_matches: 30, rating: { aim: 41.3 } });
    expect(requests).toHaveLength(0);
    const req = fragmentRequests[0];
    expect(req.url).toBe(`/${ID(31)}/leetify-extra`);
    expect(req.headers["hx-request"]).toBe("true");
    expect(req.headers["hx-trigger"]).toBe(`leetify-extra-meta-${ID(31)}`);
    expect(req.headers["hx-target"]).toBe(`leetify-extra-meta-${ID(31)}`);
    expect(req.headers["hx-current-url"]).toBe(`${origin}/profile/${ID(31)}`);
    expect(req.headers.referer).toBe(`${origin}/profile/${ID(31)}`);
    expect(req.headers.accept).toBe("*/*");
    expect(req.headers["sec-fetch-mode"]).toBe("cors");
    expect(req.headers["sec-fetch-dest"]).toBe("empty");
    expect(req.headers["sec-fetch-site"]).toBe("same-origin");
    expect(req.headers["user-agent"]).toMatch(/Chrome\/\d+/);
  });

  it("asks for the page when the light answer has no stats (a player csst.at hasn't loaded)", async () => {
    fragmentHandler = (_req, res) => void res.writeHead(200, { "content-type": "text/html" }).end("<div>loading</div>");
    const r = await scrapeCsstAtProfiles([ID(32)], 0);
    expect([...r.profiles.keys()]).toEqual([ID(32)]);
    expect(fragmentRequests).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it("takes an empty light answer as no data, without opening the page or asking again", async () => {
    fragmentHandler = (_req, res, id) => void res.writeHead(200, { "content-type": "text/html" }).end(`<span id="leetify-extra-meta-${id}" hidden="" class="animate-in"></span>`);
    const r = await scrapeCsstAtProfiles([ID(41), ID(42)], 0, 0);
    expect(r.profiles.size).toBe(0);
    expect(r.status).toEqual(CSST_READY);
    expect(r.failed?.size ?? 0).toBe(0);
    expect(fragmentRequests).toHaveLength(2); // one each, no second round
    expect(requests).toHaveLength(0);
  });

  it("doesn't take a light answer that loads something for an empty one: that is csst.at not being done", async () => {
    fragmentHandler = (_req, res, id) => void res.writeHead(200, { "content-type": "text/html" }).end(`<div id="x" hx-get="/${id}/leetify-extra" hx-trigger="load"></div>`);
    const r = await scrapeCsstAtProfiles([ID(43)], 0);
    expect([...r.profiles.keys()]).toEqual([ID(43)]); // the page had them
    expect(requests).toHaveLength(1);
  });

  it("asks for the page when the light request is turned down with 403, and doesn't try it again for a while", async () => {
    fragmentHandler = (_req, res) => void res.writeHead(403).end();
    const r = await scrapeCsstAtProfiles([ID(33), ID(34)], 0);
    expect([...r.profiles.keys()].sort()).toEqual([ID(33), ID(34)]);
    expect(r.status).toEqual(CSST_READY);
    expect(fragmentRequests).toHaveLength(1); // only for the first player
    expect(requests).toHaveLength(2);
  });

  it("asks for the page when the light request fails, and reports what the page says", async () => {
    fragmentHandler = (_req, res) => void res.writeHead(500).end("oops");
    handler = (_req, res) => void res.writeHead(403).end("no");
    const r = await scrapeCsstAtProfiles([ID(35)], 0);
    expect(r.status).toMatchObject({ state: "unavailable", problem: "blocked" });
    expect(requests).toHaveLength(1);
  });

  it("stops when the light request meets a rate limit: the page would too", async () => {
    fragmentHandler = (_req, res) => void res.writeHead(429).end("slow down");
    const r = await scrapeCsstAtProfiles([ID(36), ID(37)], 0);
    expect(r.status).toMatchObject({ state: "unavailable", problem: "blocked" });
    expect(fragmentRequests).toHaveLength(1);
    expect(requests).toHaveLength(0);
  });

  it("takes a light answer of no data from the page, which says whether csst.at really has none", async () => {
    fragmentHandler = (_req, res) => void res.writeHead(404).end("not found");
    handler = (_req, res) => void res.writeHead(404).end("not found");
    const r = await scrapeCsstAtProfiles([ID(38)], 0);
    expect(r.profiles.size).toBe(0);
    expect(r.status).toEqual(CSST_READY);
    expect(requests).toHaveLength(1);
  });

  it("asks only for pages with CS2CLEAN_CSST_FRAGMENTS=0", async () => {
    fragmentHandler = scriptsOnly;
    process.env.CS2CLEAN_CSST_FRAGMENTS = "0";
    try {
      const r = await scrapeCsstAtProfiles([ID(39)], 0);
      expect([...r.profiles.keys()]).toEqual([ID(39)]);
    } finally {
      delete process.env.CS2CLEAN_CSST_FRAGMENTS;
    }
    expect(fragmentRequests).toHaveLength(0);
    expect(requests).toHaveLength(1);
  });
});
