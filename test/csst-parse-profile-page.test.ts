import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { csstEmptyFragment, csstLeetifyLoading, csstPageKind, parseCsstAtHtml } from "../src/main/csst-parse";

const ID = "76561198000000001";

/**
 * The Leetify section of a csst.at profile page (2026-12-16), after csst.at stopped answering /<steamid>/leetify-extra
 * and put the stats in the page. Aim, preaim and time to damage now carry a "Beats N/33 pros" line and a gauge inside
 * their element, there is no element for the number of matches, and the pro lists in the attributes are cut short.
 */
const PAGE = readFileSync(join(__dirname, "..", "fixtures", "csst-profile-page.html"), "utf8");

describe("parseCsstAtHtml: the profile page csst.at has had since December 2026", () => {
  it("reads every stat", () => {
    expect(parseCsstAtHtml(PAGE, ID)).toMatchObject({
      steam64_id: ID,
      source: "csst.at",
      total_matches: 30,
      winrate: 0.7,
      ranks: { leetify: 9.2 },
      rating: { aim: 95.8, utility: 14.6 },
      stats: {
        preaim: 5.2,
        reaction_time_ms: 402,
        headshot_kill_percentage: 37.4,
        accuracy_head: 20.2,
        accuracy_enemy_spotted: 38,
        spray_accuracy: 28,
        counter_strafing_good_shots_ratio: 82,
      },
    });
  });

  it("doesn't read the pros' standing as a stat (\"Beats 33/33 pros\" made preaim and time to damage 33)", () => {
    const p = parseCsstAtHtml(PAGE, ID)!;
    expect(p.stats.preaim).not.toBe(33);
    expect(p.stats.reaction_time_ms).not.toBe(33);
    expect(p.stats.reaction_time_ms).not.toBe(29);
    expect(p.rating?.aim).not.toBe(15);
  });

  it("takes the number of matches from the pro data when there is no element for it", () => {
    expect(PAGE).not.toContain(`leetify-games-${ID}`);
    expect(parseCsstAtHtml(PAGE, ID)!.total_matches).toBe(30);
  });

  it("reads the page of another player as nothing (the ids carry the Steam ID)", () => {
    expect(parseCsstAtHtml(PAGE, "76561198000000002")).toBeNull();
  });

  it("reads a stat that has the pro button but no pro comparison line", () => {
    const html = `<div id="leetify-preaim-${ID}"><p class="text-xs">Preaim</p><p><button class="pro-metric"><span>6.10°</span></button></p></div>`;
    expect(parseCsstAtHtml(html, ID)!.stats.preaim).toBe(6.1);
  });
});

describe("csstPageKind", () => {
  it("knows a page with the Leetify section, the old fragment, a profile page without it, and anything else", () => {
    expect(csstPageKind(PAGE, ID)).toBe("leetify");
    expect(csstPageKind(`<span id="leetify-extra-meta-${ID}" hidden></span>`, ID)).toBe("leetify");
    expect(csstPageKind(`<div class="profile-slot" data-slot="faceit"></div>`, ID)).toBe("profile");
    expect(csstPageKind(`<html><title>Just a moment...</title></html>`, ID)).toBe("other");
    expect(csstPageKind("", ID)).toBe("other");
  });

  it("doesn't take another player's section for this player's", () => {
    expect(csstPageKind(`<div id="section-leetify-76561198000000002"></div>`, ID)).toBe("other");
  });
});

describe("csstLeetifyLoading (csst.at's page before it has Leetify's stats for the player)", () => {
  const skeleton = `<div class="profile-slot" data-slot="leetify"><div id="section-leetify-${ID}" hx-get="/${ID}/leetify" hx-trigger="load"></div></div>`;

  it("is true for the skeleton, whose section is filled in by GET /<steamid>/leetify", () => {
    expect(csstLeetifyLoading(skeleton, ID)).toBe(true);
    expect(csstLeetifyLoading(skeleton.replace(`/leetify"`, `/leetify?lang=en"`), ID)).toBe(true);
    expect(parseCsstAtHtml(skeleton, ID)).toBeNull();
    expect(csstPageKind(skeleton, ID)).toBe("leetify");
  });

  it("is false for the page with the stats, other loaders, and another player's loader", () => {
    expect(csstLeetifyLoading(PAGE, ID)).toBe(false);
    expect(csstLeetifyLoading(`<div hx-get="/${ID}/leetify-matches"></div><div hx-get="/${ID}/leetify-extra"></div>`, ID)).toBe(false);
    expect(csstLeetifyLoading(skeleton, "76561198000000002")).toBe(false);
  });
});

describe("csstEmptyFragment (csst.at's light answer for a player it has no Leetify data on)", () => {
  it("is true for nothing, and for an element with nothing in it", () => {
    expect(csstEmptyFragment("")).toBe(true);
    expect(csstEmptyFragment(" \n")).toBe(true);
    expect(csstEmptyFragment(`<span id="leetify-extra-meta-${ID}" hidden="" class="animate-in"></span>`)).toBe(true);
    expect(csstEmptyFragment(`<!-- none --><div id="x"> </div>`)).toBe(true);
  });

  it("is false for text, for a loader, for stats and for a page", () => {
    expect(csstEmptyFragment("<div>loading</div>")).toBe(false);
    expect(csstEmptyFragment(`<div id="section-leetify-${ID}" hx-get="/${ID}/leetify-extra" hx-trigger="load"></div>`)).toBe(false);
    expect(csstEmptyFragment(`<span hx-trigger="load delay:2s"></span>`)).toBe(false);
    expect(csstEmptyFragment(PAGE)).toBe(false);
    expect(csstEmptyFragment(`<div>${" ".repeat(2000)}</div>`)).toBe(false); // too big to be the empty element
  });
});
