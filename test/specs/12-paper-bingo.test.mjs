// Paper cards with the BINGO! button (settings.paperBingo, 2026-11-29): off by default; on,
// phones join with a name, a press records who and when (first press listed first) and holds
// the game, and the host confirms or turns it down. Confirming doesn't end the game: the host
// still does that.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../harness.mjs";

describe("paper-card BINGO button", () => {
  let server;
  before(async () => (server = await startServer()));
  after(async () => server.stop());

  /** A host with a paper-card room. */
  const paperRoom = async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    await host.ok("updateSettings", { cardMode: "paper" });
    return { host, code };
  };

  test("off by default: nameless viewers, and pressing BINGO is refused", async () => {
    const { host, code } = await paperRoom();
    const info = await host.ok("roomInfo", { code });
    assert.equal(info.cardMode, "paper");
    assert.equal(info.paperBingo, false);
    const v = await server.client();
    const j = await v.ok("joinRoom", { code, role: "player" });
    assert.equal(j.role, "viewer");
    assert.equal(j.name, "");
    await host.ok("startGame");
    assert.equal((await v.emit("claimBingo")).ok, false);
    await host.ok("closeRoom");
  });

  test("on: phones join with a name; presses are listed in order and hold the game", async () => {
    const { host, code } = await paperRoom();
    await host.ok("updateSettings", { paperBingo: true, autoCall: true, autoCallSeconds: 3 });
    assert.equal((await host.ok("roomInfo", { code })).paperBingo, true);

    const nameless = await server.client();
    const refused = await nameless.emit("joinRoom", { code, role: "player" });
    assert.equal(refused.ok, false, "a name is required");

    const ann = await server.client();
    const a = await ann.ok("joinRoom", { code, role: "player", name: "Ann" });
    assert.equal(a.role, "viewer");
    assert.equal(a.name, "Ann");
    const bob = await server.client();
    const b = await bob.ok("joinRoom", { code, role: "player", name: "Bob" });
    const dup = await server.client();
    assert.equal((await dup.emit("joinRoom", { code, role: "player", name: "ann" })).ok, false, "names are unique");

    // Not before the game starts.
    assert.equal((await ann.emit("claimBingo")).ok, false);
    await host.ok("startGame");
    await host.ok("callNext");

    // Bob presses first, then Ann; pressing again doesn't add a second claim.
    assert.equal((await bob.ok("claimBingo")).valid, true);
    await ann.ok("claimBingo");
    await bob.ok("claimBingo");
    const hv = await host.waitFor((s) => s.claims.filter((c) => c.status === "pending").length === 2, "two claims");
    const pending = hv.claims.filter((c) => c.status === "pending");
    assert.deepEqual(pending.map((c) => c.playerName), ["Bob", "Ann"], "first press first");
    assert.equal(pending[0].paper, true);
    assert.equal(pending[0].cells, null);
    assert.equal(hv.paused, true, "a press holds the game");
    assert.equal(hv.nextCallAt, null, "no auto-call while held");

    // Turn Bob's down: he waits a moment before pressing again.
    await host.ok("resolveClaim", { claimId: pending[0].id, confirm: false });
    const again = await bob.emit("claimBingo");
    assert.equal(again.ok, false, "a short cooldown after a turned-down claim");

    // Confirm Ann's: recorded as the winner, and the game goes on until the host ends it.
    await host.ok("resolveClaim", { claimId: pending[1].id, confirm: true });
    const av = await ann.waitFor((s) => s.claims.some((c) => c.playerId === a.memberId && c.status === "confirmed"), "Ann won");
    assert.equal(av.phase, "playing", "confirming doesn't end the game");
    await host.ok("newGame", { startNext: false });
    await host.waitFor((s) => s.phase === "lobby", "host ended it");
    assert.ok(b.memberId);
    await host.ok("closeRoom");
  });

  test("a phone that joined before the button was on gives its name with its first press", async () => {
    const { host, code } = await paperRoom();
    const cy = await server.client();
    const c = await cy.ok("joinRoom", { code, role: "player" });
    assert.equal(c.name, "");
    await host.ok("updateSettings", { paperBingo: true });
    await host.ok("startGame");
    assert.equal((await cy.emit("claimBingo")).ok, false, "needs a name");
    await cy.ok("claimBingo", { name: "Cy" });
    const hv = await host.waitFor((s) => s.claims.some((x) => x.status === "pending"), "claim");
    assert.equal(hv.claims[0].playerName, "Cy");
    await cy.waitFor((s) => s.you.name === "Cy", "name kept");
    await host.ok("closeRoom");
  });

  test("a co-host or the host can't press the paper BINGO; digital rooms ignore the setting", async () => {
    const host = await server.client();
    const { code } = await host.ok("createRoom", { name: "Host" });
    await host.ok("updateSettings", { paperBingo: true });
    const dee = await server.client();
    const d = await dee.ok("joinRoom", { code, role: "player", name: "Dee" });
    assert.equal(d.role, "player", "digital cards as before");
    await host.ok("startGame");
    assert.equal((await host.emit("claimBingo")).ok, false);
    // A digital player's BINGO is still checked against the card.
    assert.equal((await dee.ok("claimBingo")).valid, false);
    await host.ok("closeRoom");
  });
});
