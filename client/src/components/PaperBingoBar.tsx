import { useState, type FormEvent } from "react";
import type { RoomView } from "@bingo/shared";
import type { Act } from "../pages/RoomPage";

/**
 * Paper cards with the BINGO! button on (settings.paperBingo): a bar under a phone viewer's
 * board. A press records who and when and holds the game; the host checks the paper card. A
 * phone that joined before the host turned the button on types its name here first. The bar
 * keeps one height (.paper-bingo makes room for it), so the board never jumps.
 */
export function PaperBingoBar({ view, act }: { view: RoomView; act: Act }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const playing = view.phase === "playing";
  const mine = view.claims.filter((c) => c.playerId === view.you.id);
  const pending = mine.some((c) => c.status === "pending");
  const won = mine.some((c) => c.status === "confirmed");
  const last = mine[mine.length - 1];
  const turnedDown = !pending && last?.status === "dismissed";
  const needsName = !view.you.name;

  const press = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || pending || (needsName && !name.trim())) return;
    setBusy(true);
    await act("claimBingo", needsName ? { name: name.trim() } : undefined);
    navigator.vibrate?.(40);
    setBusy(false);
  };

  let status: string | null = null;
  if (won) status = `🏆 You won game ${view.gameNumber}!`;
  else if (pending) status = "BINGO! The host is checking your card…";
  else if (turnedDown) status = last?.reason ? `Not accepted: ${last.reason}` : "The host didn't accept that one. Keep playing!";
  else if (!playing) status = `The BINGO! button opens when game ${view.gameNumber} starts.`;

  return (
    <form className="paper-bingo-bar" onSubmit={press}>
      {status && <p className={`paper-bingo-status${won || pending ? " win" : ""}`}>{status}</p>}
      {playing && !won && !pending && (
        <div className="paper-bingo-row">
          {needsName && (
            <input
              value={name}
              onChange={(e) => setName(e.target.value.slice(0, 24))}
              placeholder="Your name"
              maxLength={24}
              autoComplete="nickname"
              aria-label="Your name, so the host knows who called BINGO"
            />
          )}
          <button className="btn btn-bingo" disabled={busy || (needsName && !name.trim())}>
            BINGO!
          </button>
        </div>
      )}
    </form>
  );
}
