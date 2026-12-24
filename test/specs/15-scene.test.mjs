// The TV page as a Roku "native scene" (SDK 0.36.0, Bingo 0.13.0): GET /tv/<code>.json on a box.
// Each phase passes the SDK's checkScene; the board is a grid (level 2) with a text board in the
// overlay for level-1 Roku apps; the box is told to refetch when what the scene shows changes,
// not on every broadcast. Off a box there's no scene route.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { checkScene, SCENE_CHANGED_PATH } from "@bargames/sdk";
import { startServer } from "../harness.mjs";

const TOKEN = "test-token";

async function fakeCore() {
  const changed = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end();
      const url = new URL(req.url, "http://x");
      const json = (o) => (res.writeHead(200, { "content-type": "application/json" }), res.end(JSON.stringify(o)));
      if (url.pathname === SCENE_CHANGED_PATH) {
        changed.push(JSON.parse(body || "{}").room);
        return void res.writeHead(204).end();
      }
      if (url.pathname === "/internal/venue") {
        return json({
          protocol: 1,
          venue: { name: "Test Bar", theme: { colors: { background: "#101528", surface: "#1d2546", text: "#eef1ff", primary: "#f2b33d", accent: "#f2b33d" } } },
          game: { id: "bingo", displayName: "Bingo 🎱 Night", publicUrl: "https://play.example.net/bingo", theme: { colors: {} } },
          standalone: false,
          generatedAt: new Date().toISOString(),
        });
      }
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, changed, close: () => new Promise((r) => srv.close(r)) };
}

/** The scene's text items, joined, and the parsed document. */
async function scene(server, code) {
  const res = await fetch(`${server.url}/tv/${code}.json`);
  assert.equal(res.status, 200);
  const raw = await res.text();
  const doc = JSON.parse(raw);
  const check = checkScene(doc, raw);
  assert.deepEqual(check.errors, [], `checkScene errors: ${check.errors.join("; ")}`);
  assert.deepEqual(check.warnings, [], `checkScene warnings: ${check.warnings.join("; ")}`);
  const texts = (items) => items.filter((i) => i.type === "text" || i.type === "countdown").map((i) => i.text ?? `[${i.seconds}s]`);
  return { doc, res, slide: doc.slides[0], text: texts(doc.slides[0].items).join(" | "), overlay: texts(doc.overlay ?? []).join(" | ") };
}
const grids = (slide) => slide.items.filter((i) => i.type === "grid");

describe("TV scene on a box", () => {
  let server, core;
  before(async () => {
    core = await fakeCore();
    server = await startServer({ BG_GAME_ID: "bingo", BG_CORE_URL: core.url, BG_GAME_TOKEN: TOKEN });
  });
  after(async () => {
    await server.stop();
    await core.close();
  });

  test("lobby, calling, a claim and a winner each make a valid scene", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    const ann = await server.client();
    await ann.ok("joinRoom", { code, role: "player", name: "Ann 🎉" });

    // Lobby: "Game 1", an unlit board, the join box, captions box, level-1 text board.
    let s = await scene(server, code);
    assert.match(s.text, /Bingo Night/, "the venue's name, emoji taken out");
    assert.match(s.text, /Game 1 {2}· {2}Starting soon/);
    assert.match(s.text, new RegExp(code));
    assert.match(s.text, /play\.example\.net\/bingo/);
    assert.deepEqual(s.doc.captions, { x: 160, y: 930, w: 1600, h: 100 });
    assert.equal(grids(s.slide).length, 1, "the board is one grid");
    assert.equal(grids(s.slide)[0].cells.length, 80);
    assert.ok(s.doc.slides.every((x) => x.overlay === false), "level 2 hides the text board");
    assert.match(s.overlay, /^B {4}- \|/, "level 1: nothing called yet");
    assert.equal(s.doc.slides.length, 12, "Any Line: one slide per variant");
    assert.ok(s.slide.items.some((i) => i.type === "image" && /__bargames\/qr\.png/.test(i.url)), "the box draws the QR");

    // Calling: the ball, recent balls, the count, called cells lit, and the text board lists them.
    await host.ok("startGame");
    for (let i = 0; i < 6; i++) await host.ok("callNext");
    const v = await host.waitFor((st) => st.called.length === 6, "6 calls");
    const last = v.called.at(-1);
    s = await scene(server, code);
    assert.match(s.text, /6 \/ 75 called/);
    const balls = s.slide.items.filter((i) => i.type === "image" && /\/scene\/ball-/.test(i.url));
    assert.equal(balls.length, 6, "the current ball and 5 recent");
    assert.ok(balls.every((b) => b.url.startsWith("../scene/ball-")), "relative to the document, so the base path stays");
    const board = grids(s.slide)[0];
    const lit = board.cells.filter((c) => c && typeof c === "object" && c.bold && c.color === "#111111" && !"BINGO".includes(c.text));
    assert.equal(lit.length, 6, "6 lit cells");
    const outline = s.slide.items.find((i) => i.type === "rect" && i.border);
    assert.ok(outline, "the last call gets an outline box");
    assert.equal(outline.color, "#00000000", "see-through, so a level-1 TV draws nothing");
    for (const n of v.called) assert.match(s.overlay, new RegExp(`\\b${n}\\b`));

    // A claim (every ball called first, so Ann's card has a line): the takeover, no text board.
    for (let i = 0; i < 80; i++) if ((await host.emit("callNext")).ok === false) break;
    assert.equal((await ann.ok("claimBingo")).valid, true);
    await host.waitFor((st) => st.claims.some((c) => c.status === "pending"), "claim");
    s = await scene(server, code);
    assert.match(s.text, /BINGO! \| Ann \| The host is checking the card/);
    const rows = s.doc.overlay.filter((i) => i.type === "text");
    assert.equal(rows.length, 5, "level 1: the winner's card as 5 rows of text (its grid is skipped there)");
    assert.match(rows[2].text, /\*/, "the free square");
    const card = grids(s.slide).find((g) => g.rows === 5 && g.cols === 5);
    assert.ok(card, "the winner's card as a grid");
    assert.equal(card.cells.length, 25);

    // Confirmed: "Won on call N" for a while.
    const pending = (await host.waitFor((st) => st.claims.some((c) => c.status === "pending"), "claim")).claims.find((c) => c.status === "pending");
    await host.ok("resolveClaim", { claimId: pending.id, confirm: true });
    await host.waitFor((st) => st.claims.some((c) => c.status === "confirmed"), "winner");
    s = await scene(server, code);
    assert.match(s.text, /Won on call \d+/);
    await host.ok("closeRoom");

    // A closed room: a valid "closed" scene, not an error.
    s = await scene(server, code);
    assert.match(s.text, /This room has closed/);
  });

  test("ETag: unchanged scene answers 304; the box is told only when the picture changes", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    await host.ok("updateSettings", { autoCall: false });
    const first = await fetch(`${server.url}/tv/${code}.json`);
    const tag = first.headers.get("etag");
    assert.ok(tag);
    const again = await fetch(`${server.url}/tv/${code}.json`, { headers: { "if-none-match": tag } });
    assert.equal(again.status, 304);

    const p = await server.client();
    await p.ok("joinRoom", { code, role: "player", name: "Pat" });
    await host.ok("startGame");
    await new Promise((r) => setTimeout(r, 300));
    const before = core.changed.filter((c) => c === code).length;
    // A daub changes nothing on the TV: no refetch.
    await host.ok("callNext");
    await new Promise((r) => setTimeout(r, 300));
    const afterCall = core.changed.filter((c) => c === code).length;
    assert.equal(afterCall, before + 1, "a call: one refetch");
    const st = await p.waitFor((s) => s.called.length === 1, "call");
    const card = st.myCards[0];
    const i = card.cells.findIndex((n) => n === st.called[0]);
    if (i >= 0) await p.emit("daub", { cardId: card.id, index: i });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(core.changed.filter((c) => c === code).length, afterCall, "a daub: none");
    await host.ok("closeRoom");
  });

  test("every theme and display option still makes a valid scene", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    await host.ok("startGame");
    await host.ok("callNext");
    for (const theme of ["midnight", "daylight", "hall", "neon", "ocean", "sunset", "contrast"]) {
      for (const [showJoin, showRecent] of [[true, true], [false, false]]) {
        await host.ok("setDisplay", { theme, showJoin, showRecent });
        const s = await scene(server, code);
        assert.equal(s.slide.items.some((i) => i.type === "image" && /qr\.png/.test(i.url)), showJoin, `${theme} join box`);
      }
    }
    // Two Lines wins 66 ways: 12 slides, spread over all of them, about 100 KB.
    await host.ok("setPattern", { patternId: "two-lines" });
    const r = await fetch(`${server.url}/tv/${code}.json`);
    const raw = await r.text();
    const doc = JSON.parse(raw);
    assert.equal(doc.slides.length, 12);
    assert.ok(raw.length < 130 * 1024, `${Math.round(raw.length / 1024)} KB`);
    assert.deepEqual(checkScene(doc, raw).errors, []);
    await host.ok("closeRoom");
  });
});

describe("no scene off a box", () => {
  let server;
  before(async () => (server = await startServer()));
  after(async () => server.stop());
  test("GET /tv/<code>.json is the page, not a scene", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    const res = await fetch(`${server.url}/tv/${code}.json`);
    assert.notEqual(res.headers.get("content-type")?.split(";")[0], "application/json");
    await host.ok("closeRoom");
  });
});
