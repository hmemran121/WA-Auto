import { useEffect, useState } from 'react';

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

  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep it for this visit */ }
  }, [key, value]);

  return [value, setValue] as const;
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
