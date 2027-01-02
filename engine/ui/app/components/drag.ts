// Only a short-lived, in-document pointer gesture. No data is exported to
// another window, the clipboard or the operating system.
interface Target {
  readonly scope: string;
  readonly accepts: (id: string) => boolean;
  readonly assign: (id: string) => void;
  readonly label?: string | undefined;
}
const targets = new WeakMap<Element, Target>();
let cancelActive: (() => void) | undefined;
let closeActivePicker: (() => void) | undefined;

export function dropTarget(
  scope: string,
  accepts: Target["accepts"],
  assign: Target["assign"],
  label?: string,
) {
  return {
    "data-drop-zone": scope,
    ref: (node: Element | null) => {
      if (node) targets.set(node, { scope, accepts, assign, label });
    },
  };
}

function describeDropNode(node: Element, target: Target): string {
  if (target.label && target.label.trim().length > 0) return target.label.trim();
  const aria = node.getAttribute("aria-label") ?? node.getAttribute("title");
  if (aria && aria.trim().length > 0) return aria.trim();
  const text = node.textContent?.replace(/\s+/g, " ").trim();
  return text && text.length > 0 ? text.slice(0, 64) : "Target";
}

function collectReadyTargetsAtPoint(
  scope: string,
  id: string,
  x: number,
  y: number,
  marked: Set<Element>,
): Element[] {
  const hits: Element[] =
    typeof document.elementsFromPoint === "function"
      ? document.elementsFromPoint(x, y)
      : (() => {
          const single = document.elementFromPoint(x, y);
          return single ? [single] : [];
        })();

  const readyNodes: Element[] = [];
  for (const node of document.querySelectorAll("[data-drop-zone]")) {
    const target = targets.get(node);
    if (target?.scope !== scope) continue;
    const ready = target.accepts(id);
    node.classList.toggle("sp-drop-ready", ready);
    marked.add(node);
    if (ready) readyNodes.push(node);
  }

  // Order overlapping ready targets by top-most hit index from elementsFromPoint.
  const matched: { node: Element; order: number }[] = [];
  for (const node of readyNodes) {
    const hitIdx = hits.findIndex((el) => node === el || node.contains(el));
    if (hitIdx !== -1) {
      matched.push({ node, order: hitIdx });
    }
  }
  matched.sort((a, b) => a.order - b.order);
  return matched.map((m) => m.node);
}

function openDisambiguationPicker(
  candidates: readonly { readonly node: Element; readonly target: Target }[],
  id: string,
  x: number,
  y: number,
  source: Element,
) {
  closeActivePicker?.();
  const picker = document.createElement("div");
  picker.className = "sp-drag-picker";
  picker.setAttribute("role", "menu");
  picker.setAttribute("aria-label", "Choose drop target");
  picker.setAttribute("data-testid", "drag-disambiguation-picker");
  picker.style.position = "fixed";
  picker.style.zIndex = "9999";

  const controller = new AbortController();
  const buttons: HTMLButtonElement[] = [];

  function restoreFocus(el: Element) {
    if (el.isConnected && "focus" in el && typeof (el as HTMLElement).focus === "function") {
      (el as HTMLElement).focus({ preventScroll: true });
    }
  }

  function close(shouldRestoreSource: boolean) {
    controller.abort();
    closeActivePicker = undefined;
    picker.remove();
    if (shouldRestoreSource) restoreFocus(source);
  }
  closeActivePicker = () => close(false);

  candidates.forEach(({ node, target }, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    btn.className = "sp-btn-xs sp-drag-picker-item";
    btn.textContent = describeDropNode(node, target);
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      close(false);
      if (target.accepts(id)) target.assign(id);
      restoreFocus(node.isConnected ? node : source);
    });
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        buttons[(idx + 1) % buttons.length]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        buttons[0]?.focus();
      } else if (e.key === "End") {
        e.preventDefault();
        buttons[buttons.length - 1]?.focus();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    });
    buttons.push(btn);
    picker.append(btn);
  });

  document.body.append(picker);
  const rect = picker.getBoundingClientRect();
  const maxLeft = Math.max(4, innerWidth - (rect.width || 200) - 8);
  const maxTop = Math.max(4, innerHeight - (rect.height || 120) - 8);
  picker.style.left = `${Math.max(4, Math.min(x + 8, maxLeft))}px`;
  picker.style.top = `${Math.max(4, Math.min(y + 8, maxTop))}px`;

  window.addEventListener(
    "pointerdown",
    (e) => {
      if (!picker.contains(e.target as Node | null)) close(true);
    },
    { capture: true, signal: controller.signal },
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close(true);
    },
    { capture: true, signal: controller.signal },
  );
  buttons[0]?.focus({ preventScroll: true });
}

export function dragSource(scope: string, id: string, label: string, enabled = true, onStart?: () => void) {
  return {
    "data-drag-piece": enabled ? scope : undefined,
    draggable: false,
    onPointerDown(event: PointerEvent) {
      if (!enabled || !event.isPrimary || event.button !== 0 || event.defaultPrevented) return;
      const source = event.currentTarget as Element;
      if ((event.target as Element).closest("[data-drag-piece]") !== source) return;
      cancelActive?.();
      closeActivePicker?.();
      const { pointerId, clientX, clientY } = event;
      const listeners = new AbortController();
      const options = { capture: true, signal: listeners.signal };
      let badge: HTMLElement | null = null;
      let x = clientX, y = clientY, frame = 0;
      let over: Element[] = [];
      const marked = new Set<Element>();

      function refresh() {
        if (!badge || !source.isConnected || source.getAttribute("data-drag-piece") !== scope) {
          cancel();
          return;
        }
        over = collectReadyTargetsAtPoint(scope, id, x, y, marked);
        const topOver = over[0] ?? null;
        for (const node of marked) node.classList.toggle("sp-drop-over", node === topOver);
        badge.dataset["ready"] = String(over.length > 0);
        badge.dataset["ambiguous"] = String(over.length > 1);
        badge.style.left = Math.max(4, Math.min(x + 14, innerWidth - badge.offsetWidth - 6)) + "px";
        badge.style.top = Math.max(4, y - badge.offsetHeight - 8) + "px";
        const hit = document.elementFromPoint(x, y);
        for (let parent = hit?.parentElement; parent; parent = parent.parentElement) {
          if (parent.scrollHeight <= parent.clientHeight || !/auto|scroll/.test(getComputedStyle(parent).overflowY)) continue;
          const { top, bottom } = parent.getBoundingClientRect();
          const speed = y < top + 30 ? -9 : y > bottom - 30 ? 9 : 0;
          if (speed) parent.scrollTop += speed;
          break;
        }
      }
      function animate() {
        refresh();
        if (badge) frame = requestAnimationFrame(animate);
      }
      function cancel(restoreFocus = false) {
        listeners.abort();
        cancelActive = undefined;
        cancelAnimationFrame(frame);
        if (badge) {
          badge.remove();
          badge = null;
          source.classList.remove("sp-drag-source");
          document.body.classList.remove("sp-dragging");
          for (const node of marked) node.classList.remove("sp-drop-ready", "sp-drop-over");
          // A pointer release can also synthesize a click on the source or its ancestor.
          const swallow = (e: MouseEvent) => {
            if (e.detail > 0) { e.preventDefault(); e.stopImmediatePropagation(); }
          };
          window.addEventListener("click", swallow, true);
          setTimeout(() => window.removeEventListener("click", swallow, true), 0);
        }
        if (restoreFocus && source.isConnected && "focus" in source && typeof (source as HTMLElement).focus === "function") {
          (source as HTMLElement).focus({ preventScroll: true });
        }
      }
      cancelActive = () => cancel(false);
      window.addEventListener("pointermove", e => {
        if (e.pointerId !== pointerId) return;
        x = e.clientX;
        y = e.clientY;
        if (badge) return;
        if (Math.hypot(x - clientX, y - clientY) < 6) return;
        badge = document.createElement("div");
        badge.className = "sp-drag-badge";
        badge.textContent = label;
        badge.setAttribute("aria-hidden", "true");
        document.body.append(badge);
        document.body.classList.add("sp-dragging");
        source.classList.add("sp-drag-source");
        try {
          source.setPointerCapture(pointerId);
        } catch {
          // Some synthetic or touch-cancelled pointer streams reject capture.
        }
        onStart?.();
        animate();
      }, options);
      window.addEventListener("pointerup", e => {
        if (e.pointerId !== pointerId) return;
        if (!badge) { cancel(); return; }
        x = e.clientX;
        y = e.clientY;
        refresh();
        const candidates = over
          .map((node) => {
            const target = targets.get(node);
            return target && target.scope === scope && target.accepts(id)
              ? { node, target }
              : null;
          })
          .filter((entry): entry is { node: Element; target: Target } => entry !== null);
        cancel();
        if (candidates.length === 1) {
          candidates[0]!.target.assign(id);
        } else if (candidates.length > 1) {
          openDisambiguationPicker(candidates, id, x, y, source);
        }
      }, options);
      window.addEventListener("pointercancel", () => cancel(false), options);
      window.addEventListener("blur", () => cancel(false), { signal: listeners.signal });
      window.addEventListener("keydown", e => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopImmediatePropagation();
        cancel(true);
      }, options);
    },
  };
}
