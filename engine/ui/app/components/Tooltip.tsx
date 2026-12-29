import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { TooltipContent } from "../../view-model/rules-glossary.js";

export interface TooltipProps {
  readonly content: TooltipContent | null | undefined;
  readonly enabled?: boolean;
  readonly children: ComponentChildren;
  readonly className?: string;
}

/**
 * Accessible hover + keyboard-focus tooltip with viewport clamping and Escape dismissal.
 * Respects global `enabled` toggle so power users can silence tooltips cleanly.
 */
export function Tooltip({
  content,
  enabled = true,
  children,
  className = "",
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ readonly left: number; readonly top: number }>({
    left: 12,
    top: 12,
  });
  const timerRef = useRef<number | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const tipId = useId();

  const clearTimer = () => {
    if (timerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const computePos = () => {
    if (typeof window === "undefined" || anchorRef.current === null) return;
    const rect = anchorRef.current.getBoundingClientRect();
    const cardW = cardRef.current?.offsetWidth ?? 280;
    const cardH = cardRef.current?.offsetHeight ?? 140;
    const margin = 8;
    let left = rect.left + rect.width / 2 - cardW / 2;
    left = Math.max(margin, Math.min(window.innerWidth - cardW - margin, left));
    let top = rect.bottom + 8;
    if (top + cardH > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - cardH - 8);
    }
    setPos({ left, top });
  };

  const showDelayed = () => {
    if (!enabled || content === null || content === undefined) return;
    clearTimer();
    if (typeof window === "undefined") {
      setOpen(true);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      setOpen(true);
      window.requestAnimationFrame(computePos);
    }, 150);
  };

  const showNow = () => {
    if (!enabled || content === null || content === undefined) return;
    clearTimer();
    setOpen(true);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(computePos);
    }
  };

  const hide = () => {
    clearTimer();
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        hide();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  useEffect(() => () => clearTimer(), []);

  if (!enabled || content === null || content === undefined) {
    return <span class={`sp-tip-anchor ${className}`}>{children}</span>;
  }

  return (
    <span
      ref={anchorRef}
      class={`sp-tip-anchor ${className}`}
      aria-describedby={open ? tipId : undefined}
      onMouseEnter={showDelayed}
      onMouseLeave={hide}
      onFocusIn={showNow}
      onFocusOut={hide}
    >
      {children}
      {open && (
        <div
          ref={cardRef}
          id={tipId}
          role="tooltip"
          class="sp-tooltip-card"
          style={`left:${pos.left}px;top:${pos.top}px;`}
        >
          <div class="sp-tooltip-header">
            <div>
              <strong class="sp-tooltip-title">{content.title}</strong>
              {content.subtitle !== undefined && (
                <div class="sp-tooltip-subtitle">{content.subtitle}</div>
              )}
            </div>
            {content.badge !== undefined && <span class="sp-pill">{content.badge}</span>}
          </div>
          <p class="sp-tooltip-body">{content.body}</p>
          {content.details !== undefined && content.details.length > 0 && (
            <ul class="sp-tooltip-details">
              {content.details.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          )}
          {content.hint !== undefined && (
            <div class="sp-tooltip-hint">
              <strong>Hint:</strong> {content.hint}
            </div>
          )}
        </div>
      )}
    </span>
  );
}
