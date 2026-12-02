// "Captions on the TVs" (box 0.42.0, SDK 0.29.0, Bingo 0.12.0): the host asks the box to
// send live captions to the TVs showing their room. Host only, box only; off a box the
// switch is hidden (available: false) and nothing is called.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer } from "../harness.mjs";

const TOKEN = "test-token";

/** A box core that keeps one followed room, like box 0.42.0. */
async function fakeCore() {
  const calls = [];
  let following = null;
  let refuse = false;
  let available; // undefined: an older box that leaves it out
  const tvsFor = (room) => (room === "CAST" ? ["bar"] : following === room ? ["bar", "patio"] : []);
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end();
      const url = new URL(req.url, "http://x");
      const json = (code, o) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(o)));
      const target = (room) => ({
        ...(following ? { following: { gameId: "bingo", room: following, since: "2026-12-01T00:00:00Z" } } : {}),
        mine: following === room,
        tvs: following ? tvsFor(following) : [],
        active: false,
        ...(available === undefined ? {} : { available }),
      });
      if (url.pathname === "/internal/captions/follow") {
        const b = JSON.parse(body);
        calls.push(b);
        if (refuse) return json(403, { ok: false, error: "Captions aren't allowed for Bingo." });
        if (b.on) following = b.room;
        else if (following === b.room) following = null;
        return json(200, target(b.room));
      }
      if (url.pathname === "/internal/captions/target") return json(200, target(url.searchParams.get("room")));
      if (url.pathname === "/internal/venue") {
        return json(200, { protocol: 1, venue: { name: "Test Bar" }, game: { id: "bingo", displayName: "Bingo" }, standalone: false, generatedAt: new Date().toISOString() });
      }
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    calls,
    refuse: (v) => (refuse = v),
    available: (v) => (available = v),
    close: () => new Promise((r) => srv.close(r)),
  };
}

describe("captions on the TVs (box)", () => {
  let server, core;
  before(async () => {
    core = await fakeCore();
    server = await startServer({ BG_GAME_ID: "bingo", BG_CORE_URL: core.url, BG_GAME_TOKEN: TOKEN });
  });
  after(async () => {
    await server.stop();
    await core.close();
  });

  test("the host turns captions on and off; the switch shows mine", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    let { captions } = await host.ok("captionsState");
    assert.deepEqual(captions, { available: true, on: false, active: false, tvs: 0, ready: true }, "missing available: ready");
    ({ captions } = await host.ok("setCaptions", { on: true }));
    assert.equal(captions.on, true);
    assert.equal(captions.tvs, 2);
    assert.deepEqual(core.calls.at(-1), { room: code, on: true });
    ({ captions } = await host.ok("captionsState"));
    assert.equal(captions.on, true);

    // Another room's host takes them (the newest wins): this room's switch reads off.
    const other = await server.client();
    const o = await other.ok("createRoom", { name: "Other" });
    await other.ok("setCaptions", { on: true });
    assert.equal((await host.ok("captionsState")).captions.on, false);
    assert.equal((await other.ok("captionsState")).captions.on, true);
    await other.ok("setCaptions", { on: false });
    assert.deepEqual(core.calls.at(-1), { room: o.code, on: false });

    // The box says no: the switch stays as it was, with the box's words.
    core.refuse(true);
    ({ captions } = await host.ok("setCaptions", { on: true }));
    assert.equal(captions.on, false);
    assert.match(captions.message ?? "", /aren't allowed/);
    core.refuse(false);

    // The box can't caption now (SDK 0.29.3): ready false, and the follow state is kept.
    await host.ok("setCaptions", { on: true });
    core.available(false);
    ({ captions } = await host.ok("captionsState"));
    assert.equal(captions.ready, false);
    assert.equal(captions.on, true, "follow state kept");
    core.available(true);
    assert.equal((await host.ok("captionsState")).captions.ready, true);
    core.available(undefined);

    // Closing the room doesn't unfollow (the box does that on room_closed).
    await host.ok("setCaptions", { on: true });
    const n = core.calls.length;
    await host.ok("closeRoom");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(core.calls.length, n, "no unfollow on close");
  });

  test("only the host may toggle captions", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    const p = await server.client();
    await p.ok("joinRoom", { code, role: "player", name: "Pat" });
    const n = core.calls.length;
    assert.equal((await p.emit("setCaptions", { on: true })).ok, false);
    assert.equal((await p.emit("captionsState")).ok, false);
    assert.equal(core.calls.length, n);
    await host.ok("closeRoom");
  });
});

describe("captions off a box", () => {
  let server;
  before(async () => (server = await startServer()));
  after(async () => server.stop());

  test("no switch: available false, and turning it on does nothing", async () => {
    const host = await server.client();
    await host.ok("createRoom", { name: "Host" });
    const off = { available: false, on: false, active: false, tvs: 0, ready: false };
    assert.deepEqual((await host.ok("captionsState")).captions, off);
    assert.deepEqual((await host.ok("setCaptions", { on: true })).captions, off);
    await host.ok("closeRoom");
  });
});
