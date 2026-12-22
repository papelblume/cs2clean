import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readStatusFiles } from "../src/main/steam/status-files";

const ME = "76561198000000001"; // account 39734273
const OTHER = "76561198000000099";
let root: string;

const loginusers = (offline: string) => `"users"
{
\t"${OTHER}"
\t{
\t\t"AccountName"\t\t"someone"
\t\t"PersonaName"\t\t"Someone"
\t\t"MostRecent"\t\t"0"
\t\t"WantsOfflineMode"\t\t"1"
\t}
\t"${ME}"
\t{
\t\t"AccountName"\t\t"secretaccountname"
\t\t"PersonaName"\t\t"Secret Persona"
\t\t"MostRecent"\t\t"1"
\t\t"WantsOfflineMode"\t\t"${offline}"
\t}
}
`;

/** The key Steam of December 2026 has: JSON in a string, its quotes escaped. */
const localconfigPrefs = (state: string) => `"UserLocalConfigStore"
{
	"friends"
	{
		"FriendStoreLocalPrefs_39734273"		"{\\"ePersonaState\\":${state},\\"strNonFriendsAllowedToMsg\\":\\"\\"}"
	}
}
`;

const localconfig = (state: string | null) => `"UserLocalConfigStore"
{
\t"friends"
\t{
${state === null ? "" : `\t\t"PersonaStateDesired"\t\t"${state}"\n`}\t\t"ChatFlags"\t\t"0"
\t}
}
`;

function account(accountId: string, config: string, savedMsAgo: number) {
  const dir = join(root, "userdata", accountId, "config");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "localconfig.vdf");
  writeFileSync(file, config);
  const t = new Date(Date.now() - savedMsAgo);
  utimesSync(file, t, t);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cs2clean-steam-"));
  mkdirSync(join(root, "config"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("readStatusFiles (what Steam's own files say about your status)", () => {
  it("reads the status you chose and the offline mode of your account, and how stale the file is", () => {
    writeFileSync(join(root, "config", "loginusers.vdf"), loginusers("0"));
    account("39734273", localconfig("7"), 3 * 60_000);
    const lines = readStatusFiles(root, ME);
    expect(lines).toEqual([
      "loginusers.vdf: WantsOfflineMode = 0",
      "localconfig.vdf: PersonaStateDesired = 7 (Invisible), file last saved 3 min ago",
    ]);
  });

  it("reads ePersonaState from the FriendStoreLocalPrefs entry Steam has now", () => {
    writeFileSync(join(root, "config", "loginusers.vdf"), loginusers("0"));
    account("39734273", localconfigPrefs("7"), 5_000);
    expect(readStatusFiles(root, ME)[1]).toBe("localconfig.vdf: ePersonaState = 7 (Invisible), file last saved 5 s ago");
    account("39734273", localconfigPrefs("1"), 5_000);
    expect(readStatusFiles(root, ME)[1]).toBe("localconfig.vdf: ePersonaState = 1 (Online), file last saved 5 s ago");
  });

  it("takes the account Steam signed in last when it doesn't know whose it is, and says when the key is missing", () => {
    writeFileSync(join(root, "config", "loginusers.vdf"), loginusers("1"));
    account("39734273", localconfig(null), 10_000);
    const lines = readStatusFiles(root, null);
    expect(lines[0]).toBe("loginusers.vdf: WantsOfflineMode = 1");
    expect(lines[1]).toBe("localconfig.vdf: no ePersonaState or PersonaStateDesired found, file last saved 10 s ago");
  });

  it("lists every account folder when the account isn't known, without saying whose", () => {
    writeFileSync(join(root, "config", "loginusers.vdf"), loginusers("0"));
    account("39734273", localconfig("1"), 60_000);
    account("12345", localconfig("3"), 7_200_000);
    const text = readStatusFiles(root, null).join("\n");
    expect(text).toContain("localconfig.vdf (account 1 of 2): PersonaStateDesired = 3 (Away)");
    expect(text).toContain("localconfig.vdf (account 2 of 2): PersonaStateDesired = 1 (Online)");
    expect(text).toContain("2 h ago");
  });

  it("never prints a name, an account name or an ID", () => {
    writeFileSync(join(root, "config", "loginusers.vdf"), loginusers("0"));
    account("39734273", localconfig("7"), 60_000);
    const text = readStatusFiles(root, ME).join("\n");
    for (const secret of ["secretaccountname", "Secret Persona", "Someone", ME, OTHER, "39734273"]) expect(text).not.toContain(secret);
  });

  it("says so when the files are missing, instead of failing", () => {
    expect(readStatusFiles(root, ME)).toEqual(["loginusers.vdf: can't be read", "localconfig.vdf: not found"]);
    expect(readStatusFiles(join(root, "nowhere"), null)).toEqual(["loginusers.vdf: can't be read", "localconfig.vdf: no account folder found"]);
  });
});
