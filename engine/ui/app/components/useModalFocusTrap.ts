import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function isElementFocusable(el: HTMLElement | SVGElement | null): el is HTMLElement | SVGElement {
  if (el === null || !el.isConnected) {
    return false;
  }
  if ("disabled" in el && (el as HTMLButtonElement).disabled) {
    return false;
  }
  return true;
}

/**
 * Shared accessible modal keyboard controller:
 * - Moves focus into the dialog strictly on the closed -> open transition
 * - Traps Tab / Shift+Tab strictly within dialog focusables
 * - Closes on Escape via ref (re-renders never hijack focus)
 * - Restores focus to `returnFocusEl` (or the previously active element) on close,
 *   falling back to `fallbackFocusEl` / action bar so focus never drops to `document.body`.
 */
export function useModalFocusTrap(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  returnFocusEl: HTMLElement | SVGElement | null,
  fallbackFocusEl: HTMLElement | null = null,
): void {
  const wasOpenRef = useRef<boolean>(false);
  const onCloseRef = useRef<() => void>(onClose);
  onCloseRef.current = onClose;
  const capturedOpenerRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        const returnTarget = isElementFocusable(returnFocusEl)
          ? returnFocusEl
          : isElementFocusable(capturedOpenerRef.current)
            ? capturedOpenerRef.current
            : fallbackFocusEl;
        if (returnTarget !== null) {
          returnTarget.focus();
        }
        if (
          document.activeElement === null ||
          document.activeElement === document.body
        ) {
          if (fallbackFocusEl !== null && fallbackFocusEl.isConnected) {
            fallbackFocusEl.focus();
          } else {
            const stableFallback = document.querySelector<HTMLElement>(
              'footer.sp-action-bar, main button:not([disabled]), header button:not([disabled])',
            );
            stableFallback?.focus();
          }
        }
        capturedOpenerRef.current = null;
      }
      wasOpenRef.current = false;
      return;
    }

    const container = containerRef.current;
    if (container === null) {
      return;
    }

    const getFocusables = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.getClientRects().length > 0 || el.offsetParent !== null,
      );

    if (!wasOpenRef.current) {
      capturedOpenerRef.current =
        document.activeElement instanceof HTMLElement && document.activeElement !== document.body
          ? document.activeElement
          : null;
      const initialFocusables = getFocusables();
      (initialFocusables[0] ?? container).focus();
      wasOpenRef.current = true;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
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
  }, [open, containerRef, returnFocusEl, fallbackFocusEl]);
}
