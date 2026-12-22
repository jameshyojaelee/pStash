import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button",
  'input:not([type="hidden"])',
  "select",
  "textarea",
  "[tabindex]",
  '[contenteditable="true"]',
].join(", ");

function isTabStop(el: HTMLElement): boolean {
  return (
    (!el.hasAttribute("tabindex") || el.tabIndex >= 0) &&
    !el.matches(':disabled, [disabled], [aria-hidden="true"]') &&
    !el.closest("[inert]") &&
    el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility === "visible"
  );
}

function getFocusBounds(container: HTMLElement) {
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  // Only the ends of the tab sequence need visibility checks.
  let first = 0;
  let last = candidates.length - 1;
  while (first <= last && !isTabStop(candidates[first])) first++;
  if (first > last) return null;
  while (last > first && !isTabStop(candidates[last])) last--;
  return { first: candidates[first], last: candidates[last] };
}

export interface UseModalFocusTrapOptions {
  /** Optional element inside the modal to focus first instead of the first tabbable control. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Whether Escape closes the modal (defaults to true). */
  closeOnEscape?: boolean;
  /** A nested dialog temporarily owns focus. Keep the outer dialog's return target. */
  paused?: boolean;
}

/**
 * WCAG 2.4.3 / 4.1.2 modal focus manager:
 * - Captures `document.activeElement` before opening
 * - Moves focus into the dialog (initialFocusRef or first focusable descendant)
 * - Traps `Tab` and `Shift+Tab` inside `containerRef`
 * - Calls `onClose()` on `Escape`
 * - Restores focus to the triggering element on close/unmount
 */
export function useModalFocusTrap(
  isOpen: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  options: UseModalFocusTrapOptions = {},
): void {
  const { initialFocusRef, closeOnEscape = true } = options;
  const pausedRef = useRef(options.paused);
  pausedRef.current = options.paused;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen || typeof document === "undefined") return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // Focus inside dialog on next frame so newly mounted inputs/buttons exist,
    // without stealing focus if the user already focused a control inside the dialog.
    const focusTimer = window.setTimeout(() => {
      const container = containerRef.current;
      if (!container || pausedRef.current) return;
      const active = document.activeElement;
      if (active && container.contains(active) && active !== container) {
        return;
      }
      const target =
        initialFocusRef?.current ??
        getFocusBounds(container)?.first ??
        container;
      if (target && typeof target.focus === "function") {
        target.focus({ preventScroll: true });
      }
    }, 10);

    const handleKeyDown = (e: KeyboardEvent) => {
      const container = containerRef.current;
      if (!container || pausedRef.current) return;

      if (closeOnEscape && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (e.key !== "Tab") return;

      const bounds = getFocusBounds(container);
      if (!bounds) {
        e.preventDefault();
        container.focus();
        return;
      }

      const { first, last } = bounds;
      const active = document.activeElement;
      const boundary = e.shiftKey ? first : last;

      // Clicking the heading can focus the dialog itself, outside its tab sequence.
      if (active === container || active === boundary || !container.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", handleKeyDown, true);
      if (previouslyFocused && document.contains(previouslyFocused)) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [isOpen, containerRef, initialFocusRef, closeOnEscape]);
}
