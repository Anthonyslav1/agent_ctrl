import { useEffect, useState } from "react";
import type { TransitionEvent } from "react";

export type PresenceState = "open" | "closed";

/**
 * Keeps a surface mounted while it travels out, so it leaves along the path it
 * arrived on. The surface mounts in its closed pose, moves to open on the next
 * painted frame, and unmounts when its own closing transition ends. Reopening
 * during the exit flips the state at once, so the CSS transition turns round
 * from wherever the surface currently is.
 */
export function usePresence(open: boolean, fallbackMs = 700) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);

  useEffect(() => {
    if (open) {
      if (mounted) {
        setShown(true);
        return;
      }
      setMounted(true);
      let second = 0;
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => setShown(true));
      });
      return () => {
        cancelAnimationFrame(first);
        cancelAnimationFrame(second);
      };
    }
    setShown(false);
    // Covers the case where no transition runs and transitionend never fires.
    const timer = window.setTimeout(() => setMounted(false), fallbackMs);
    return () => window.clearTimeout(timer);
    // `mounted` is read as it was when `open` changed; it must not retrigger this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, fallbackMs]);

  const state: PresenceState = open && shown ? "open" : "closed";
  const onTransitionEnd = (event: TransitionEvent<HTMLElement>) => {
    if (!open && event.target === event.currentTarget) setMounted(false);
  };

  return { mounted: open || mounted, state, onTransitionEnd };
}
