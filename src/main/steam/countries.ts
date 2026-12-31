// The country on a player's Steam profile (loccountrycode), for the flag next to their name. It comes from the Steam
// Web API's GetPlayerSummaries, so it needs a Steam Web API key. It is what the player picked for their own profile,
// not where they connect from, and Steam leaves it out for private profiles and for players who picked none.

import { debug } from "../logger";

const SUMMARIES = "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/";

/** Steam's limit of IDs in one GetPlayerSummaries call. */
const PER_CALL = 100;

/** Country code (ISO 3166-1 alpha-2, upper case) by Steam ID; null for a player with none to show. */
export type Countries = Map<string, string | null>;

/** The countries of the given players: every ID gets an entry. Null when Steam couldn't be asked. Never throws. */
export async function fetchCountries(steamIds: string[], key: string, fetchImpl: typeof fetch = fetch): Promise<Countries | null> {
  const out: Countries = new Map(steamIds.map((id) => [id, null]));
  try {
    for (let i = 0; i < steamIds.length; i += PER_CALL) {
      const query = new URLSearchParams({ key, steamids: steamIds.slice(i, i + PER_CALL).join(",") });
      const res = await fetchImpl(`${SUMMARIES}?${query}`, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) {
        debug("steam", "Countries: GetPlayerSummaries answered HTTP", res.status);
        return null;
      }
      const body = (await res.json()) as { response?: { players?: { steamid?: unknown; loccountrycode?: unknown }[] } };
      const players = body.response?.players;
      if (!Array.isArray(players)) return null;
      for (const p of players) {
        const code = p.loccountrycode;
        if (typeof p.steamid === "string" && out.has(p.steamid) && typeof code === "string" && /^[A-Za-z]{2}$/.test(code))
          out.set(p.steamid, code.toUpperCase());
      }
    }
  } catch (e) {
    debug("steam", "Countries: GetPlayerSummaries failed:", e instanceof Error ? e.name : typeof e); // no message: it could quote the URL, key and all
    return null;
  }
  return out;
}
