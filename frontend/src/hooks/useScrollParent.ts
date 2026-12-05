import { useLayoutEffect, useState } from 'react';

/**
 * The nearest ancestor of `el` that scrolls vertically (overflow-y auto/scroll), for virtual lists that live
 * inside a page that scrolls (react-virtuoso `customScrollParent`). Pass the element from a callback ref
 * (useState setter) so this runs once it is mounted. Undefined until then.
 */
export function useScrollParent(el: HTMLElement | null) {
  const [parent, setParent] = useState<HTMLElement | undefined>(undefined);

  useLayoutEffect(() => {
    if (!el) return;
    // Look again on resize: a layout can switch which ancestor scrolls (e.g. lg:overflow-hidden)
    const find = () => {
      let node = el.parentElement;
      while (node) {
        const { overflowY } = getComputedStyle(node);
        if (overflowY === 'auto' || overflowY === 'scroll') break;
        node = node.parentElement;
      }
      const next = node ?? document.documentElement;
      setParent((prev) => (prev === next ? prev : next));
    };
    find();
    window.addEventListener('resize', find);
    return () => window.removeEventListener('resize', find);
  }, [el]);

  return parent;
}
