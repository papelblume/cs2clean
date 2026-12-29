// Which window system the app runs on under Linux: X11 (also through XWayland) or native Wayland.
//
// The overlay is a see-through window that has to sit at a place on the screen, stay above the game and let every click
// through. Only an X11 window can do all three. Measured with Electron 42 (Chromium 148) under a Wayland compositor:
//  - In a Wayland session Electron starts as a native Wayland app. Nothing from inside the app changes that:
//    app.commandLine.appendSwitch("ozone-platform", ...) and ELECTRON_OZONE_PLATFORM_HINT both come too late. Only the
//    command line does (`--ozone-platform=x11`), so the app starts itself again with it.
//  - On native Wayland setIgnoreMouseEvents(true) and setShape() leave the surface's input region as big as the window:
//    clicks never go through. A client can't place its window or keep it above others there either.
//  - Through XWayland the window's input region shrinks to one pixel, as on X11, and the position is honoured.
// So in a Wayland session with XWayland the app runs on X11. Without XWayland (or when asked to) it runs on native
// Wayland, where it has no overlay window.

export type DisplayBackend = "x11" | "wayland";

type Env = Record<string, string | undefined>;

export interface DisplayChoice {
  /** "relaunch-x11": start the app again with --ozone-platform=x11, and nothing else. */
  action: "keep" | "relaunch-x11";
  /** What the app runs on once this choice is carried out. */
  backend: DisplayBackend;
  /** In words, for the log and the diagnostics. */
  reason: string;
}

/** The environment variable that overrides the choice: x11, wayland, or auto (leave it to Electron). */
export const OZONE_OVERRIDE_ENV = "CS2CLEAN_OZONE_PLATFORM";

/** Is the user logged in to a Wayland session? */
export function isWaylandSession(env: Env): boolean {
  const type = env.XDG_SESSION_TYPE?.toLowerCase();
  if (type === "wayland") return true;
  if (type === "x11" || type === "tty") return false;
  return !!env.WAYLAND_DISPLAY;
}

/** The value of `--name=value` or `--name value` on the command line, or null when it isn't there. */
function flag(argv: string[], name: string): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === `--${name}`) return argv[i + 1] ?? "";
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return null;
}

/** What Electron runs on right now: what the command line says, otherwise what Electron picks (native Wayland in a Wayland session). */
export function currentBackend(env: Env, argv: string[]): DisplayBackend {
  const given = flag(argv, "ozone-platform") ?? flag(argv, "ozone-platform-hint");
  if (given === "x11" || given === "wayland") return given;
  return isWaylandSession(env) ? "wayland" : "x11";
}

/** Whether to start again on X11, or keep going as started. Linux only. */
export function chooseDisplayBackend(env: Env, argv: string[], platform: string = process.platform): DisplayChoice {
  if (platform !== "linux") return { action: "keep", backend: "x11", reason: "not Linux" };

  if (flag(argv, "ozone-platform") !== null || flag(argv, "ozone-platform-hint") !== null)
    return { action: "keep", backend: currentBackend(env, argv), reason: "chosen with --ozone-platform on the command line" };

  if (!isWaylandSession(env)) return { action: "keep", backend: "x11", reason: "X11 session" };

  const override = env[OZONE_OVERRIDE_ENV]?.trim().toLowerCase();
  if (override === "wayland" || override === "auto")
    return { action: "keep", backend: "wayland", reason: `${OZONE_OVERRIDE_ENV}=${override}` };

  if (!env.DISPLAY) return { action: "keep", backend: "wayland", reason: "this Wayland session has no XWayland (DISPLAY is not set)" };

  return {
    action: "relaunch-x11",
    backend: "x11",
    reason: override === "x11"
      ? `${OZONE_OVERRIDE_ENV}=x11`
      : "Wayland session: the overlay needs a window it can place, keep on top and click through, which only X11 windows (XWayland) can be",
  };
}

/** The arguments to start the app again with: the same ones, and the X11 backend. */
export function relaunchArgs(argv: string[]): string[] {
  return [...argv.slice(1), "--ozone-platform=x11"];
}

/** One line for the diagnostics. */
export function describeDisplay(env: Env, argv: string[]): string {
  const session = env.XDG_SESSION_TYPE || (env.WAYLAND_DISPLAY ? "wayland" : "unknown");
  return `${session} session, the app runs on ${currentBackend(env, argv) === "x11" ? (isWaylandSession(env) ? "X11 (XWayland)" : "X11") : "native Wayland"}`;
}
