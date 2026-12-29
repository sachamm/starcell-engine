import type { SoloStorageLike } from "../view-model/solo-controller.js";

/**
 * Browser-safe storage accessor kept outside `App.tsx` so `App.tsx` never
 * touches `window.localStorage` directly (R3-P2-3).
 */
export type BrowserStorageLike = SoloStorageLike & {
  removeItem?(key: string): void;
};

export function getSafeLocalStorage(): BrowserStorageLike | null {
  try {
    if (typeof window === "undefined") {
      return null;
    }
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}
