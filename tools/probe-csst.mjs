// Opens a player's csst.at profile page the way the app does and says what came back: for the day csst.at changes
// its site again and the fallback stops finding stats.
//
//   npm run probe:csst -- <steamid> [--save page.html]
//
// It prints the HTTP status, what the page holds (a Leetify section, the elements the parser reads, addresses the page
// loads things from), and what the app's own code (scrapeCsstAtProfiles) makes of it. --save writes the page to a
// file, to look at or to attach to an issue (it has no cookies or personal data in it).
//
// CS2CLEAN_CSST_ORIGIN points it at another server.

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const save = args.includes("--save") ? args[args.indexOf("--save") + 1] : null;
const steamId = args.find((a, i) => /^\d{17}$/.test(a) && args[i - 1] !== "--save");
if (!steamId) {
  console.error("usage: npm run probe:csst -- <17-digit steam id> [--save page.html]");
  process.exit(2);
}

const { csstProfileUrl, pageHints, scrapeCsstAtProfiles } = require("../dist/main/csst-scrape.js");
const { csstPageKind } = require("../dist/main/csst-parse.js");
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
  console.log(`page: ${pageHints(html)}`);
  if (save) {
    writeFileSync(save, html);
    console.log(`saved to ${save}`);
  }
}

console.log("\nwhat the app makes of it:");
const r = await scrapeCsstAtProfiles([steamId], 0);
console.log(`status: ${r.status.state}${r.status.problem ? ` (${r.status.problem}): ${r.status.reason}` : ""}`);
if (r.status.detail) console.log(`detail: ${r.status.detail}`);
const p = r.profiles.get(steamId);
console.log(p ? `profile: ${JSON.stringify({ matches: p.total_matches, winrate: p.winrate, rating: p.rating, stats: p.stats })}` : "profile: none");
