// Opens a player's csst.at profile page the way the app does and says what came back: for the day csst.at changes
// its site again and the fallback stops finding stats.
//
//   npm run probe:csst -- <steamid> [--save page.html]
//   npm run probe:csst -- --loader <steamid> [<steamid> [<steamid>]] [--save loader.html]
//   npm run probe:csst -- --fragments <steamid> [<steamid> [<steamid>]] [--save fragment.html]
//
// The first form prints the HTTP status, what the page holds (a Leetify section, the elements the parser reads,
// addresses the page loads things from), and what the app's own code (scrapeCsstAtProfiles) makes of it. --save writes
// the page to a file (never over an earlier one: page.html, then page.1.html), to look at or to attach to an issue (it
// has no cookies or personal data in it).
//
// The second form asks csst.at for the Leetify section directly, GET /<steamid>/leetify, which is what a cold profile
// page's own script does after the page has loaded (see csstLeetifyLoading), in three ways: as a plain GET, with the
// HTMX headers, and with those plus an XHR's. It says which of them gets the stats, and how long csst.at took. Every
// request makes csst.at load the player it asks about, so each way needs its own player, one that csst.at hasn't loaded
// for a while (not in a lobby the app has just looked up, not opened in a browser recently). A fast answer for a player
// that was already loaded proves nothing: look at the time too (a cold player takes seconds).
//
// The third form goes on from there with what csst.at answered to the XHR-style request (the Leetify section's shell:
// its labels, and an element that loads the numbers with GET /<steamid>/leetify-extra): the first player's numbers are
// asked for directly (no shell first), the second's and third's after the shell, with the headers of an XHR throughout.
// It says whether the numbers come, and how long csst.at takes for a player it hadn't loaded.
//
// CS2CLEAN_CSST_ORIGIN points it at another server.

import { existsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const loaderMode = args.includes("--loader");
const fragmentsMode = args.includes("--fragments");
const save = args.includes("--save") ? args[args.indexOf("--save") + 1] : null;
const ids = args.filter((a, i) => /^\d{17}$/.test(a) && args[i - 1] !== "--save");
if (ids.length === 0) {
  console.error("usage: npm run probe:csst -- <17-digit steam id> [--save page.html]");
  console.error("       npm run probe:csst -- --loader <steam id> [<steam id> [<steam id>]] [--save loader.html]");
  console.error("       npm run probe:csst -- --fragments <steam id> [<steam id> [<steam id>]] [--save fragment.html]");
  process.exit(2);
}
const steamId = ids[0];

const { csstProfileUrl, loaderHint, pageHints, scrapeCsstAtProfiles } = require("../dist/main/csst-scrape.js");
const { csstLeetifyLoading, csstPageKind, parseCsstAtHtml } = require("../dist/main/csst-parse.js");
const wreq = require("wreq-js");

/** A file name that doesn't exist yet (page.html, page.1.html, ...): a second run must not overwrite the first page. */
function freeName(name) {
  if (!existsSync(name)) return name;
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) if (!existsSync(`${base}.${n}${ext}`)) return `${base}.${n}${ext}`;
}

const summary = (p) => JSON.stringify({ matches: p.total_matches, winrate: p.winrate, rating: p.rating, stats: p.stats });

// ------------------------------------------------------------------ --fragments

/** What a browser's script sends with an htmx call: the HTMX headers and an XHR's own. */
const xhrHeaders = (id, trigger, target) => ({
  "HX-Request": "true",
  ...(trigger ? { "HX-Trigger": trigger } : {}),
  ...(target ? { "HX-Target": target } : {}),
  "HX-Current-URL": csstProfileUrl(id),
  Referer: csstProfileUrl(id),
  Accept: "*/*",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Site": "same-origin",
});

/** The elements of a fragment that load something with htmx: their address, id, target and trigger. */
function findLoaders(html) {
  const loaders = [];
  for (const m of html.matchAll(/<[a-z][^>]*\bhx-get="([^"]+)"[^>]*>/gi)) {
    const attr = (n) => new RegExp(`\\b${n}="([^"]*)"`).exec(m[0])?.[1] ?? null;
    loaders.push({ url: m[1].replace(/&amp;/g, "&"), id: attr("id"), target: attr("hx-target"), trigger: attr("hx-trigger"), tag: m[0].replace(/\s+/g, " ").slice(0, 300) });
  }
  return loaders;
}

/** One request: prints what came back, returns { status, body, ms, profile }. */
async function ask(label, url, headers, id) {
  console.log(`  ${label}: GET ${url}`);
  const t0 = Date.now();
  try {
    const res = await wreq.fetch(url, { browser: "chrome_142", timeout: 60_000, headers });
    const body = await res.text();
    const ms = Date.now() - t0;
    const profile = parseCsstAtHtml(body, id);
    console.log(`    status ${res.status} in ${ms} ms; ${body.length} bytes; content-type ${res.headers.get("content-type") ?? "-"}`);
    console.log(profile ? `    parsed: ${summary(profile)}` : `    parsed: nothing. It starts: ${body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) || "(empty)"}`);
    return { status: res.status, body, ms, profile };
  } catch (e) {
    console.log(`    failed after ${Date.now() - t0} ms: ${e instanceof Error ? e.message : e}`);
    return { status: 0, body: "", ms: Date.now() - t0, profile: null };
  }
}

if (fragmentsMode) {
  const origin = new URL(csstProfileUrl(steamId)).origin;
  console.log("Each player is asked a different way, and every request makes csst.at load that player: use players it hasn't loaded lately.");
  const results = [];
  const saveBody = (name, body) => {
    if (!save) return;
    const dot = save.lastIndexOf(".");
    const file = freeName(dot > 0 ? `${save.slice(0, dot)}.${name}${save.slice(dot)}` : `${save}.${name}`);
    writeFileSync(file, body);
    console.log(`    saved to ${file}`);
  };
  for (let i = 0; i < Math.min(ids.length, 3); i++) {
    const id = ids[i];
    if (i === 0) {
      console.log(`\n[direct] ${id}: the numbers asked for without the shell first`);
      const extra = await ask("leetify-extra", `${origin}/${id}/leetify-extra`, xhrHeaders(id, `leetify-extra-meta-${id}`, `leetify-extra-meta-${id}`), id);
      saveBody("direct", extra.body);
      results.push(`  direct ${id}: ${extra.profile ? `numbers in ${extra.ms} ms` : `no numbers (HTTP ${extra.status})`}`);
      continue;
    }
    console.log(`\n[chain ${i}] ${id}: the shell first, then what it loads`);
    const shell = await ask("shell", `${origin}/${id}/leetify`, xhrHeaders(id, `section-leetify-${id}`, `section-leetify-${id}`), id);
    saveBody(`shell${i}`, shell.body);
    const loaders = findLoaders(shell.body);
    for (const l of loaders) console.log(`    loader: ${l.tag}`);
    const next = loaders.find((l) => /leetify-extra/.test(l.url));
    if (!next) {
      results.push(`  chain ${i} ${id}: the shell has no leetify-extra loader (HTTP ${shell.status}, ${shell.ms} ms)`);
      continue;
    }
    const targetId = next.target ? next.target.replace(/^#/, "") : next.id;
    const extra = await ask("leetify-extra", new URL(next.url, origin).toString(), xhrHeaders(id, next.id, targetId), id);
    saveBody(`extra${i}`, extra.body);
    results.push(`  chain ${i} ${id}: ${extra.profile ? `numbers after ${shell.ms} + ${extra.ms} ms` : `shell ok (${shell.ms} ms), no numbers (HTTP ${extra.status})`}`);
  }
  console.log(`\nsummary:\n${results.join("\n")}`);
  console.log("A request that took under about 1.5 s may have been for a player csst.at had already loaded.");
  process.exit(0);
}

// ------------------------------------------------------------------ --loader

if (loaderMode) {
  const origin = new URL(csstProfileUrl(steamId)).origin;
  const htmx = (id) => ({
    "HX-Request": "true",
    "HX-Trigger": `section-leetify-${id}`,
    "HX-Target": `section-leetify-${id}`,
    "HX-Current-URL": csstProfileUrl(id),
    Referer: csstProfileUrl(id),
  });
  const ways = [
    { name: "plain", what: "a plain GET, the way the app opens the page", headers: () => ({}) },
    { name: "htmx", what: "with the HTMX headers the page's script sends", headers: htmx },
    {
      name: "xhr",
      what: "with the HTMX headers and an XHR's own",
      headers: (id) => ({ ...htmx(id), Accept: "*/*", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Site": "same-origin" }),
    },
  ];
  console.log("Each way asks about its own player, and every request makes csst.at load that player: use players it hasn't loaded lately.");
  if (ids.length < ways.length) console.log(`(${ids.length} player${ids.length === 1 ? "" : "s"} given: only ${ids.length === 1 ? "the first way is" : `the first ${ids.length} ways are`} tried; run it again with other players for the rest)`);

  const results = [];
  for (let i = 0; i < Math.min(ids.length, ways.length); i++) {
    const id = ids[i];
    const way = ways[i];
    const url = `${origin}/${id}/leetify`;
    console.log(`\n[${way.name}] GET ${url}\n  ${way.what}`);
    const t0 = Date.now();
    let outcome = "no answer";
    try {
      const res = await wreq.fetch(url, { browser: "chrome_142", timeout: 40_000, headers: way.headers(id) });
      const body = await res.text();
      const ms = Date.now() - t0;
      const h = (n) => res.headers.get(n);
      const interesting = ["content-type", "cf-mitigated", "retry-after", "location", "hx-trigger", "hx-retarget", "hx-reswap", "hx-redirect", "hx-refresh"]
        .filter((n) => h(n)).map((n) => `${n}: ${h(n)}`);
      console.log(`  status ${res.status} in ${ms} ms; ${body.length} bytes; ${interesting.join("; ") || "no headers of note"}`);
      const profile = parseCsstAtHtml(body, id);
      console.log(`  page kind: ${csstPageKind(body, id)}; still a loader: ${csstLeetifyLoading(body, id) ? "YES" : "no"}`);
      if (profile) {
        console.log(`  parsed: ${summary(profile)}`);
        outcome = `WORKS (stats in ${ms} ms${ms < 1500 ? ", fast: the player may have been loaded already" : ""})`;
      } else {
        console.log(`  parsed: nothing. It starts: ${body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "(empty)"}`);
        console.log(`  page: ${pageHints(body)}`);
        outcome = res.status === 200 ? "answered, but without the stats" : `HTTP ${res.status}`;
      }
      if (save) {
        const dot = save.lastIndexOf(".");
        const file = freeName(dot > 0 ? `${save.slice(0, dot)}.${way.name}${save.slice(dot)}` : `${save}.${way.name}`);
        writeFileSync(file, body);
        console.log(`  saved to ${file}`);
      }
    } catch (e) {
      console.log(`  the request failed after ${Date.now() - t0} ms: ${e instanceof Error ? e.message : e}`);
      outcome = "request failed";
    }
    results.push(`  ${way.name.padEnd(6)} ${id}: ${outcome}`);
  }
  console.log(`\nsummary:\n${results.join("\n")}`);
  process.exit(0);
}

// ------------------------------------------------------------------ the profile page

const url = csstProfileUrl(steamId);
console.log(`GET ${url}`);
let html = "";
try {
  const res = await wreq.fetch(url, { browser: "chrome_142", timeout: 20_000 });
  html = await res.text();
  const h = (n) => res.headers.get(n) ?? "-";
  console.log(`status ${res.status}; content-type ${h("content-type")}; ${html.length} bytes; server ${h("server")}; cf-mitigated ${h("cf-mitigated")}`);
  if (res.url && res.url !== url) console.log(`ended up at ${res.url}`);
} catch (e) {
  console.log(`the request failed: ${e instanceof Error ? e.message : e}`);
}

if (html) {
  console.log(`page kind: ${csstPageKind(html, steamId)}  (leetify = has the section, profile = a profile page without it, other = not recognised)`);
  const keys = ["aim", "preaim", "reaction-time", "utility", "rating", "headshots", "accuracy", "counter-strafing", "winrate"];
  const found = keys.map((k) => `${k} ${html.includes(`id="leetify-${k}-${steamId}"`) ? "yes" : "NO"}`);
  found.push(`matches played ${/(?:&quot;|&#34;|")games(?:&quot;|&#34;|")\s*:\s*\d+/.test(html) ? "yes (in the pro data)" : html.includes(`id="leetify-games-${steamId}"`) ? "yes" : "NO"}`);
  console.log("what the parser reads: " + found.join(", "));
  const loading = csstLeetifyLoading(html, steamId);
  console.log(`csst.at hasn't loaded the Leetify stats yet (a skeleton page, ask again in a moment): ${loading ? "YES" : "no"}`);
  if (loading) console.log(`loader: ${loaderHint(html, steamId)}`);
  console.log(`page: ${pageHints(html)}`);
  if (save) {
    const file = freeName(save);
    writeFileSync(file, html);
    console.log(`saved to ${file}`);
  }
}

console.log("\nwhat the app makes of it (it asks again a few seconds later when the page is a skeleton):");
const r = await scrapeCsstAtProfiles([steamId], 0);
for (const [id, why] of r.failed ?? []) console.log(`no answer for ${id} yet: ${why}`);
console.log(`status: ${r.status.state}${r.status.problem ? ` (${r.status.problem}): ${r.status.reason}` : ""}`);
if (r.status.detail) console.log(`detail: ${r.status.detail}`);
const p = r.profiles.get(steamId);
console.log(p ? `profile: ${summary(p)}` : "profile: none");
