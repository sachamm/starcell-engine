// Only a short-lived, in-document pointer gesture. No data is exported to
// another window, the clipboard or the operating system.
interface Target {
  readonly scope: string;
  readonly accepts: (id: string) => boolean;
  readonly assign: (id: string) => void;
}
const targets = new WeakMap<Element, Target>();
let cancelActive: (() => void) | undefined;

export function dropTarget(scope: string, accepts: Target["accepts"], assign: Target["assign"]) {
  return {
    "data-drop-zone": scope,
    ref: (node: Element | null) => {
      if (node) targets.set(node, { scope, accepts, assign });
    },
  };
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
      const { pointerId, clientX, clientY } = event;
      const listeners = new AbortController();
      const options = { capture: true, signal: listeners.signal };
      let badge: HTMLElement | null = null;
      let x = clientX, y = clientY, frame = 0;
      let over: Element | null = null;
      const marked = new Set<Element>();

      function refresh() {
        if (!badge || !source.isConnected || source.getAttribute("data-drag-piece") !== scope) {
          cancel();
          return;
        }
        const hit = document.elementFromPoint(x, y);
        over = null;
        for (const node of document.querySelectorAll("[data-drop-zone]")) {
          const target = targets.get(node);
          if (target?.scope !== scope) continue;
          const ready = target.accepts(id);
          node.classList.toggle("sp-drop-ready", ready);
          marked.add(node);
          if (ready && node.contains(hit)) over = node;
        }
        for (const node of marked) node.classList.toggle("sp-drop-over", node === over);
        badge.dataset["ready"] = String(!!over);
        badge.style.left = Math.max(4, Math.min(x + 14, innerWidth - badge.offsetWidth - 6)) + "px";
        badge.style.top = Math.max(4, y - badge.offsetHeight - 8) + "px";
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
      function cancel() {
        listeners.abort();
        cancelActive = undefined;
        cancelAnimationFrame(frame);
        if (!badge) return;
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
      cancelActive = cancel;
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
        const target = over && badge ? targets.get(over) : null;
        cancel();
        if (target?.scope === scope && target.accepts(id)) target.assign(id);
      }, options);
      window.addEventListener("pointercancel", cancel, options);
      window.addEventListener("blur", cancel, { signal: listeners.signal });
      window.addEventListener("keydown", e => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopImmediatePropagation();
        cancel();
      }, options);
    },
  };
}
