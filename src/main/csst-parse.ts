// Parses csst.at's Leetify stats for one player into a LeetifyProfile. The input is HTML with elements whose ids are
// `leetify-<stat>-<steamid>`: the Leetify section of the profile page (csst.at's layout since December 2026), or the
// HTMX fragment `GET /<steamid>/leetify-extra` used to answer with (the same elements).
//
// Pure JS with no native or Electron dependencies, so it is easy to test on its own: keep it free of imports other
// than types.

import type { LeetifyProfile } from "./leetify";

/** The inside of a tag, up to its closing ">" (a ">" inside a quoted attribute value doesn't end it). */
const TAG_BODY = `(?:[^>"']|"[^"]*"|'[^']*')*`;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Everything between the opening and closing tag of the element with this id, markup included. Elements of the same
 * name inside it are skipped when looking for where it ends. null when there is no such element.
 */
function innerHtmlOf(html: string, id: string): string | null {
  const open = new RegExp(`<([A-Za-z][\\w-]*)\\b${TAG_BODY}\\bid="${escapeRegExp(id)}"${TAG_BODY}>`).exec(html);
  if (!open) return null;
  const tag = open[1];
  const start = open.index + open[0].length;
  const sameTag = new RegExp(`<(/?)${tag}\\b${TAG_BODY}>`, "gi");
  sameTag.lastIndex = start;
  let depth = 1;
  for (let m = sameTag.exec(html); m; m = sameTag.exec(html)) {
    if (m[1]) depth--;
    else if (!m[0].endsWith("/>")) depth++;
    if (depth === 0) return html.slice(start, m.index);
  }
  return null;
}

/**
 * Where csst.at's pro comparison starts inside the element of a stat that has one (aim, preaim, time to damage): a
 * "Beats 33/33 pros" line and a gauge of ticks, which follow the value and are numbers too.
 */
const PRO_COMPARISON = new RegExp(`<span${TAG_BODY}\\bclass="[^"]*\\b(?:leetify-pro__standing|pro-gauge)\\b`);

/**
 * The visible text of the element with this id: its tags and their attributes are dropped, so a number that is markup
 * rather than a stat is never read as one (csst.at wraps some stats in a "compare with pros" button that holds an icon
 * with `stroke-width="1.75"` and a data-pro-distribution attribute full of numbers), and so is everything from the pro
 * comparison on ("Beats 33/33 pros" made preaim and time to damage read as 33).
 */
function textOf(html: string, id: string): string | null {
  let inner = innerHtmlOf(html, id);
  if (inner === null) return null;
  const comparison = inner.search(PRO_COMPARISON);
  if (comparison !== -1) inner = inner.slice(0, comparison);
  return inner.replace(new RegExp(`<${TAG_BODY}>`, "g"), " ").replace(/\s+/g, " ").trim();
}

export type CsstPageKind =
  /** Has csst.at's Leetify section (or the old fragment's elements) for this player: stats, or a note that there are none. */
  | "leetify"
  /** A csst.at profile page that has no Leetify section. */
  | "profile"
  /** Neither: an error page, a Cloudflare page, or a layout this parser has never seen. */
  | "other";

/**
 * csst.at answered before it had Leetify's stats for this player (it fetches them when a profile is first asked for): the
 * page is a skeleton whose Leetify section its own script fills in with GET /<steamid>/leetify. Asked again a moment later,
 * the same page has the stats in it. Not the same as a player csst.at has no Leetify data on.
 */
export function csstLeetifyLoading(html: string, steamId: string): boolean {
  return new RegExp(`\\bhx-get="/${escapeRegExp(steamId)}/leetify(?:\\?[^"]*)?"`).test(html);
}

/**
 * csst.at's answer to the light request (GET /<steamid>/leetify-extra) for a player it has no Leetify data on: an element
 * with nothing in it (86 bytes, the empty `leetify-extra-meta` span), or nothing at all. Not text such as "loading", and not
 * an element that loads something (hx-get, hx-trigger, ...): those mean csst.at isn't done. Treated as final.
 */
export function csstEmptyFragment(html: string): boolean {
  if (html.length > 1000) return false;
  if (/\bhx-(?:get|post|trigger)=|\b(?:sse|ws)-connect=/i.test(html)) return false;
  return html.replace(/<[^>]*>/g, "").trim() === "";
}

/** What kind of page this is, to tell "csst.at has no Leetify data on this player" from "csst.at changed its layout". */
export function csstPageKind(html: string, steamId: string): CsstPageKind {
  if (new RegExp(`\\bid="(?:section-leetify|leetify-[a-z-]+)-${escapeRegExp(steamId)}"|\\bdata-slot="leetify"`).test(html)) return "leetify";
  if (/\bdata-slot="|\bclass="[^"]*\bprofile-slot\b/.test(html)) return "profile";
  return "other";
}

/**
 * Parse csst.at's Leetify HTML (profile page, or HTMX fragment) into a LeetifyProfile.
 * Pure JS function — no native dependencies, works in any Node version.
 */
export function parseCsstAtHtml(html: string, steamId: string): LeetifyProfile | null {
  if (!html || !steamId) return null;

  const textFor = (key: string) => textOf(html, `leetify-${key}-${steamId}`);

  /** The last number of the element's text ("585ms" is 585, "8.58°" is 8.58). */
  const getValue = (key: string): number | null => {
    const numbers = textFor(key)?.match(/[-+]?\d*\.?\d+/g);
    return numbers?.length ? parseFloat(numbers[numbers.length - 1]) : null;
  };

  /** The last percentage of the element's text ("HS kills 41.4%" is 41.4). */
  const getPercent = (key: string): number | null => {
    const pcts = textFor(key)?.match(/[\d.]+%/g);
    return pcts?.length ? parseFloat(pcts[pcts.length - 1]) : null;
  };

  /**
   * A percentage from the tooltip inside the element, found by its label so the order doesn't matter:
   * `data-tip="Spotted enemy: 29.9% / Head: 15.6%"`. null when the label isn't there.
   */
  const getLabelled = (key: string, label: string): number | null => {
    const inner = innerHtmlOf(html, `leetify-${key}-${steamId}`);
    const m = inner && new RegExp(`(?:^|[^\\w])${escapeRegExp(label)}:\\s*([\\d.]+)\\s*%`, "i").exec(inner);
    return m ? parseFloat(m[1]) : null;
  };

  const getGames = (): number | null => {
    const n = parseInt(textFor("games") ?? "", 10);
    if (Number.isFinite(n)) return n;
    // The page has no element for it since December 2026; the pro comparison's data says how many matches the stats are
    // from (`"games":30`, quotes escaped as &quot; in the attribute).
    for (const key of ["aim", "preaim", "reaction-time"]) {
      const inner = innerHtmlOf(html, `leetify-${key}-${steamId}`);
      const m = inner && /(?:&quot;|&#34;|")games(?:&quot;|&#34;|")\s*:\s*(\d+)/.exec(inner);
      if (m) return parseInt(m[1], 10);
    }
    return null;
  };

  const aim = getValue("aim");
  const utility = getValue("utility");
  const rating = getValue("rating");
  const preaim = getValue("preaim");
  const reactionTime = getValue("reaction-time");
  const headshots = getPercent("headshots");
  const accuracy = getPercent("accuracy");
  // The accuracy element's tooltip carries the other two accuracy stats under Leetify's own names.
  const spottedAccuracy = getLabelled("accuracy", "Spotted enemy");
  const headAccuracy = getLabelled("accuracy", "Head");
  const counterStrafing = getPercent("counter-strafing");
  const games = getGames();
  // csst.at shows a percentage; the API's win rate (and PlayerMetrics.winrate) is a 0-1 fraction.
  const winPercent = getPercent("winrate");
  const winrate = winPercent === null ? null : Number((winPercent / 100).toFixed(4));

  const anyValue = [aim, utility, rating, preaim, reactionTime, headshots, accuracy, spottedAccuracy, headAccuracy, counterStrafing, games, winrate]
    .some((v) => v !== null);
  if (!anyValue) return null;

  // ranks.leetify is in website units (assess.ts: ~6.55 is a very strong player), the same units csst.at shows,
  // so it is passed through unchanged. Only ct_leetify / t_leetify and per-match ratings are fractions.
  const ranksLeetify = rating;

  return {
    steam64_id: steamId,
    name: null,
    privacy_mode: "private",
    source: "csst.at",
    total_matches: games,
    winrate,
    ranks: { leetify: ranksLeetify },
    rating: { aim, utility },
    stats: {
      preaim,
      reaction_time_ms: reactionTime,
      // csst.at's "HS kills" is the share of kills that were headshots, not Leetify's accuracy_head (the share of
      // shots that hit the head, which is the tooltip's "Head"). Stored apart, so HS kills is never shown or scored
      // as headshot accuracy.
      headshot_kill_percentage: headshots,
      accuracy_head: headAccuracy,
      accuracy_enemy_spotted: spottedAccuracy,
      spray_accuracy: accuracy,
      counter_strafing_good_shots_ratio: counterStrafing,
    },
  };
}
