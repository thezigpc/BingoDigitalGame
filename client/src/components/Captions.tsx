import { useEffect, useState } from "react";
import { watchCaptions } from "@bargames/sdk/client";

/** What the strip shows: the last finished line, the line in progress, and the venue's style. */
export interface CaptionText {
  last: string;
  partial: string;
  /** SDK 0.29.0: the venue's caption style (ALL CAPS, and small / medium / large). */
  caps: boolean;
  size: "small" | "medium" | "large";
}

/** Classes for the venue's caption style, on both `.tv` (the room it makes) and the strip. */
export const captionClasses = (t: CaptionText) =>
  [t.caps ? "cap-caps" : "", t.size !== "medium" ? `cap-${t.size}` : ""].filter(Boolean).join(" ");

/** Hide the strip when no update has come for this long (the box's own bar fades after 8 s too). */
const QUIET_MS = 8000;

/**
 * Live captions of the caller's mic (Bar Games box 0.40.0, SDK 0.28.0, manifest
 * `"captions": { "place": true }`). While this watches, the box draws no caption bar over
 * the page and Bingo places the words itself, under the board. Only on a box (`on`): off a
 * box and on phones nothing ever arrives, and the page is left exactly as it was.
 * Never log the caption text.
 */
export function useCaptions(on: boolean): CaptionText | null {
  const [text, setText] = useState<CaptionText | null>(null);
  useEffect(() => {
    if (!on) return;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const stop = watchCaptions((f) => {
      clearTimeout(quiet);
      const last = f.lines.at(-1)?.trim() ?? "";
      const partial = f.partial?.trim() ?? "";
      if (f.clear || (!last && !partial)) return setText(null);
      const size = f.style?.size === "small" || f.style?.size === "large" ? f.style.size : "medium";
      setText({ last, partial, caps: f.style?.caps === true, size });
      quiet = setTimeout(() => setText(null), QUIET_MS);
    });
    return () => {
      clearTimeout(quiet);
      stop();
      setText(null);
    };
  }, [on]);
  return text;
}

/**
 * The caption strip under the board. `.captions-on` on the room shrinks `.tv` by its height
 * (`--bingo-caption`), so it never covers the board or the called numbers.
 */
export function CaptionStrip({ text }: { text: CaptionText }) {
  return (
    <div className={`caption-strip ${captionClasses(text)}`} role="status" aria-live="polite">
      <p>
        {text.last}
        {text.last && text.partial ? " " : ""}
        {text.partial && <span className="caption-partial">{text.partial}</span>}
      </p>
    </div>
  );
}
