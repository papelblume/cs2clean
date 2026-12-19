// Opens a player's csst.at profile page the way the app does and says what came back: for the day csst.at changes
// its site again and the fallback stops finding stats.
//
//   npm run probe:csst -- <steamid> [--save page.html]
//
// It prints the HTTP status, what the page holds (a Leetify section, the elements the parser reads, addresses the page
// loads things from), and what the app's own code (scrapeCsstAtProfiles) makes of it. --save writes the page to a
// file (never over an earlier one: page.html, then page.1.html), to look at or to attach to an issue (it has no cookies
// or personal data in it).
//
// CS2CLEAN_CSST_ORIGIN points it at another server.

import { existsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const save = args.includes("--save") ? args[args.indexOf("--save") + 1] : null;
const steamId = args.find((a, i) => /^\d{17}$/.test(a) && args[i - 1] !== "--save");
if (!steamId) {
  console.error("usage: npm run probe:csst -- <17-digit steam id> [--save page.html]");
  process.exit(2);
}

const { csstProfileUrl, loaderHint, pageHints, scrapeCsstAtProfiles } = require("../dist/main/csst-scrape.js");
const { csstLeetifyLoading, csstPageKind } = require("../dist/main/csst-parse.js");

/** A file name that doesn't exist yet (page.html, page.1.html, ...): a second run must not overwrite the first page. */
function freeName(name) {
  if (!existsSync(name)) return name;
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) if (!existsSync(`${base}.${n}${ext}`)) return `${base}.${n}${ext}`;
}
const wreq = require("wreq-js");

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
console.log(p ? `profile: ${JSON.stringify({ matches: p.total_matches, winrate: p.winrate, rating: p.rating, stats: p.stats })}` : "profile: none");
