// Venue members (SDK 0.22–0.25, Bingo 0.10.0): a phone whose browser is a checked-in member
// joins as that member ("Playing as Ann"), keeps its seat across devices, can opt out ("Not
// you?"), and a confirmed win is reported to the box with the member's id. Off a box nothing
// changes (the standalone specs cover that).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { io } from "socket.io-client";
import { startServer } from "../harness.mjs";

const TOKEN = "test-token";
const ANN = "a1b2c3d4e5f60718";
const BOB = "0f1e2d3c4b5a6978";
const MEMBERS = {
  [ANN]: { memberId: ANN, displayName: "Ann", checkedInRecently: true },
  [BOB]: { memberId: BOB, displayName: "Bob", checkedInRecently: true },
};

/** A box core: the venue, members by id, and the results Bingo reports. */
async function fakeCore() {
  const results = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end();
      const url = new URL(req.url, "http://x");
      const json = (code, o) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(o)));
      if (url.pathname === "/internal/members/public") {
        const m = MEMBERS[url.searchParams.get("id")];
        return m ? json(200, m) : json(404, { ok: false });
      }
      if (url.pathname === "/internal/results") {
        results.push(JSON.parse(body));
        return void res.writeHead(204).end();
      }
      if (url.pathname === "/internal/venue") {
        return json(200, { protocol: 1, venue: { name: "Test Bar" }, game: { id: "bingo", displayName: "Bingo" }, standalone: false, generatedAt: new Date().toISOString() });
      }
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, results, close: () => new Promise((r) => srv.close(r)) };
}

/** A socket that arrives through the box's gateway, as this member (or nobody). */
async function asMember(url, memberId) {
  const headers = { "x-bargames-via": "1", ...(memberId ? { "x-bargames-member": memberId } : {}) };
  const socket = io(url, { transports: ["websocket"], reconnection: false, forceNew: true, extraHeaders: headers });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
  });
  const c = {
    socket,
    state: null,
    emit: (event, ...args) => new Promise((r) => socket.emit(event, ...args, r)),
    async ok(event, ...args) {
      const res = await c.emit(event, ...args);
      if (!res?.ok) throw new Error(`${event} failed: ${res?.error}`);
      return res;
    },
  };
  socket.on("state", (s) => (c.state = s));
  return c;
}

describe("venue members on a box", () => {
  let server, core;
  const socks = [];
  const member = async (id) => {
    const c = await asMember(server.url, id);
    socks.push(c.socket);
    return c;
  };
  before(async () => {
    core = await fakeCore();
    server = await startServer({ BG_GAME_ID: "bingo", BG_CORE_URL: core.url, BG_GAME_TOKEN: TOKEN });
  });
  after(async () => {
    for (const s of socks) s.close();
    await server.stop();
    await core.close();
  });

  test("whoAmI gives the display name only; nobody for a non-member", async () => {
    const ann = await member(ANN);
    const r = await ann.ok("whoAmI");
    assert.deepEqual(r.member, { displayName: "Ann" }, "no member id goes to the browser");
    const anon = await member(undefined);
    assert.equal((await anon.ok("whoAmI")).member, null);
    const stranger = await member("ffffffffffffffff");
    assert.equal((await stranger.ok("whoAmI")).member, null, "a member the box doesn't know");
  });

  test("a member joins as themselves, keeps the seat on another device, and a win is reported", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    const ann = await member(ANN);
    const a = await ann.ok("joinRoom", { code, role: "player" });
    assert.equal(a.name, "Ann", "no name typed: the member's display name");

    // Same member on a second device: the same seat (and cards), not a second player.
    const ann2 = await member(ANN);
    const a2 = await ann2.ok("joinRoom", { code, role: "player" });
    assert.equal(a2.memberId, a.memberId);

    // A typed "Bob" doesn't stop member Bob joining: he gets a unique name.
    const typed = await server.client();
    await typed.ok("joinRoom", { code, role: "player", name: "Bob" });
    const bob = await member(BOB);
    assert.equal((await bob.ok("joinRoom", { code, role: "player" })).name, "Bob 2");

    // "Not you?": a member's phone can play under a typed name instead.
    const other = await member(ANN);
    const o = await other.ok("joinRoom", { code, role: "player", name: "Cy", asMember: false });
    assert.equal(o.name, "Cy");
    assert.notEqual(o.memberId, a.memberId);

    // Host's claims: confirm a win for Ann → reported with her member id; Cy's without one.
    await host.ok("updateSettings", { cardMode: "digital" });
    await host.ok("startGame");
    // Every ball called: any card has a line, so Ann's BINGO is valid.
    for (let i = 0; i < 80; i++) if ((await host.emit("callNext")).ok === false) break;
    assert.equal((await ann.ok("claimBingo")).valid, true);
    const hs = await host.waitFor((s) => s.claims.some((x) => x.status === "pending" && x.playerName === "Ann"), "Ann's claim");
    const pending = hs.claims.find((x) => x.status === "pending" && x.playerName === "Ann");
    await host.ok("resolveClaim", { claimId: pending.id, confirm: true });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !core.results.length) await new Promise((r) => setTimeout(r, 25));
    assert.equal(core.results.length, 1, "one result reported");
    assert.deepEqual(core.results[0].results, [{ player: { name: "Ann", memberId: ANN }, place: 1 }]);
    assert.equal(core.results[0].roomCode, code);
    await host.ok("closeRoom");
  });

  test("a reconnect as someone else drops the member link; the seat keeps its name", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    await host.ok("updateSettings", { cardMode: "paper", paperBingo: true });
    const ann = await member(ANN);
    const a = await ann.ok("joinRoom", { code, role: "player" });
    assert.equal(a.role, "viewer");
    assert.equal(a.name, "Ann", "paper BINGO: the member's name, nothing typed");
    // The same seat token from a browser that isn't member Ann any more.
    const later = await member(undefined);
    assert.equal((await later.ok("resume", { code, token: a.token })).name, "Ann");
    await host.ok("startGame");
    await later.ok("claimBingo");
    const hs = await host.waitFor((s) => s.claims.some((x) => x.status === "pending"), "paper claim");
    const hv = hs.claims.find((x) => x.status === "pending");
    const before = core.results.length;
    await host.ok("resolveClaim", { claimId: hv.id, confirm: true });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && core.results.length === before) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(core.results.at(-1).results, [{ player: { name: "Ann" }, place: 1 }], "no member id after the link dropped");
    await host.ok("closeRoom");
  });
});
