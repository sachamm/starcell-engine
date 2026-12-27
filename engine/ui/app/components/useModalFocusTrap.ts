import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/**
 * Shared accessible modal keyboard controller:
 * - Moves focus into the dialog on open
 * - Traps Tab / Shift+Tab strictly within dialog focusables
 * - Closes on Escape
 * - Restores focus to `returnFocusEl` on close (open -> closed transition)
 */
export function useModalFocusTrap(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  returnFocusEl: HTMLElement | null,
): void {
  const wasOpenRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    if (!open) {
      if (wasOpenRef.current && returnFocusEl !== null) {
        returnFocusEl.focus();
      }
      wasOpenRef.current = false;
      return;
    }

    wasOpenRef.current = true;
    const container = containerRef.current;
    if (container === null) {
      return;
    }

    const getFocusables = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.getClientRects().length > 0 || el.offsetParent !== null,
      );

    const initialFocusables = getFocusables();
    (initialFocusables[0] ?? container).focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") {
        return;
      }
      const list = getFocusables();
      if (list.length === 0) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const idx = active !== null ? list.indexOf(active) : -1;
      e.preventDefault();
      if (e.shiftKey) {
        const prevIdx = idx <= 0 ? list.length - 1 : idx - 1;
        list[prevIdx]?.focus();
      } else {
        const nextIdx = idx < 0 || idx >= list.length - 1 ? 0 : idx + 1;
        list[nextIdx]?.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, containerRef, onClose, returnFocusEl]);
}
