// Bar Games box only (box 0.42.0, SDK 0.29.0): the host's "Captions on the TVs" switch. On,
// live captions of the caller's mic go to the TVs showing this room; the box ends that when
// the room ends. The server makes the box calls; off a box it answers available: false and
// this renders nothing, so standalone never shows it.

import { isOnBox } from "@bargames/sdk/client";
import { useEffect, useState } from "react";
import type { CaptionsState } from "@bingo/shared";
import { call } from "../socket";
import { useVenue } from "../useVenue";

/** How often the open host screen re-reads which TVs get captions (they change as TVs are cast). */
const REFRESH_MS = 15000;

export function CaptionsPanel() {
  const onBox = isOnBox(useVenue());
  const [state, setState] = useState<CaptionsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!onBox) return;
    let live = true;
    const read = () =>
      call<{ captions: CaptionsState }>("captionsState")
        .then((r) => live && setState(r.captions))
        .catch(() => {});
    void read();
    const t = setInterval(read, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [onBox]);

  if (!onBox || !state?.available) return null;

  const toggle = async (on: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const { captions } = await call<{ captions: CaptionsState }>("setCaptions", { on });
      setState(captions);
      setMessage(captions.message ?? null);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };

  const status = !state.on
    ? "Off: the TVs showing this room don't show captions (unless the venue turned them on)."
    : state.tvs === 0
      ? "On, but this room isn't on a TV yet."
      : !state.active
        ? `On for ${state.tvs === 1 ? "1 TV" : `${state.tvs} TVs`}, but no captioning app is running.`
        : `On: captions show on ${state.tvs === 1 ? "1 TV" : `${state.tvs} TVs`}.`;

  return (
    <section className="panel">
      <h2>Captions</h2>
      <div className="setting">
        <label className="switch">
          <input type="checkbox" checked={state.on} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
          Captions on the TVs
        </label>
      </div>
      <p className="muted small" role="status">
        {status}
      </p>
      {message && <p className="error small">{message}</p>}
    </section>
  );
}
