// Bingo's TV page as a Bar Games "native scene" (SDK 0.36.0, box 0.56.0): JSON the Venuebox
// Roku app draws itself, since a Roku has no browser. Box only (registerScene is called only
// when bg.connected): standalone serves no scene and nothing here runs.
//
// One layout at 1920x1080: the info row on top (ball, game and calls, recent balls, pattern
// card, join box), the 75-number board under it, and a captions box at the bottom where the
// TV draws live captions and announcements, so they never cover the board.
//
// Two levels of Roku app:
// - Level 2 draws the board and the winner's card as `grid` items.
// - Level 1 (Roku app 0.4.x) skips grids. For it, the OVERLAY holds a text board (each row's
//   called numbers), and every slide says `overlay: false`, which level 2 obeys (so it shows
//   only the grid) and level 1 ignores (so it shows the text board where the grid would be).
// Ball pictures are PNGs (client/public/scene/ball-<colour>.png): circles work everywhere.

import type { Express } from "express";
import {
  FREE_INDEX,
  letterFor,
  usedColumns,
  DEFAULT_GAME_NAME,
  type ClaimView,
  type Mask,
  type RoomView,
  type ThemeId,
} from "@bingo/shared";
import { sceneQr, sceneText, shortAddress, type SceneDocument, type SceneItem, type SceneSlide } from "@bargames/sdk";
import { bg } from "./bargames.js";
import type { Room } from "./rooms/Room.js";
import type { Rooms } from "./rooms/registry.js";

const W = 1920;
const H = 1080;
const LEFT = 80;
const RIGHT = W - 80;
const TOP = 54;
/** The info row's height. */
const INFO_H = 300;
const BOARD_Y = TOP + INFO_H + 30;
/** Where the TV draws captions and announcements (at least 600 x 80). */
const CAPTIONS = { x: 160, y: 930, w: 1600, h: 100 };
const BOARD_H = CAPTIONS.y - 20 - BOARD_Y;
/**
 * At most this many pattern-variant slides. The board repeats in every slide, so each one costs
 * about 8 KB, and at 3 s a slide 12 already take longer to go round than most gaps between calls.
 */
const MAX_VARIANT_SLIDES = 12;
/** A confirmed winner takes over the board this long, like the browser TV (TableView). */
const WINNER_MS = 12_000;
/** Most of the 256 KB a scene may be, leaving room for the box's own additions. */
const SCENE_BUDGET = 220 * 1024;
/** Bump when a ball picture changes, so TVs that keep pictures fetch the new one. */
const PICTURES = "1";

interface Palette {
  bg: string;
  panel: string;
  text: string;
  muted: string;
  accent: string;
  cellInk: string;
  cols: [string, string, string, string, string];
}

const COLS: Palette["cols"] = ["#3b82f6", "#ef4444", "#e5e7eb", "#22c55e", "#f59e0b"];
/** index.css's theme tokens. "midnight" takes the venue's colours on a box, as the page does. */
const THEMES: Record<ThemeId, Palette> = {
  midnight: { bg: "#101528", panel: "#1d2546", text: "#eef1ff", muted: "#a3acd6", accent: "#f2b33d", cellInk: "#48527f", cols: COLS },
  daylight: { bg: "#eef1f8", panel: "#ffffff", text: "#182037", muted: "#5a6386", accent: "#d97706", cellInk: "#9aa3c4", cols: [COLS[0], COLS[1], "#94a3b8", COLS[3], COLS[4]] },
  hall: { bg: "#062b1d", panel: "#0f4a33", text: "#f1fff7", muted: "#a6d9c0", accent: "#ffd23f", cellInk: "#3e8a68", cols: COLS },
  neon: { bg: "#0a0014", panel: "#1c0838", text: "#f6ecff", muted: "#bba2e2", accent: "#00f5d4", cellInk: "#5d3d92", cols: ["#4cc9f0", "#f72585", "#ffffff", "#39ff14", "#ff9f1c"] },
  ocean: { bg: "#04202e", panel: "#0a3d55", text: "#eafaff", muted: "#9fd0e4", accent: "#ff8c61", cellInk: "#3a7898", cols: COLS },
  sunset: { bg: "#2b1020", panel: "#4a1b39", text: "#fff1e6", muted: "#e6b8c6", accent: "#ffb347", cellInk: "#8a4a6c", cols: COLS },
  contrast: { bg: "#000000", panel: "#0d0d0d", text: "#ffffff", muted: "#e6e6e6", accent: "#ffff00", cellInk: "#9a9a9a", cols: [COLS[0], COLS[1], "#ffffff", COLS[3], COLS[4]] },
};

const HEX = /^#[0-9a-f]{6}$/i;
/** a and b (#rrggbb) mixed, t of the way to b. */
function mix(a: string, b: string, t: number): string {
  if (!HEX.test(a) || !HEX.test(b)) return a;
  const n = (s: string, i: number) => parseInt(s.slice(1 + i * 2, 3 + i * 2), 16);
  return "#" + [0, 1, 2].map((i) => Math.round(n(a, i) + (n(b, i) - n(a, i)) * t).toString(16).padStart(2, "0")).join("");
}

function palette(theme: ThemeId, venue: { background: string; surface: string; text: string; primary: string } | undefined): Palette {
  const p = THEMES[theme] ?? THEMES.midnight;
  if (theme !== "midnight" || !venue) return p;
  const ok = (c: string, fallback: string) => (HEX.test(c) ? c : fallback);
  return { ...p, bg: ok(venue.background, p.bg), panel: ok(venue.surface, p.panel), text: ok(venue.text, p.text), accent: ok(venue.primary, p.accent) };
}

const ball = (pal: Palette, n: number) => pal.cols["BINGO".indexOf(letterFor(n))];
const ballPicture = (color: string) => `../scene/ball-${color.slice(1).toLowerCase()}.png?v=${PICTURES}`;

/** A ball picture with its letter and number, `size` across, at x,y (top left). */
function ballItems(pal: Palette, n: number, x: number, y: number, size: number, letter: boolean): SceneItem[] {
  const k = size / 256;
  const cy = y + 126 * k; // the white face's centre in the picture
  const items: SceneItem[] = [{ type: "image", url: ballPicture(ball(pal, n)), x, y, w: size, h: size, fit: "contain" }];
  const num = Math.round(size * (letter ? 0.3 : 0.36));
  if (letter) {
    const l = Math.round(size * 0.15);
    items.push({ type: "text", text: letterFor(n), x, y: Math.round(cy - num * 0.55 - l), w: size, size: l, bold: true, align: "center", color: "#111111" });
  }
  items.push({ type: "text", text: String(n), x, y: Math.round(cy - num * (letter ? 0.45 : 0.62)), w: size, size: num, bold: true, align: "center", color: "#111111" });
  return items;
}

/** The pattern card as 25 rects (drawn by every Roku app), with its name under it. */
function patternItems(pal: Palette, mask: Mask, name: string, x: number, y: number, w: number): SceneItem[] {
  const gap = 6;
  const cell = Math.floor((w - gap * 4) / 5);
  const on = new Set(mask);
  const items: SceneItem[] = [];
  const left = x + Math.round((w - (cell * 5 + gap * 4)) / 2);
  for (let i = 0; i < 25; i++) {
    const r = Math.floor(i / 5);
    const c = i % 5;
    const color = on.has(i) ? pal.accent : i === FREE_INDEX ? mix(pal.panel, pal.text, 0.2) : pal.panel;
    items.push({ type: "rect", x: left + c * (cell + gap), y: y + r * (cell + gap), w: cell, h: cell, color });
  }
  items.push({ type: "text", text: sceneText(name, 40), x, y: y + cell * 5 + gap * 4 + 8, w, size: 32, bold: true, align: "center", color: pal.text });
  return items;
}

const BOARD_GAP = 6;

/**
 * The 75-number board: 5 rows of a letter and 15 numbers (level 2: one grid item), plus an
 * outline box over the last call's cell (as the browser board's outline; a transparent rect
 * with a border, so a level-1 app that can't draw borders draws nothing).
 */
function boardItems(pal: Palette, view: RoomView): SceneItem[] {
  const called = new Set(view.called);
  const last = view.called[view.called.length - 1];
  const skip = skippedRows(view);
  const cells = [];
  for (let r = 0; r < 5; r++) {
    cells.push({ text: "BINGO"[r], fill: pal.cols[r], color: "#111111", bold: true });
    for (let i = 1; i <= 15; i++) {
      const n = r * 15 + i;
      if (called.has(n)) cells.push({ text: String(n), fill: pal.cols[r], color: "#111111", bold: true });
      else cells.push({ text: String(n), fill: mix(pal.bg, pal.panel, 0.6), color: skip?.[r] ? mix(pal.cellInk, pal.bg, 0.55) : pal.cellInk });
    }
  }
  const items: SceneItem[] = [
    { type: "grid", x: LEFT, y: BOARD_Y, w: RIGHT - LEFT, h: BOARD_H, rows: 5, cols: 16, gap: BOARD_GAP, size: 50, bold: true, radius: 8, cells },
  ];
  if (last) {
    const cw = (RIGHT - LEFT - BOARD_GAP * 15) / 16;
    const ch = (BOARD_H - BOARD_GAP * 4) / 5;
    const r = Math.floor((last - 1) / 15);
    const c = ((last - 1) % 15) + 1;
    const pad = 4;
    items.push({
      type: "rect",
      x: Math.round(LEFT + c * (cw + BOARD_GAP) - pad),
      y: Math.round(BOARD_Y + r * (ch + BOARD_GAP) - pad),
      w: Math.round(cw + pad * 2),
      h: Math.round(ch + pad * 2),
      color: "#00000000",
      radius: 10,
      border: { color: pal.text, width: 6 },
    });
  }
  return items;
}

/** The level-1 board (the overlay): each row's letter and its called numbers, as text. */
function textBoard(pal: Palette, view: RoomView): SceneItem[] {
  const called = new Set(view.called);
  const rowH = BOARD_H / 5;
  return [0, 1, 2, 3, 4].map((r) => {
    const nums = Array.from({ length: 15 }, (_, i) => r * 15 + i + 1).filter((n) => called.has(n));
    return {
      type: "text",
      text: `${"BINGO"[r]}    ${nums.length ? nums.join("  ") : "-"}`,
      x: LEFT + 20,
      y: Math.round(BOARD_Y + r * rowH + (rowH - 58) / 2),
      w: RIGHT - LEFT - 40,
      size: 48,
      bold: true,
      color: pal.cols[r],
    } satisfies SceneItem;
  });
}

function skippedRows(view: RoomView): boolean[] | undefined {
  if (view.phase !== "playing" || !view.settings.skipUnused || view.settings.drawMode === "machine") return undefined;
  return usedColumns(view.pattern).map((u) => !u);
}

/** The BINGO takeover over the board: a waiting claim, or a winner just confirmed. */
function takeover(pal: Palette, claim: ClaimView, waiting: boolean, others: number): SceneItem[] {
  const card = claim.cells && !claim.paper;
  const textW = card ? 1080 : RIGHT - LEFT - 80;
  const items: SceneItem[] = [
    { type: "rect", x: LEFT, y: BOARD_Y, w: RIGHT - LEFT, h: BOARD_H, color: pal.panel, radius: 24, border: { color: pal.accent, width: 6 } },
    { type: "text", text: "BINGO!", x: LEFT + 40, y: BOARD_Y + 50, w: textW, size: 120, bold: true, align: card ? "left" : "center", color: pal.accent },
    { type: "text", text: sceneText(claim.playerName, 40) || "A player", x: LEFT + 40, y: BOARD_Y + 210, w: textW, size: 80, bold: true, align: card ? "left" : "center", color: pal.text },
    {
      type: "text",
      text: waiting
        ? claim.paper
          ? "The host is checking the paper card..."
          : "The host is checking the card..."
        : `Won on call ${claim.callCount}`,
      x: LEFT + 40,
      y: BOARD_Y + 330,
      w: textW,
      size: 48,
      align: card ? "left" : "center",
      color: pal.muted,
    },
  ];
  if (others > 0) {
    items.push({ type: "text", text: `${others} more waiting`, x: LEFT + 40, y: BOARD_Y + 410, w: textW, size: 38, align: card ? "left" : "center", color: pal.muted });
  }
  if (card && claim.cells) {
    const win = new Set(claim.winningMask ?? []);
    const cells = claim.cells.map((n, i) =>
      i === FREE_INDEX
        ? { text: "", fill: win.has(i) ? pal.accent : mix(pal.bg, pal.text, 0.15) }
        : { text: String(n), fill: win.has(i) ? pal.accent : pal.bg, color: win.has(i) ? "#111111" : pal.text },
    );
    const size = BOARD_H - 60;
    items.push({ type: "grid", x: RIGHT - 30 - size, y: BOARD_Y + 30, w: size, h: size, rows: 5, cols: 5, gap: 6, size: 44, bold: true, radius: 8, cells });
  }
  return items;
}

/** Level 1 (the overlay): the winner's card as 5 rows of text where the card grid would be. */
function textCard(pal: Palette, claim: ClaimView): SceneItem[] {
  if (!claim.cells || claim.paper) return [];
  const size = BOARD_H - 60;
  const x = RIGHT - 30 - size;
  const rowH = size / 5;
  return [0, 1, 2, 3, 4].map((r) => ({
    type: "text",
    text: claim.cells!.slice(r * 5, r * 5 + 5).map((n, c) => (r * 5 + c === FREE_INDEX ? "*" : String(n))).join("   "),
    x,
    y: Math.round(BOARD_Y + 30 + r * rowH + (rowH - 52) / 2),
    w: size,
    size: 44,
    bold: true,
    align: "center",
    color: pal.text,
  }));
}

/** Up to `max` items spread over the whole list (Two Lines: a variety, not the first few). */
function spread<T>(list: T[], max: number): T[] {
  if (list.length <= max) return list;
  return Array.from({ length: max }, (_, i) => list[Math.floor((i * list.length) / max)]);
}

/** Winners just confirmed, by room: when each was first seen (for the 12 s takeover). */
const winnerSeen = new Map<string, { id: string; at: number }>();

function spotlight(view: RoomView): { claim: ClaimView; waiting: boolean; others: number } | undefined {
  const pending = view.claims.filter((c) => c.status === "pending");
  if (pending.length) return { claim: pending[0], waiting: true, others: pending.length - 1 };
  const winners = view.claims.filter((c) => c.status === "confirmed");
  const latest = winners[winners.length - 1];
  if (!latest) return undefined;
  const seen = winnerSeen.get(view.code);
  if (seen?.id !== latest.id) {
    winnerSeen.set(view.code, { id: latest.id, at: Date.now() });
    // Take it down again when its time is up.
    setTimeout(() => void bg.sceneChanged({ room: view.code }).catch(() => undefined), WINNER_MS + 200).unref();
    return { claim: latest, waiting: false, others: 0 };
  }
  return Date.now() - seen.at < WINNER_MS ? { claim: latest, waiting: false, others: 0 } : undefined;
}

export interface SceneContext {
  gameName: string;
  joinUrl: string;
  joinShort: string;
  venue?: { background: string; surface: string; text: string; primary: string };
}

/** The scene for one room, as a box TV shows it. Pure apart from the winner timer. */
export function buildScene(view: RoomView, ctx: SceneContext): SceneDocument {
  const pal = palette(view.settings.theme, ctx.venue);
  const playing = view.phase === "playing";
  const current = playing ? view.called[view.called.length - 1] : undefined;
  const top: SceneItem[] = [];

  // The ball, or "Game N" before the first call.
  if (current) top.push(...ballItems(pal, current, LEFT, TOP + 6, 288, true));
  else {
    top.push({ type: "rect", x: LEFT + 4, y: TOP + 10, w: 280, h: 280, color: pal.panel, radius: 140 });
    top.push({ type: "text", text: "Game", x: LEFT + 4, y: TOP + 70, w: 280, size: 48, align: "center", color: pal.muted });
    top.push({ type: "text", text: String(view.gameNumber), x: LEFT + 4, y: TOP + 124, w: 280, size: 110, bold: true, align: "center", color: pal.text });
  }

  // Name, game and calls, status, recent balls.
  const infoX = 410;
  const join = view.settings.showJoin;
  const infoW = (join ? 1100 : 1460) - infoX;
  top.push({ type: "text", text: sceneText(ctx.gameName, 60) || DEFAULT_GAME_NAME, x: infoX, y: TOP + 6, w: infoW, size: 56, bold: true, color: pal.text });
  top.push({
    type: "text",
    text: playing ? `Game ${view.gameNumber}  ·  ${view.called.length} / 75 called` : `Game ${view.gameNumber}  ·  Starting soon`,
    x: infoX,
    y: TOP + 82,
    w: infoW,
    size: 42,
    bold: true,
    color: pal.accent,
  });
  const winners = view.claims.filter((c) => c.status === "confirmed").map((c) => sceneText(c.playerName, 24));
  const machine = view.settings.drawMode === "machine";
  if (playing && view.paused && !machine) {
    top.push({ type: "text", text: "Paused", x: infoX, y: TOP + 144, w: infoW, size: 38, bold: true, color: pal.text });
  } else if (playing && view.nextCallAt && view.nextCallAt > Date.now()) {
    top.push({ type: "text", text: "Next ball in", x: infoX, y: TOP + 144, w: 240, size: 38, color: pal.muted });
    top.push({ type: "countdown", endsAt: view.nextCallAt, format: "s", done: "...", x: infoX + 230, y: TOP + 144, w: 200, size: 38, bold: true, color: pal.text });
  } else if (winners.length) {
    top.push({ type: "text", text: `Winner${winners.length > 1 ? "s" : ""}: ${winners.join(", ")}`, x: infoX, y: TOP + 144, w: infoW, size: 38, color: pal.muted });
  }
  if (playing && view.settings.showRecent) {
    view.called
      .slice(-6, -1)
      .reverse()
      .forEach((n, i) => top.push(...ballItems(pal, n, infoX + i * 112, TOP + 204, 100, false)));
  }

  // Join box: QR, address, room code.
  if (join) {
    const jx = RIGHT - 380;
    top.push({ type: "rect", x: jx, y: TOP, w: 380, h: INFO_H, color: pal.panel, radius: 18 });
    top.push(sceneQr(ctx.joinUrl, { x: jx + 100, y: TOP + 12, size: 180 }));
    top.push({ type: "text", text: "Join at", x: jx + 10, y: TOP + 198, w: 360, size: 24, align: "center", color: pal.muted });
    top.push({ type: "text", text: ctx.joinShort, x: jx + 10, y: TOP + 226, w: 360, size: 26, align: "center", color: pal.text });
    top.push({ type: "text", text: view.code, x: jx + 10, y: TOP + 256, w: 360, size: 38, bold: true, align: "center", color: pal.accent });
  }
  const patX = join ? 1120 : 1480;

  // The board, or the BINGO takeover over it.
  const spot = playing ? spotlight(view) : undefined;
  const board: SceneItem[] = spot ? takeover(pal, spot.claim, spot.waiting, spot.others) : boardItems(pal, view);

  // One slide per pattern variant: a pattern that wins several ways cycles through them.
  const variants = view.pattern.variants.length ? spread(view.pattern.variants, MAX_VARIANT_SLIDES) : [[]];
  const slides: SceneSlide[] = variants.map((mask, i) => ({
    id: `p${i}`,
    seconds: variants.length > 1 ? 3 : 3600,
    overlay: false,
    items: [...top, ...patternItems(pal, mask, view.pattern.name, patX, TOP + 4, 268), ...board],
  }));

  const doc: SceneDocument = {
    v: 1,
    refresh: 30,
    background: pal.bg,
    transition: "none",
    change: view.settings.ballAnimation === "none" ? "none" : "fade",
    captions: CAPTIONS,
    offline: { maxAge: 600 },
    // Level 1 only (every slide hides the overlay on level 2): the text board, or during a
    // takeover the winner's card as text (its grid is skipped there).
    overlay: spot ? textCard(pal, spot.claim) : textBoard(pal, view),
    slides,
  };
  // A safety net under the 256 KB limit (12 slides come to about 100 KB).
  const bytes = Buffer.byteLength(JSON.stringify(doc));
  if (bytes > SCENE_BUDGET && slides.length > 1) {
    const keep = Math.max(1, Math.floor((slides.length * SCENE_BUDGET) / bytes));
    doc.slides = slides.slice(0, keep);
  }
  return doc;
}

/** A scene for a room that isn't there (closed, or a wrong code). */
export function closedScene(gameName: string): SceneDocument {
  const pal = THEMES.midnight;
  return {
    v: 1,
    refresh: 60,
    background: pal.bg,
    slides: [
      {
        id: "closed",
        items: [
          { type: "text", text: sceneText(gameName, 60) || DEFAULT_GAME_NAME, x: 160, y: 380, w: 1600, size: 88, bold: true, align: "center", color: pal.accent },
          { type: "text", text: "This room has closed.", x: 160, y: 520, w: 1600, size: 56, align: "center", color: pal.text },
        ],
      },
    ],
  };
}

/** What the scene shows, so a broadcast that changes none of it (a daub) doesn't make TVs fetch. */
function signature(room: Room): string {
  const v = room.sceneView();
  return JSON.stringify([
    v.phase,
    v.gameNumber,
    v.called.length,
    v.called[v.called.length - 1],
    v.pattern.id,
    v.pattern.variants.length,
    v.paused,
    v.nextCallAt,
    v.claims.map((c) => `${c.id}:${c.status}`),
    v.settings.theme,
    v.settings.showJoin,
    v.settings.showRecent,
    v.settings.skipUnused,
    v.settings.drawMode,
    v.settings.ballAnimation,
  ]);
}
const shown = new Map<string, string>();

/** After a broadcast: tell the box's TVs to fetch the room's scene, if it changed. Box only. */
export function noteScene(room: Room): void {
  if (!bg.connected) return;
  if (room.closed) {
    shown.delete(room.code);
    winnerSeen.delete(room.code);
    void bg.sceneChanged({ room: room.code }).catch(() => undefined);
    return;
  }
  const sig = signature(room);
  if (shown.get(room.code) === sig) return;
  shown.set(room.code, sig);
  void bg.sceneChanged({ room: room.code }).catch(() => undefined);
}

/** GET /tv/:code.json (manifest routes.scene). No sign-in: it shows what the TV board shows. */
export function registerScene(app: Express, rooms: Rooms): void {
  app.get("/tv/:file", async (req, res) => {
    const code = /^([A-Za-z0-9]{3,8})\.json$/.exec(req.params.file)?.[1]?.toUpperCase();
    const ctx = await bg.venue().catch(() => undefined);
    const gameName = ctx?.game.displayName || process.env.GAME_NAME || DEFAULT_GAME_NAME;
    const room = code ? rooms.get(code) : undefined;
    if (!code || !room || room.closed) return bg.sendScene(req, res, closedScene(gameName));
    const path = `/join/${code}`;
    const joinUrl = (await bg.publicUrl(path).catch(() => undefined)) ?? `http://${req.headers.host ?? "localhost"}${path}`;
    // The box's short room link when it serves them, else the game's address (as the TV page).
    const play = ctx && !ctx.standalone && ctx.venue.roomLinks ? ctx.venue.playUrl : undefined;
    const joinShort = play ? shortAddress(`${new URL(play).origin}/${code}`) : shortAddress(joinUrl.slice(0, joinUrl.length - path.length));
    const colors = ctx?.venue.theme.colors;
    bg.sendScene(
      req,
      res,
      buildScene(room.sceneView(), {
        gameName,
        joinUrl,
        joinShort,
        venue: colors && { background: colors.background, surface: colors.surface, text: colors.text, primary: colors.primary },
      }),
    );
  });
}
