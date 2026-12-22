/**
 * Touch & Apple Pencil Gesture Controller for pStash interactive 2D canvases.
 *
 * Implements Open Science Infra Studio Contract (Section 5) canvas ergonomics:
 * - Active pointer tracking across mouse, touch, and Apple Pencil (`pen`).
 * - Apple Pencil palm rejection: concurrent `touch` pointers are suppressed while
 *   any `pen` pointer is active (and remain suppressed until lifted so resting a
 *   palm never triggers stray taps, drags, or selection clears).
 * - 2-finger pinch-zoom & pan with incremental scale factor, canvas-relative
 *   midpoint, and midpoint pan delta (cancels any single-pointer drag & long-press).
 * - 500ms touch long-press -> context menu with 10px movement tolerance, click
 *   suppression on subsequent `pointerup`, and best-effort OSI iOS haptic feedback.
 *
 * Zero runtime dependencies; 100% SSR-safe.
 */

import type React from "react";

export interface ActivePointer {
  x: number;
  y: number;
  clientX: number;
  clientY: number;
  pointerType: string;
}

export interface PointerSample {
  pointerId: number;
  pointerType: string;
  /** Canvas-relative X in CSS pixels. */
  x: number;
  /** Canvas-relative Y in CSS pixels. */
  y: number;
  clientX: number;
  clientY: number;
}

export interface PinchGestureDelta {
  /** Incremental scale factor since the previous frame (`newDist / prevDist`). */
  scaleFactor: number;
  /** Current pinch midpoint X in canvas-relative CSS pixels. */
  midX: number;
  /** Current pinch midpoint Y in canvas-relative CSS pixels. */
  midY: number;
  /** Incremental midpoint pan delta X since the previous move. */
  dx: number;
  /** Incremental midpoint pan delta Y since the previous move. */
  dy: number;
  /** Current distance between the two touch points in CSS pixels. */
  distance: number;
}

export interface LongPressEvent {
  pointerId: number;
  /** Canvas-relative X in CSS pixels. */
  x: number;
  /** Canvas-relative Y in CSS pixels. */
  y: number;
  clientX: number;
  clientY: number;
}

export interface TouchGestureResult {
  /**
   * When `true`, the gesture controller handled or suppressed this event and the
   * canvas's single-pointer drag/click/selection logic MUST skip it.
   */
  consumed: boolean;
  /** `true` while a 2-finger pinch/pan gesture is active. */
  isPinching: boolean;
  /** `true` when this touch pointer was suppressed by Apple Pencil palm rejection. */
  isPalmRejected: boolean;
  /** `true` when a 500ms long-press has fired for this touch interaction. */
  longPressTriggered: boolean;
}

export interface TouchGestureCallbacks {
  onPinchStart?: (midX: number, midY: number) => void;
  onPinchMove?: (delta: PinchGestureDelta) => void;
  onPinchEnd?: () => void;
  onLongPress?: (event: LongPressEvent) => void;
  /** Optional predicate checked before arming the 500ms long-press timer. */
  canLongPress?: () => boolean;
  /**
   * Called when a 2-finger pinch starts, a long-press fires, or an Apple Pencil
   * takes over from a palm touch — canvases should silently abort any in-progress
   * single-pointer drag without committing a stray selection.
   */
  onCancelSinglePointer?: () => void;
}

export interface TouchGestureOptions {
  /** Hold duration in milliseconds before firing long-press (default: 500). */
  longPressMs?: number;
  /** Maximum Euclidean drift in CSS pixels before cancelling long-press (default: 10). */
  longPressMoveTolerancePx?: number;
  /** Trigger best-effort OSI iOS medium haptic on long-press (default: true). */
  hapticOnLongPress?: boolean;
}

export type OsiHapticStyle =
  | "light"
  | "medium"
  | "heavy"
  | "selection"
  | "success"
  | "warning";

const NOT_CONSUMED: TouchGestureResult = {
  consumed: false,
  isPinching: false,
  isPalmRejected: false,
  longPressTriggered: false,
};

/**
 * Best-effort silent haptic trigger via the Open Science Infra iOS host bridge.
 * Safe no-op in desktop browsers, standalone desktop Tauri, SSR, and unit tests.
 */
export function triggerOsiHaptic(style: OsiHapticStyle = "medium"): void {
  if (typeof window === "undefined") return;
  try {
    const win = window as unknown as {
      __OSI_HOST__?: unknown;
      __TAURI_INTERNALS__?: {
        invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
      };
      __TAURI__?: {
        core?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      };
    };
    if (!win.__OSI_HOST__) return;
    const invoke = win.__TAURI_INTERNALS__?.invoke ?? win.__TAURI__?.core?.invoke;
    if (typeof invoke === "function") {
      Promise.resolve(invoke("plugin:osi-platform|trigger_haptic", { style })).catch(() => {});
    }
  } catch {
    // Best-effort silent haptic — never throw.
  }
}

/**
 * Builds a React.MouseEvent-compatible synthetic contextmenu event for invoking
 * existing `onContextMenuCanvas` handlers from a 500ms touch long-press.
 */
export function createSyntheticContextMenuEvent(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number
): React.MouseEvent<HTMLCanvasElement> {
  const nativeEvent =
    typeof MouseEvent !== "undefined"
      ? new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
          button: 2,
          buttons: 2,
        })
      : ({
          clientX,
          clientY,
          button: 2,
          buttons: 2,
          preventDefault() {},
          stopPropagation() {},
        } as unknown as MouseEvent);

  let defaultPrevented = false;
  let propagationStopped = false;
  const scrollX = typeof window !== "undefined" ? window.scrollX : 0;
  const scrollY = typeof window !== "undefined" ? window.scrollY : 0;

  return {
    nativeEvent,
    currentTarget: canvas,
    target: canvas,
    bubbles: true,
    cancelable: true,
    defaultPrevented,
    eventPhase: 2,
    isTrusted: false,
    timeStamp: typeof performance !== "undefined" ? performance.now() : Date.now(),
    type: "contextmenu",
    altKey: false,
    button: 2,
    buttons: 2,
    clientX,
    clientY,
    ctrlKey: false,
    metaKey: false,
    movementX: 0,
    movementY: 0,
    pageX: clientX + scrollX,
    pageY: clientY + scrollY,
    relatedTarget: null,
    screenX: clientX,
    screenY: clientY,
    shiftKey: false,
    detail: 0,
    view: (typeof window !== "undefined"
      ? window
      : null) as unknown as React.MouseEvent<HTMLCanvasElement>["view"],
    getModifierState: () => false,
    preventDefault() {
      defaultPrevented = true;
      nativeEvent.preventDefault?.();
    },
    isDefaultPrevented() {
      return defaultPrevented;
    },
    stopPropagation() {
      propagationStopped = true;
      nativeEvent.stopPropagation?.();
    },
    isPropagationStopped() {
      return propagationStopped;
    },
    persist() {},
  } as React.MouseEvent<HTMLCanvasElement>;
}

/**
 * Stateful touch & Apple Pencil gesture controller designed to be stored in a
 * React `useRef` (zero re-renders) and disposed on unmount.
 */
export class TouchGestureController {
  private readonly activePointers = new Map<number, ActivePointer>();
  private readonly activePenIds = new Set<number>();
  private readonly rejectedTouchIds = new Set<number>();

  private pinching = false;
  private suppressSingleTouchUntilAllUp = false;
  private prevPinchDist = 0;
  private prevPinchMidX = 0;
  private prevPinchMidY = 0;

  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private longPressPointerId: number | null = null;
  private longPressStartX = 0;
  private longPressStartY = 0;
  private longPressTriggered = false;

  private readonly longPressMs: number;
  private readonly longPressMoveTolerancePx: number;
  private readonly hapticOnLongPress: boolean;
  private callbacks: TouchGestureCallbacks;

  constructor(callbacks: TouchGestureCallbacks = {}, options: TouchGestureOptions = {}) {
    this.callbacks = callbacks;
    this.longPressMs = options.longPressMs ?? 500;
    this.longPressMoveTolerancePx = options.longPressMoveTolerancePx ?? 10;
    this.hapticOnLongPress = options.hapticOnLongPress ?? true;
  }

  /** Update callbacks without recreating controller state. */
  setCallbacks(callbacks: TouchGestureCallbacks): void {
    this.callbacks = callbacks;
  }

  get isPinching(): boolean {
    return this.pinching;
  }

  get isPenActive(): boolean {
    return this.activePenIds.size > 0;
  }

  get isLongPressTriggered(): boolean {
    return this.longPressTriggered;
  }

  get activePointerCount(): number {
    return this.activePointers.size;
  }

  get activeTouchCount(): number {
    let count = 0;
    for (const ptr of this.activePointers.values()) {
      if (ptr.pointerType === "touch") count++;
    }
    return count;
  }

  getActivePointers(): ReadonlyMap<number, ActivePointer> {
    return this.activePointers;
  }

  handlePointerDown(sample: PointerSample): TouchGestureResult {
    const { pointerId, pointerType, x, y, clientX, clientY } = sample;

    // Desktop mouse events pass straight through with zero overhead.
    if (pointerType !== "touch" && pointerType !== "pen") {
      return NOT_CONSUMED;
    }

    // Apple Pencil down: takes priority and rejects any concurrent palm touches.
    if (pointerType === "pen") {
      this.activePenIds.add(pointerId);
      this.activePointers.set(pointerId, { x, y, clientX, clientY, pointerType });
      this.clearLongPressTimer();
      this.longPressTriggered = false;
      this.longPressPointerId = null;

      let rejectedAnyTouch = false;
      for (const [id, ptr] of Array.from(this.activePointers.entries())) {
        if (ptr.pointerType === "touch") {
          this.activePointers.delete(id);
          this.rejectedTouchIds.add(id);
          rejectedAnyTouch = true;
        }
      }

      if (this.pinching) {
        this.pinching = false;
        this.callbacks.onPinchEnd?.();
      }
      this.suppressSingleTouchUntilAllUp = false;

      if (rejectedAnyTouch) {
        this.callbacks.onCancelSinglePointer?.();
      }

      return NOT_CONSUMED;
    }

    // Touch down while an Apple Pencil is active -> palm rejection!
    if (this.activePenIds.size > 0) {
      this.rejectedTouchIds.add(pointerId);
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: true,
        longPressTriggered: false,
      };
    }

    // Track this touch pointer
    this.activePointers.set(pointerId, { x, y, clientX, clientY, pointerType });

    const touchPointers = this.getActiveTouchPointers();

    // Exactly 2 touch pointers -> enter 2-finger pinch-zoom & pan mode
    if (touchPointers.length === 2) {
      this.clearLongPressTimer();
      this.longPressTriggered = false;
      this.longPressPointerId = null;
      this.suppressSingleTouchUntilAllUp = true;

      const [p1, p2] = touchPointers;
      this.prevPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      this.prevPinchMidX = (p1.x + p2.x) / 2;
      this.prevPinchMidY = (p1.y + p2.y) / 2;

      if (!this.pinching) {
        this.pinching = true;
        this.callbacks.onCancelSinglePointer?.();
        this.callbacks.onPinchStart?.(this.prevPinchMidX, this.prevPinchMidY);
      }

      return {
        consumed: true,
        isPinching: true,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    // 3+ touch pointers -> remain consumed and cancel any pending long-press
    if (touchPointers.length > 2) {
      this.clearLongPressTimer();
      this.suppressSingleTouchUntilAllUp = true;
      return {
        consumed: true,
        isPinching: this.pinching,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    // Single touch pointer down
    if (this.suppressSingleTouchUntilAllUp) {
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    this.longPressTriggered = false;
    this.longPressPointerId = pointerId;
    this.longPressStartX = x;
    this.longPressStartY = y;
    this.armLongPressTimer(pointerId);

    return NOT_CONSUMED;
  }

  handlePointerMove(sample: PointerSample): TouchGestureResult {
    const { pointerId, pointerType, x, y, clientX, clientY } = sample;

    if (pointerType !== "touch" && pointerType !== "pen") {
      return NOT_CONSUMED;
    }

    if (pointerType === "pen") {
      // Only update active pointer map if pen is currently down (ignore iPadOS hover moves).
      if (this.activePenIds.has(pointerId)) {
        this.activePointers.set(pointerId, { x, y, clientX, clientY, pointerType });
      }
      return NOT_CONSUMED;
    }

    // Touch move while pen is active or pointer was previously rejected as palm
    if (this.activePenIds.size > 0 || this.rejectedTouchIds.has(pointerId)) {
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: true,
        longPressTriggered: false,
      };
    }

    if (this.activePointers.has(pointerId)) {
      this.activePointers.set(pointerId, { x, y, clientX, clientY, pointerType });
    }

    // Swallow jitter after long-press already fired
    if (this.longPressTriggered && this.longPressPointerId === pointerId) {
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: false,
        longPressTriggered: true,
      };
    }

    // Active 2-finger pinch-zoom & pan
    if (this.pinching) {
      const touchPointers = this.getActiveTouchPointers();
      if (touchPointers.length === 2) {
        const [p1, p2] = touchPointers;
        const newDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const scaleFactor =
          this.prevPinchDist > 1e-3 && newDist > 1e-3 ? newDist / this.prevPinchDist : 1;
        const dx = midX - this.prevPinchMidX;
        const dy = midY - this.prevPinchMidY;

        this.prevPinchDist = newDist;
        this.prevPinchMidX = midX;
        this.prevPinchMidY = midY;

        this.callbacks.onPinchMove?.({
          scaleFactor,
          midX,
          midY,
          dx,
          dy,
          distance: newDist,
        });
      }

      return {
        consumed: true,
        isPinching: true,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    if (this.suppressSingleTouchUntilAllUp) {
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    // Cancel pending 500ms long-press if finger drifted more than tolerance (10px)
    if (this.longPressTimer !== null && this.longPressPointerId === pointerId) {
      const dist = Math.hypot(x - this.longPressStartX, y - this.longPressStartY);
      if (dist > this.longPressMoveTolerancePx) {
        this.clearLongPressTimer();
      }
    }

    return NOT_CONSUMED;
  }

  handlePointerUp(
    sample: Pick<PointerSample, "pointerId" | "pointerType">
  ): TouchGestureResult {
    return this.finishPointer(sample);
  }

  handlePointerCancel(
    sample: Pick<PointerSample, "pointerId" | "pointerType">
  ): TouchGestureResult {
    return this.finishPointer(sample);
  }

  /** Resets all active gestures and timers (e.g. on window blur). */
  reset(): void {
    this.clearLongPressTimer();
    const wasPinching = this.pinching;
    this.activePointers.clear();
    this.activePenIds.clear();
    this.rejectedTouchIds.clear();
    this.pinching = false;
    this.suppressSingleTouchUntilAllUp = false;
    this.prevPinchDist = 0;
    this.prevPinchMidX = 0;
    this.prevPinchMidY = 0;
    this.longPressPointerId = null;
    this.longPressTriggered = false;
    if (wasPinching) {
      this.callbacks.onPinchEnd?.();
    }
  }

  /** Cleans up pending timers and pointer maps on component unmount. */
  dispose(): void {
    this.clearLongPressTimer();
    this.activePointers.clear();
    this.activePenIds.clear();
    this.rejectedTouchIds.clear();
    this.pinching = false;
    this.suppressSingleTouchUntilAllUp = false;
    this.longPressPointerId = null;
    this.longPressTriggered = false;
  }

  private finishPointer(
    sample: Pick<PointerSample, "pointerId" | "pointerType">
  ): TouchGestureResult {
    const { pointerId, pointerType } = sample;

    if (pointerType !== "touch" && pointerType !== "pen") {
      return NOT_CONSUMED;
    }

    if (pointerType === "pen") {
      this.activePenIds.delete(pointerId);
      this.activePointers.delete(pointerId);
      return NOT_CONSUMED;
    }

    // Palm-rejected touch lifting (even if pen lifted slightly earlier) -> swallow!
    if (this.rejectedTouchIds.delete(pointerId)) {
      this.activePointers.delete(pointerId);
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: true,
        longPressTriggered: false,
      };
    }

    if (this.activePenIds.size > 0) {
      this.activePointers.delete(pointerId);
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: true,
        longPressTriggered: false,
      };
    }

    this.activePointers.delete(pointerId);

    // If this pointer already triggered long-press, swallow its pointerup so no click fires!
    if (this.longPressPointerId === pointerId) {
      this.clearLongPressTimer();
      const wasTriggered = this.longPressTriggered;
      this.longPressPointerId = null;
      this.longPressTriggered = false;
      if (wasTriggered) {
        if (this.activeTouchCount === 0) {
          this.suppressSingleTouchUntilAllUp = false;
        }
        return {
          consumed: true,
          isPinching: false,
          isPalmRejected: false,
          longPressTriggered: true,
        };
      }
    }

    const remainingTouches = this.getActiveTouchPointers();

    // If a 3rd finger lifted back down to 2 touches, re-seed pinch anchor cleanly
    if (this.pinching && remainingTouches.length === 2) {
      const [p1, p2] = remainingTouches;
      this.prevPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      this.prevPinchMidX = (p1.x + p2.x) / 2;
      this.prevPinchMidY = (p1.y + p2.y) / 2;
      return {
        consumed: true,
        isPinching: true,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    // Transition out of 2-finger pinch when fewer than 2 touches remain
    if (this.pinching && remainingTouches.length < 2) {
      this.pinching = false;
      this.callbacks.onPinchEnd?.();
      if (remainingTouches.length === 0) {
        this.suppressSingleTouchUntilAllUp = false;
      }
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    // Keep swallowing remaining finger(s) from a pinch until all touches lift
    if (this.suppressSingleTouchUntilAllUp) {
      if (remainingTouches.length === 0) {
        this.suppressSingleTouchUntilAllUp = false;
      }
      return {
        consumed: true,
        isPinching: false,
        isPalmRejected: false,
        longPressTriggered: false,
      };
    }

    return NOT_CONSUMED;
  }

  private getActiveTouchPointers(): ActivePointer[] {
    const touches: ActivePointer[] = [];
    for (const ptr of this.activePointers.values()) {
      if (ptr.pointerType === "touch") {
        touches.push(ptr);
      }
    }
    return touches;
  }

  private armLongPressTimer(pointerId: number): void {
    this.clearLongPressTimer();
    if (!this.callbacks.onLongPress) return;
    if (this.callbacks.canLongPress && !this.callbacks.canLongPress()) return;

    this.longPressTimer = setTimeout(() => {
      this.longPressTimer = null;
      if (
        this.pinching ||
        this.activePenIds.size > 0 ||
        this.longPressPointerId !== pointerId
      ) {
        return;
      }
      const ptr = this.activePointers.get(pointerId);
      if (!ptr || ptr.pointerType !== "touch") return;

      this.longPressTriggered = true;
      this.callbacks.onCancelSinglePointer?.();

      if (this.hapticOnLongPress) {
        triggerOsiHaptic("medium");
      }

      this.callbacks.onLongPress?.({
        pointerId,
        x: ptr.x,
        y: ptr.y,
        clientX: ptr.clientX,
        clientY: ptr.clientY,
      });
    }, this.longPressMs);
  }

  private clearLongPressTimer(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }
}
