import { describe, expect, it } from "vitest";
import { PERSONA_INVISIBLE, newestFirst, personaStateName } from "../src/main/steam/coplay";

describe("newestFirst (which of Steam's players list entries are kept)", () => {
  it("keeps the newest rows, newest first, whatever order Steam lists them in", () => {
    const rows = [{ id: "a", time: 10 }, { id: "d", time: 40 }, { id: "b", time: 20 }, { id: "c", time: 30 }];
    expect(newestFirst(rows, 2).map((r) => r.id)).toEqual(["d", "c"]);
  });

  it("finds this match's players at the end of a list longer than the old 500-entry cap", () => {
    const old = Array.from({ length: 1200 }, (_, i) => ({ id: `old${i}`, time: 1_000 + i }));
    const mine = Array.from({ length: 9 }, (_, i) => ({ id: `new${i}`, time: 2_000_000 + i }));
    const kept = newestFirst([...old, ...mine], 300); // oldest first: the case a 500-entry cap would have lost
    expect(kept.slice(0, 9).map((r) => r.id).sort()).toEqual(mine.map((r) => r.id).sort());
    expect(kept).toHaveLength(300);
  });

  it("doesn't change the rows it was given, and copes with fewer rows than the limit", () => {
    const rows = [{ id: "a", time: 1 }, { id: "b", time: 2 }];
    expect(newestFirst(rows, 300).map((r) => r.id)).toEqual(["b", "a"]);
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(newestFirst([], 300)).toEqual([]);
  });
});

describe("personaStateName (the status you set in Steam)", () => {
  it("names Steam's states, and says so when it doesn't know one", () => {
    expect(PERSONA_INVISIBLE).toBe(7);
    expect(personaStateName(1)).toBe("Online");
    expect(personaStateName(3)).toBe("Away");
    expect(personaStateName(7)).toBe("Invisible");
    expect(personaStateName(undefined)).toBe("unknown");
    expect(personaStateName(null)).toBe("unknown");
    expect(personaStateName(42)).toBe("unknown (42)");
  });
});
