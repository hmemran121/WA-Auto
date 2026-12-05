import { useCallback, useRef, useState, type SetStateAction } from 'react';

/**
 * useState that is remembered in this browser (localStorage), for view preferences such as row density,
 * page size or a collapsed panel. `parse` turns the saved text back into a value and returns undefined for
 * anything it does not accept, so an old or edited value falls back to `initial`.
 */
export function usePersistentState<T>(
  key: string,
  initial: T,
  parse: (raw: string) => T | undefined = (raw) => JSON.parse(raw) as T,
) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) return initial;
      const parsed = parse(raw);
      return parsed === undefined ? initial : parsed;
    } catch {
      return initial;
    }
  });

  // Saved at once (not in an effect or a state updater), so a change made right before the component
  // closes is kept even though React never renders it again
  const latest = useRef(value);
  latest.current = value;
  const set = useCallback((next: SetStateAction<T>) => {
    const v = typeof next === 'function' ? (next as (p: T) => T)(latest.current) : next;
    latest.current = v;
    try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private mode: keep it for this visit */ }
    setValue(v);
  }, [key]);

  return [value, set] as const;
}

/** Accepts only one of the listed values (for enums and fixed choices). */
export const oneOf = <T,>(choices: readonly T[]) => (raw: string): T | undefined => {
  try {
    const v = JSON.parse(raw);
    return choices.includes(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

/** Accepts true/false only. */
export const asBoolean = oneOf([true, false] as const);
