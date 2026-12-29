import { describe, expect, it } from "vitest";
import { chooseDisplayBackend, currentBackend, describeDisplay, isWaylandSession, relaunchArgs } from "../src/main/display-backend";

const WAYLAND = { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" };
const NO_XWAYLAND = { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" };
const X11 = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
const EXE = "/opt/CS2Clean/cs2clean";

describe("isWaylandSession", () => {
  it("goes by the session type, and by the Wayland socket when the type isn't said", () => {
    expect(isWaylandSession({ XDG_SESSION_TYPE: "wayland" })).toBe(true);
    expect(isWaylandSession({ XDG_SESSION_TYPE: "Wayland" })).toBe(true);
    expect(isWaylandSession({ XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "wayland-0" })).toBe(false); // an X11 session that left a socket name behind
    expect(isWaylandSession({ XDG_SESSION_TYPE: "tty" })).toBe(false);
    expect(isWaylandSession({ WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(isWaylandSession({})).toBe(false);
  });
});

describe("currentBackend", () => {
  it("is what Electron picks without a flag: native Wayland in a Wayland session", () => {
    expect(currentBackend(WAYLAND, [EXE])).toBe("wayland");
    expect(currentBackend(X11, [EXE])).toBe("x11");
  });

  it("is what the command line says, in either spelling", () => {
    expect(currentBackend(WAYLAND, [EXE, "--ozone-platform=x11"])).toBe("x11");
    expect(currentBackend(WAYLAND, [EXE, "--ozone-platform", "x11"])).toBe("x11");
    expect(currentBackend(X11, [EXE, "--ozone-platform=wayland"])).toBe("wayland");
    expect(currentBackend(WAYLAND, [EXE, "--ozone-platform-hint=x11"])).toBe("x11");
    expect(currentBackend(WAYLAND, [EXE, "--ozone-platform-hint=auto"])).toBe("wayland"); // auto: what Electron picks
  });
});

describe("chooseDisplayBackend", () => {
  it("leaves X11 sessions and other systems alone", () => {
    expect(chooseDisplayBackend(X11, [EXE], "linux")).toMatchObject({ action: "keep", backend: "x11" });
    expect(chooseDisplayBackend(WAYLAND, [EXE], "win32")).toMatchObject({ action: "keep" });
    expect(chooseDisplayBackend(WAYLAND, [EXE], "darwin")).toMatchObject({ action: "keep" });
  });

  it("starts again on X11 in a Wayland session that has XWayland, and says why", () => {
    const c = chooseDisplayBackend(WAYLAND, [EXE, "--minimized"], "linux");
    expect(c).toMatchObject({ action: "relaunch-x11", backend: "x11" });
    expect(c.reason).toMatch(/click through/);
  });

  it("stays on native Wayland when the session has no XWayland: the app must start there", () => {
    expect(chooseDisplayBackend(NO_XWAYLAND, [EXE], "linux")).toMatchObject({ action: "keep", backend: "wayland" });
    expect(chooseDisplayBackend(NO_XWAYLAND, [EXE], "linux").reason).toMatch(/no XWayland/);
    expect(chooseDisplayBackend({ ...NO_XWAYLAND, CS2CLEAN_OZONE_PLATFORM: "x11" }, [EXE], "linux")).toMatchObject({ action: "keep", backend: "wayland" });
  });

  it("does what the command line says, and never starts again once it has (no loop)", () => {
    expect(chooseDisplayBackend(WAYLAND, [EXE, "--ozone-platform=wayland"], "linux")).toMatchObject({ action: "keep", backend: "wayland" });
    expect(chooseDisplayBackend(WAYLAND, [EXE, "--ozone-platform-hint=auto"], "linux")).toMatchObject({ action: "keep", backend: "wayland" });
    const again = chooseDisplayBackend(WAYLAND, [EXE, ...relaunchArgs([EXE, "--minimized"])], "linux");
    expect(again).toMatchObject({ action: "keep", backend: "x11" });
  });

  it("takes CS2CLEAN_OZONE_PLATFORM: wayland and auto keep Electron's choice, x11 asks for X11", () => {
    expect(chooseDisplayBackend({ ...WAYLAND, CS2CLEAN_OZONE_PLATFORM: "wayland" }, [EXE], "linux")).toMatchObject({ action: "keep", backend: "wayland" });
    expect(chooseDisplayBackend({ ...WAYLAND, CS2CLEAN_OZONE_PLATFORM: "AUTO" }, [EXE], "linux")).toMatchObject({ action: "keep", backend: "wayland" });
    expect(chooseDisplayBackend({ ...WAYLAND, CS2CLEAN_OZONE_PLATFORM: "x11" }, [EXE], "linux")).toMatchObject({ action: "relaunch-x11", reason: "CS2CLEAN_OZONE_PLATFORM=x11" });
  });
});

describe("relaunchArgs", () => {
  it("keeps the arguments, without the program itself, and adds the X11 backend", () => {
    expect(relaunchArgs([EXE, "--minimized", "--replay=x.jsonl"])).toEqual(["--minimized", "--replay=x.jsonl", "--ozone-platform=x11"]);
    expect(relaunchArgs([EXE])).toEqual(["--ozone-platform=x11"]);
    expect(relaunchArgs(["/usr/bin/electron", ".", "--no-sandbox"])).toEqual([".", "--no-sandbox", "--ozone-platform=x11"]);
  });
});

describe("describeDisplay", () => {
  it("says the session and what the app runs on", () => {
    expect(describeDisplay(WAYLAND, [EXE, "--ozone-platform=x11"])).toBe("wayland session, the app runs on X11 (XWayland)");
    expect(describeDisplay(WAYLAND, [EXE])).toBe("wayland session, the app runs on native Wayland");
    expect(describeDisplay(X11, [EXE])).toBe("x11 session, the app runs on X11");
    expect(describeDisplay({}, [EXE])).toBe("unknown session, the app runs on X11");
  });
});
