import { describe, expect, it, vi } from "vitest";
import { fetchCountries } from "../src/main/steam/countries";

const A = "76561198000000001", B = "76561198000000002", C = "76561198000000003";
const answer = (players: unknown[], status = 200) =>
  vi.fn(async (_url: string) => new Response(JSON.stringify({ response: { players } }), { status })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

describe("fetchCountries", () => {
  it("reads loccountrycode, upper case, with null for everyone who shows none", async () => {
    const f = answer([{ steamid: A, loccountrycode: "se" }, { steamid: B }]); // C: Steam has no such player
    expect(await fetchCountries([A, B, C], "k", f)).toEqual(new Map([[A, "SE"], [B, null], [C, null]]));
    const url = new URL(f.mock.calls[0][0]);
    expect(url.pathname).toBe("/ISteamUser/GetPlayerSummaries/v0002/");
    expect(url.searchParams.get("steamids")).toBe(`${A},${B},${C}`);
  });

  it("ignores what isn't a two-letter code, and players it didn't ask about", async () => {
    const f = answer([{ steamid: A, loccountrycode: "../x" }, { steamid: B, loccountrycode: 46 }, { steamid: C, loccountrycode: "SE" }]);
    expect(await fetchCountries([A, B], "k", f)).toEqual(new Map([[A, null], [B, null]]));
  });

  it("asks in calls of at most 100 IDs", async () => {
    const f = answer([]);
    await fetchCountries(Array.from({ length: 101 }, (_, i) => String(76561198000000000n + BigInt(i))), "k", f);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("is null when Steam couldn't be asked", async () => {
    expect(await fetchCountries([A], "bad", answer([], 403))).toBeNull();
    expect(await fetchCountries([A], "k", (async () => { throw new TypeError("fetch failed"); }) as typeof fetch)).toBeNull();
    expect(await fetchCountries([A], "k", (async () => new Response("<html>", { status: 200 })) as typeof fetch)).toBeNull();
  });
});
