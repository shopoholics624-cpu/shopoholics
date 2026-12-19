"use client";

import { useEffect } from "react";

const CLICKED_CLASS = "btn-is-clicked";
const BUTTON_SELECTOR =
  'button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"]';

/**
 * Adds a brief tactile press class on pointer/keyboard activation so even rapid taps
 * on mobile or quick clicks reliably display visual click feedback on every button.
 */
export function ButtonClickFeedback() {
  useEffect(() => {
    const timers = new WeakMap<HTMLElement, number>();

    const triggerClickEffect = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return;
      const el = target.closest(BUTTON_SELECTOR);
      if (!(el instanceof HTMLElement)) return;
      if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") return;

      const existingTimer = timers.get(el);
      if (existingTimer) {
        window.clearTimeout(existingTimer);
      }

      el.classList.add(CLICKED_CLASS);
      const timerId = window.setTimeout(() => {
        el.classList.remove(CLICKED_CLASS);
        timers.delete(el);
      }, 150);

      timers.set(el, timerId);
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      triggerClickEffect(e.target);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        triggerClickEffect(e.target);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown, { passive: true });
    document.addEventListener("keydown", handleKeyDown, { passive: true });

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  return null;
}
