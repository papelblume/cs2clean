// What Steam's own files say about the status you set (Online, Away, Invisible ...), for diagnostics, to cross-check
// GetFriendPersonaState(you). Steam keeps it in userdata/<account>/config/localconfig.vdf: a "FriendStoreLocalPrefs_<account>"
// entry holding JSON with "ePersonaState" (seen in December 2026), or an older "PersonaStateDesired" key; and whether it
// is in Offline mode in config/loginusers.vdf ("WantsOfflineMode"). Steam writes those files now and then, not when you
// change the status, so a value can lag: the lines say how long ago the file was saved. No names, no account numbers, no
// Steam IDs.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { personaStateName } from "./coplay";
import { steamPath } from "./gsi";

const ID64_BASE = 76561197960265728n;

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129_600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86_400)} days ago`;
}

/** The lines for one Steam folder: `localSteamId` picks the account (otherwise every account folder, up to five). */
export function readStatusFiles(root: string, localSteamId?: string | null, now = Date.now()): string[] {
  const lines: string[] = [];

  try {
    const vdf = readFileSync(join(root, "config", "loginusers.vdf"), "utf8");
    const blocks = [...vdf.matchAll(/"(7656\d{13})"\s*\{([^}]*)\}/g)];
    const mine = blocks.find((m) => m[1] === localSteamId) ?? blocks.find((m) => /"MostRecent"\s+"1"/i.test(m[2]));
    const offline = mine && /"WantsOfflineMode"\s+"(\d)"/i.exec(mine[2])?.[1];
    lines.push(`loginusers.vdf: WantsOfflineMode = ${offline ?? "not found"}`);
  } catch {
    lines.push("loginusers.vdf: can't be read");
  }

  let dirs: string[] = [];
  try {
    if (localSteamId && /^\d{17}$/.test(localSteamId)) dirs = [String(BigInt(localSteamId) - ID64_BASE)];
    else dirs = readdirSync(join(root, "userdata")).filter((d) => /^\d+$/.test(d) && d !== "0").slice(0, 5);
  } catch {
    /* no userdata folder */
  }
  dirs.forEach((dir, i) => {
    const label = `localconfig.vdf${dirs.length > 1 ? ` (account ${i + 1} of ${dirs.length})` : ""}`;
    const file = join(root, "userdata", dir, "config", "localconfig.vdf");
    if (!existsSync(file)) return void lines.push(`${label}: not found`);
    try {
      const text = readFileSync(file, "utf8");
      const saved = `file last saved ${ago(now - statSync(file).mtimeMs)}`;
      // In the vdf the JSON's quotes are escaped: "{\"ePersonaState\":1,...}".
      const key = /\\"ePersonaState\\"\s*:\s*(-?\d+)/.exec(text) ? "ePersonaState" : "PersonaStateDesired";
      const value = (key === "ePersonaState" ? /\\"ePersonaState\\"\s*:\s*(-?\d+)/ : /"PersonaStateDesired"\s+"(-?\d+)"/i).exec(text)?.[1];
      lines.push(value === undefined ? `${label}: no ePersonaState or PersonaStateDesired found, ${saved}` : `${label}: ${key} = ${value} (${personaStateName(Number(value))}), ${saved}`);
    } catch {
      lines.push(`${label}: can't be read`);
    }
  });
  if (dirs.length === 0) lines.push("localconfig.vdf: no account folder found");
  return lines;
}

/** The same for this machine's Steam (null when its folder isn't found). */
export function steamStatusFiles(localSteamId?: string | null): string[] | null {
  const root = steamPath();
  return root ? readStatusFiles(root, localSteamId) : null;
}
