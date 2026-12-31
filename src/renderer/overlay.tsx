// The in-game overlay: a compact, display-only window over CS2. Mouse and keyboard go straight through to
// the game. Shift+F2 shows the lobby list, F7 the cards of flagged players, F6 steps through every player's
// card (yours too), one at a time; Shift+F6 steps backward. It shows itself in warm-up, hides when the match
// goes live, and plays a siren when a HIGH or VERY_HIGH player is found.
//
// The window is click-through, so nothing in it can be scrolled: the page is exactly as big as its content (the F7
// cards go two to a column, with a column added to the right for every two more players) and tells the main process
// its size, which makes the window that size (shared/overlay-layout.ts).

import { StrictMode, useEffect, useRef, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { cycleHints } from "../shared/lobby-order";
import { detailLayout, detailWidth, OVERLAY_MARGIN, type DetailLayout } from "../shared/overlay-layout";
import type { AppState, AxisLevel, LobbyRow } from "../shared/types";
import { bridge } from "./bridge";
import { ClassBadge, Logo, mapName, SideEmblem, TIER_LABELS, Wordmark } from "./brand";
import { CountryFlag } from "./flag";
import { PlayerRanks } from "./ranks";
import { ago, clutchDisplay, cspLevel, flagged, headshotFact, matchesFact, PlayerClass, ratingDisplay, show, sprayAccuracyLevel, spottedAccuracyLevel, ttdLevel, winrateDisplay } from "./parts";
import { playSiren } from "./siren";
import { groupColor } from "./group-color";
import { useAppState } from "./useAppState";
import "./style.css";

function Overlay() {
  const s = useAppState();
  useSiren(s);
  const box = useRef<HTMLDivElement>(null);
  useOverlaySize(box, s !== null);
  if (!s) return null;
  const o = s.overlay;
  const hints = cycleHints(s.lobby.cycle, o.focusSlot); // from the walk the keys make, not from the list on screen
  // F7: the cards of the flagged players, in as many columns as they need and the screen has room for.
  const list = o.view === "detail" ? flagged(s.lobby.rows) : [];
  const layout = detailLayout(list.length, window.screen.availWidth);
  return (
    // Its width is its own (368, or the cards' columns), never the window's: the window follows the page, not the other way round.
    <div className="ov" ref={box} style={list.length > 0 ? { width: detailWidth(layout.columns) } : undefined}>
      <header className="ov-head">
        <Logo size={18} />
        <strong>{mapName(s.match?.map) ?? "Lobby"}</strong>
        <span className="ov-count">
          {o.view === "detail" ? "Flagged players" : o.view === "player" ? (hints.position !== null ? `Player ${hints.position} of ${hints.total}` : "Players") : countLine(s)}
        </span>
      </header>
      {o.view === "detail" ? <Detail s={s} list={list} layout={layout} /> : o.view === "player" ? <PlayerView s={s} /> : <Body s={s} />}
      <footer className="ov-foot">
        <span>
          {o.view === "detail"
            ? <><kbd>{o.detailHotkey}</kbd> hide · <kbd>{o.hotkey}</kbd> list · <kbd>{o.cycleHotkey}</kbd> players</>
            : o.view === "player"
              ? <><kbd>{o.previousHotkey}</kbd> {hints.previous} · <kbd>{o.cycleHotkey}</kbd> {hints.next} · <kbd>{o.hotkey}</kbd> list</>
              : <><kbd>{o.hotkey}</kbd> hide · <kbd>{o.detailHotkey}</kbd> flagged · <kbd>{o.cycleHotkey}</kbd> players</>}
        </span>
        <Wordmark />
        <span className="ov-credit">Data Provided by Leetify</span>
      </footer>
    </div>
  );
}

/**
 * Tells the main process how big the overlay's box and its margin are, whenever that changes, so the window can be
 * made that size. One report per animation frame at most, and none when the size is the same as the last one.
 */
function useOverlaySize(box: RefObject<HTMLElement | null>, ready: boolean) {
  useEffect(() => {
    const el = box.current;
    if (!ready || !el) return;
    let last = "";
    let frame = 0;
    const report = () => {
      frame = 0;
      const r = el.getBoundingClientRect();
      const width = Math.ceil(r.width) + 2 * OVERLAY_MARGIN;
      const height = Math.ceil(r.height) + 2 * OVERLAY_MARGIN;
      if (`${width}x${height}` === last) return;
      last = `${width}x${height}`;
      void bridge.setOverlaySize(width, height);
    };
    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(report);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [box, ready]);
}

/** Plays the siren each time the app raises a new alert (a HIGH player found in this match). */
function useSiren(s: AppState | null) {
  const seen = useRef<number | null>(null);
  const seq = s?.alert.seq ?? null;
  useEffect(() => {
    if (seq === null) return;
    if (seen.current !== null && seq > seen.current) playSiren();
    seen.current = seq;
  }, [seq]);
}

/** What the overlay says while there are no players: still waiting for Steam's list, or (a community server's players aren't listed) not coming. */
function waitingText(s: AppState): string {
  if (s.game.rosterInvisible) return "You're Invisible in Steam, so it doesn't list this match's players. Set your status to Online in Steam, then click Rescan in the CS2Clean window.";
  if (s.game.rosterGaveUp) return "Steam isn't listing this match's players (normal on a community server or offline match). Add players in the CS2Clean window.";
  if (s.game.rosterUnavailable) return "Steam hasn't listed the players yet. Still looking…";
  return "The players appear here when the match loads.";
}

function Body({ s }: { s: AppState }) {
  if (s.lobby.rows.length === 0) return <p className="ov-msg">{waitingText(s)}</p>;
  const ct = s.lobby.rows.filter((r) => r.side === "CT");
  const t = s.lobby.rows.filter((r) => r.side === "T");
  const other = s.lobby.rows.filter((r) => !r.side);
  return (
    <div className="ov-list">
      {[ct, t, other].filter((l) => l.length).map((list, i) => (
        <div key={i} className="ov-team">{list.map((r) => <Line key={r.slot} r={r} />)}</div>
      ))}
      {s.lobby.error && <p className="ov-msg ov-error">{s.lobby.error}</p>}
      {s.game.problem && <p className="ov-msg ov-note">{s.game.problem}</p>}
      {s.game.hint && <p className="ov-msg ov-note">{s.game.hint}</p>}
    </div>
  );
}

function Line({ r }: { r: LobbyRow }) {
  const groupStyle = r.groupId ? { borderLeftColor: groupColor(r.groupId) } : undefined;
  return (
    <div className={`ov-row${r.isLocal ? " is-local" : ""}`} style={groupStyle}>
      <SideEmblem side={r.side} size={14} />
      <span className="ov-name">{r.name}</span>
      <CountryFlag code={r.country} />
      <PlayerRanks m={r.detail?.metrics} compact />
      {r.groupName && <span className="ov-group-badge" title={`${r.groupName} in this lobby`}>{r.groupName}</span>}
      {r.via === "profile" && <span className="ov-group-badge" title="Found from Steam's profile page, which can be ten minutes out of date: this friend may not be in your match">maybe</span>}
      {r.via === "manual" && <span className="ov-group-badge" title="Added by hand">added</span>}
      <span className="row-spacer" />
      <PlayerClass r={r} compact />
    </div>
  );
}

// ------------------------------------------------------------------ F7 and F6: player cards

/**
 * F7: the flagged players, two cards to a column: the first two down the first column, the next two down a new
 * column to the right, and so on, as many columns as the screen has room for (the rest are counted).
 */
function Detail({ s, list, layout }: { s: AppState; list: LobbyRow[]; layout: DetailLayout }) {
  if (list.length === 0)
    return <p className="ov-msg">{s.lobby.rows.length ? "No flagged players in this match." : waitingText(s)}</p>;
  return (
    <>
      <div className="ov-cards ov-cards-grid" style={{ gridTemplateRows: `repeat(${layout.rows}, auto)` }}>
        {list.slice(0, layout.shown).map((r) => <Card key={r.slot} r={r} compact />)}
      </div>
      {layout.more > 0 && <p className="ov-msg ov-more">+{layout.more} more flagged player{layout.more > 1 ? "s" : ""}</p>}
    </>
  );
}

/** F6: one player at a time, flagged or not. */
function PlayerView({ s }: { s: AppState }) {
  const { cycle, rows } = s.lobby;
  if (cycle.length === 0) return <p className="ov-msg">{waitingText(s)}</p>;
  const slot = s.overlay.focusSlot;
  const r = slot !== null && cycle.includes(slot) ? rows.find((p) => p.slot === slot) : undefined;
  return r ? <div className="ov-cards"><Card r={r} /></div> : <p className="ov-msg">Press the key again to start with the first player.</p>;
}

/** Why a player has no numbers. */
function missingText(r: LobbyRow): string {
  if (r.status === "no-steam-id") return "The game didn't report this player's Steam ID.";
  if (r.status === "skipped") return r.note ?? "Not checked.";
  if (r.status === "loading") return "Looking this player up on Leetify…";
  return r.note ?? (r.status === "error" ? "No answer from Leetify yet, trying again." : "Not enough Leetify data.");
}

/** One line of the facts: a label, a value, and for the three performance signals a colour-coded level. */
function Fact({ label, value, level, muted }: { label: string; value: string; level?: AxisLevel; muted?: boolean }) {
  // Don't show the "Low" tier label; only show for Medium and above.
  const showLevel = level && level !== "LOW";
  return (
    <>
      <dt>{label}</dt>
      <dd className={muted ? "muted" : undefined}>
        {value}{showLevel && <> <span className={`lvl lvl-${level!.toLowerCase()}`}>{level}</span></>}
      </dd>
    </>
  );
}

/**
 * A player's card. The Leetify numbers are shown as the API sends them, under Leetify's own names; the two scores
 * at the top, the match summary (average, strong matches, latest) and the LOW / MEDIUM / HIGH levels are this app's.
 * The match rows appear when the profile is public; without them the card is built from the aggregates alone.
 * `compact` shows fewer rows (the F7 view can show two cards at once).
 */
function Card({ r, compact }: { r: LobbyRow; compact?: boolean }) {
  const d = r.detail, m = d?.metrics ?? null, matches = d?.matches ?? null, hs = m ? headshotFact(m) : null;
  const rep = r.reputation && r.reputation.score !== null ? r.reputation : null;
  return (
    <section className={`ov-card${r.classification ? ` tone-${r.classification.toLowerCase()}` : ""}`}>
      <div className="ov-card-head">
        <span className="ov-name">{r.name}{r.isLocal && <span className="you"> (you)</span>}</span>
        <CountryFlag code={r.country} />
        <PlayerRanks m={m} compact />
        <span className="row-spacer" />
        {r.classification && r.classification !== "INSUFFICIENT_DATA" && <ClassBadge value={r.classification} compact />}
      </div>
      {!d && !rep && <p className="ov-card-note">{missingText(r)}</p>}
      {(rep || d) && (
        <dl className="ov-scores">
          {rep && (
            <>
              <dt title={`How plausible the stats look for this player's rank (100 = nothing unusual). Confidence ${Math.round(rep.confidence * 100)}%. Statistics, not a probability of cheating.`}>Reputation</dt>
              <dd>
                <b>{rep.score}</b> / 100 <span className="muted">{TIER_LABELS[rep.tier]}{rep.confidence < 0.5 ? " · little data" : ""}</span>
              </dd>
            </>
          )}
          {d && (
            <>
              <dt title="Where the Leetify rating, aim and clutch put this player: 50 is the median player, 100 the best. How well someone plays, not a probability of cheating.">Performance</dt>
              <dd><b>{d.score}</b> / 100</dd>
            </>
          )}
        </dl>
      )}
      {rep && rep.reasons.length > 0 && (
        <ul className="ov-reasons">{rep.reasons.slice(0, compact ? 2 : 3).map((t, i) => <li key={i}>{t}</li>)}</ul>
      )}
      {d && m && (
        <dl className="ov-facts">
          {matches && (
            <>
              <Fact label="Avg match rating" value={show(matches.avgRating, 1)} />
              <Fact label="Strong matches (3.0+ rating)" value={`${Math.round(matches.strongShare * 100)}%`} />
            </>
          )}
          <Fact label="Leetify rating" value={ratingDisplay(m.leetify)} level={d.levels.rating} />
          <Fact label="Aim" value={show(m.aim)} level={d.levels.aim} />
          <Fact label="Clutch" value={clutchDisplay(m.clutch)} level={d.levels.clutch} />
          {!compact && <><Fact label="Positioning" value={show(m.positioning)} /><Fact label="Utility" value={show(m.utility)} /></>}
          {hs && <Fact label={hs.label} value={hs.value} level={hs.level as any} />}
          <Fact label="Spray accuracy" value={show(m.sprayAccuracy, 1, "%")} level={sprayAccuracyLevel(m.sprayAccuracy) as any} />
          <Fact label="Spotted accuracy" value={show(m.spottedAccuracy, 1, "%")} level={spottedAccuracyLevel(m.spottedAccuracy) as any} />
          <Fact label="Time to damage" value={show(m.reactionMs, 0, " ms")} level={ttdLevel(m.reactionMs) as any} />
          <Fact label="Preaim" value={show(m.preaim, 1, "°")} level={cspLevel(m.preaim) as any} />
          {!compact && <Fact label={matchesFact(d).label} value={matchesFact(d).value} />}
        </dl>
      )}
      {m && matches && matches.recent.length > 0 && (
        <>
          <div className="ov-sub">Latest matches <span className="ov-winrate">{winrateDisplay(m.winrate)} WIN RATE</span></div>
          <div className="ov-recent">
            {matches.recent.slice(0, compact ? 2 : 5).map((x, i) => (
              <div key={i} className="ov-recent-row">
                <span>{mapName(x.map) ?? "Unknown map"}</span>
                <span>{show(x.rating, 1)}</span>
                <span className="muted">{ago(x.playedAt)}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function countLine(s: AppState): string {
  const known = s.lobby.rows.filter((r) => r.status === "ok" && r.classification && r.classification !== "INSUFFICIENT_DATA").length;
  return s.lobby.rows.length ? `${known} of ${s.lobby.rows.length} known` : "";
}

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <Overlay />
    </StrictMode>,
  );
