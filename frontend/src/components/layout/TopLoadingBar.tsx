import React, { useEffect, useState } from 'react';
import { useReducedMotion } from 'framer-motion';
import { useInFlightRequests } from '../../services/netActivity';

/** Requests faster than this never show the bar (no flicker from quick reads and background polls). */
const SHOW_AFTER_MS = 400;
/** Once shown, the bar stays at least this long so it never blinks. */
const MIN_VISIBLE_MS = 300;

/**
 * Thin bar along the header's bottom edge while API requests are slow (phase 4 of docs/plan/HEADER.md).
 * Indeterminate sweep; with reduced motion a still, softly coloured bar.
 */
const TopLoadingBar: React.FC<{ label: string }> = ({ label }) => {
  const busy = useInFlightRequests() > 0;
  const reduceMotion = useReducedMotion();
  const [visible, setVisible] = useState(false);
  const [shownAt, setShownAt] = useState(0);

  useEffect(() => {
    if (busy && !visible) {
      const t = setTimeout(() => { setVisible(true); setShownAt(Date.now()); }, SHOW_AFTER_MS);
      return () => clearTimeout(t);
    }
    if (!busy && visible) {
      const t = setTimeout(() => setVisible(false), Math.max(0, MIN_VISIBLE_MS - (Date.now() - shownAt)));
      return () => clearTimeout(t);
    }
    return undefined;
  }, [busy, visible, shownAt]);

  if (!visible) return null;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-busy="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-wa-teal/10"
    >
      {reduceMotion
        ? <div className="h-full w-full bg-wa-teal/50" />
        : <div className="h-full w-1/3 bg-gradient-to-r from-transparent via-wa-teal to-transparent animate-[topbar_1.1s_ease-in-out_infinite]" />}
    </div>
  );
};

export default TopLoadingBar;
