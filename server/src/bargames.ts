// The game's single connection to a Bar Games box (see BARGAMES.md).
//
// Off a box (no BG_CORE_URL / BG_GAME_TOKEN env) every call here is a no-op and
// the game behaves exactly as before: that's guaranteed by the SDK.

import { wireBarGames } from "@bargames/gamekit/bargames";
import { AudioUnavailable, createBarGames, type CaptionTarget, type CommandResult } from "@bargames/sdk/server";
import type { IncomingMessage } from "node:http";
import { DEFAULT_GAME_NAME, type CaptionsState } from "@bingo/shared";
import { createVenueRoom, type Rooms } from "./rooms/registry.js";
import { cohostPath, hostPath, type Room } from "./rooms/Room.js";

export const bg = createBarGames({
  gameId: "bingo",
  defaultName: process.env.GAME_NAME || DEFAULT_GAME_NAME,
});

/** True when running on a box. Guards anything box-only. */
export const onBox = bg.connected;

/**
 * Real player IP for rate limits and logs. Off a box it returns exactly what
 * the old `cf-connecting-ip ?? socket address` expression did.
 */
export const clientIp = (req: IncomingMessage): string => bg.clientIp(req);

/** A venue member behind a connection (SDK 0.22+; the gateway's headers, WebSocket upgrade too). */
export interface Me {
  memberId: string;
  displayName: string;
}

/**
 * Who's playing: the checked-in venue member behind this socket's handshake, if any. Off a
 * box, for a visitor who isn't a member, or if the lookup fails: undefined, and the join form
 * asks for a name as before. Read once per connection (a reconnect is a new handshake).
 */
export async function whoAmI(req: IncomingMessage): Promise<Me | undefined> {
  if (!onBox) return undefined;
  try {
    const m = await bg.member(req);
    return m ? { memberId: m.memberId, displayName: m.displayName.trim().slice(0, 24) || "Member" } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A confirmed win, for the box's leaderboard (SDK 0.25.0). memberId counts it for a venue
 * member; the box drops it for anyone it doesn't know. Box only; never blocks the game.
 */
export function reportWin(roomCode: string, name: string, memberId?: string): void {
  if (!onBox) return;
  void bg
    .reportResults({ roomCode, results: [{ player: { name, ...(memberId ? { memberId } : {}) }, place: 1 }] })
    .catch(() => undefined);
}

/** Display name: the venue's rename on a box, otherwise the game's own GAME_NAME logic. */
export async function displayName(fallback: string): Promise<string> {
  return onBox ? (await bg.venue()).game.displayName : fallback;
}

/** TV ids and PIN from a host's cast request, bounded. Bad input: no ids. */
function castArgs(req: unknown): { ids: string[]; pin?: string } {
  const r = (req ?? {}) as { ids?: unknown; pin?: unknown };
  const ids = Array.isArray(r.ids)
    ? r.ids.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 200).slice(0, 50)
    : [];
  const pin = typeof r.pin === "string" && r.pin ? r.pin.slice(0, 32) : undefined;
  return { ids, pin };
}

/**
 * Casting from the host screen (step 6b). Callers check the room's host first.
 * Off a box the SDK answers enabled: false / ok: false without any network call.
 */
export const tvs = {
  list: () => bg.displays(),
  cast: (room: Room, req: unknown) => {
    const { ids, pin } = castArgs(req);
    return ids.length ? bg.cast(room.code, ids, { pin }) : Promise.resolve({ ok: false, message: "Pick a TV first." });
  },
  stop: (req: unknown) => {
    const { ids, pin } = castArgs(req);
    return ids.length ? bg.stopCast(ids, { pin }) : Promise.resolve({ ok: false, message: "Pick a TV first." });
  },
};

const NO_CAPTIONS: CaptionsState = { available: false, on: false, active: false, tvs: 0, ready: false };
const captionsOf = (t: CaptionTarget): CaptionsState => ({
  available: true,
  on: t.mine === true,
  active: t.active,
  tvs: t.tvs.length,
  ready: t.available !== false,
});

/**
 * Live captions of the caller's mic on the TVs showing a room (SDK 0.29.0, manifest
 * captions.follow): the host's "Captions on the TVs" switch. Callers check the room's host
 * first. Off a box (AudioUnavailable) the switch is hidden. Never unfollow when a room ends:
 * the box does that on room_closed.
 */
export const captions = {
  state: async (room: Room): Promise<CaptionsState> => {
    if (!onBox) return NO_CAPTIONS;
    try {
      return captionsOf(await bg.captions.target(room.code));
    } catch {
      // AudioUnavailable, or a box that doesn't do this: no switch.
      return NO_CAPTIONS;
    }
  },
  set: async (room: Room, on: boolean): Promise<CaptionsState> => {
    if (!onBox) return NO_CAPTIONS;
    try {
      return captionsOf(await (on ? bg.captions.follow(room.code) : bg.captions.unfollow(room.code)));
    } catch (err) {
      if (err instanceof AudioUnavailable) return NO_CAPTIONS;
      const now = await captions.state(room);
      return { ...now, message: err instanceof Error && err.message ? err.message.slice(0, 200) : "The box said no." };
    }
  },
};

/** Same text the host's own "Close room" sends to everyone in the room. */
export const HOST_CLOSE_REASON = "The host ended this room.";

/**
 * Level 3, through the game kit's wireBarGames: status (every room's overview), the
 * room_created / room_closed / players_changed events, "end", create_room and the claim
 * commands. Each command runs the same Room method the host's socket intent does, then
 * broadcasts, exactly like the socket `on(...)` wrapper. Refusals come back as
 * { ok: false, message } with the game's own text.
 */
export function registerBarGames(rooms: Rooms): void {
  /** fn returns a refusal message, or runs the host's Room method and returns nothing. */
  const asHost =
    (fn: (room: Room) => string | void) =>
    (room: Room): CommandResult => {
      const refused = fn(room);
      if (refused) return { ok: false, message: refused };
      room.broadcast();
      return { ok: true };
    };
  const NOT_PLAYING = "No game is being played in this room.";

  wireBarGames(bg, rooms, {
    // The box starts a room for its TVs (iPad: "Put a game on the TVs > New room").
    // No host phone: the commands drive it, and hostUrl opens the empty host seat on
    // the staff iPad. Opening /join/{code}?as=table casts it.
    // firstJoinerHosts (SDK 0.7.0, the TVs page's "Show on this TV"): nobody hosts yet, and
    // the first phone to join from the TV's QR code takes the host seat.
    createVenueRoom: ({ kind, title, firstJoinerHosts }) => {
      const { room, hostToken } = createVenueRoom(rooms, kind ?? "venue", title, firstJoinerHosts === true); // GameError("ROOM_FULL") at the cap
      room.broadcast();
      return { room, hostUrl: hostPath(room, hostToken) };
    },
    commands: {
      start: asHost((room) => (room.phase !== "lobby" ? "The game has already started." : room.startGame())),
      pause: asHost((room) =>
        room.phase !== "playing" ? NOT_PLAYING : room.paused ? "The game is already paused." : room.setPaused(true),
      ),
      resume: asHost((room) =>
        room.phase !== "playing" ? NOT_PLAYING : !room.paused ? "The game isn't paused." : room.setPaused(false),
      ),
      // The host's "New game": ends the current game, then deals and starts the next one.
      next_round: asHost((room) => (room.phase !== "playing" ? NOT_PLAYING : room.newGame(true))),
    },
    // Staff confirm or turn down a BINGO from the iPad: the host's Confirm winner /
    // Dismiss buttons. The kit picks the oldest waiting claim when no claimId is given.
    claims: {
      confirm: (room, id) => asHost((r) => r.resolveClaim(id, true))(room),
      reject: (room, id, reason) => asHost((r) => r.resolveClaim(id, false, reason))(room),
    },
    // Bingo's own words when staff act on a claim that isn't waiting.
    claimMessages: {
      none: "No BINGO claim is waiting in this room.",
      gone: "That BINGO claim isn't waiting any more: it was already confirmed or turned down (the host's phone may have got there first), or it wasn't a valid BINGO.",
    },
    // SDK 0.14.0 / kit 0.8.0, hosting from the box: host_link (staff take over; the old
    // host's phone stays on as a co-host), cohost_link (a single-use, expiring invite) and
    // remove_cohost. Same Room methods as the host's own buttons, then a broadcast.
    seats: {
      of: (room) => room.seats,
      hostPath,
      cohostPath,
      onTakeover: (room, previous) => {
        room.takeOver(previous);
        room.broadcast();
      },
      onCohostRemoved: (room, memberId) => {
        room.demoteCohost(memberId);
        room.broadcast();
      },
    },
    // "end" closes the room like the host's own Close room, with the same message and cause.
    endReason: HOST_CLOSE_REASON,
    endCause: "host",
  });
}
