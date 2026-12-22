import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type PinchGestureDelta,
  TouchGestureController,
  createSyntheticContextMenuEvent,
  triggerOsiHaptic,
} from "./touch-gestures";

function ptr(
  pointerId: number,
  pointerType: string,
  x: number,
  y: number,
  clientX = x + 100,
  clientY = y + 50
) {
  return { pointerId, pointerType, x, y, clientX, clientY };
}

describe("TouchGestureController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("2-finger pinch-zoom & pan", () => {
    it("computes exact incremental scaleFactor, midpoint, and pan delta (dx, dy)", () => {
      const pinchStart = vi.fn();
      const pinchMoves: PinchGestureDelta[] = [];
      const pinchEnd = vi.fn();
      const cancelSingle = vi.fn();

      const ctrl = new TouchGestureController({
        onPinchStart: pinchStart,
        onPinchMove: (d) => pinchMoves.push(d),
        onPinchEnd: pinchEnd,
        onCancelSinglePointer: cancelSingle,
      });

      // Finger 1 down at (100, 100) — single touch passes through initially
      const d1 = ctrl.handlePointerDown(ptr(1, "touch", 100, 100));
      expect(d1.consumed).toBe(false);
      expect(ctrl.isPinching).toBe(false);

      // Finger 2 down at (200, 100) -> distance = 100, midpoint = (150, 100)
      const d2 = ctrl.handlePointerDown(ptr(2, "touch", 200, 100));
      expect(d2.consumed).toBe(true);
      expect(d2.isPinching).toBe(true);
      expect(ctrl.isPinching).toBe(true);
      expect(cancelSingle).toHaveBeenCalledTimes(1);
      expect(pinchStart).toHaveBeenCalledWith(150, 100);

      // Move Finger 2 to (300, 100) -> distance = 200 (2x zoom!), midpoint = (200, 100) (dx=+50, dy=0)
      const m1 = ctrl.handlePointerMove(ptr(2, "touch", 300, 100));
      expect(m1.consumed).toBe(true);
      expect(m1.isPinching).toBe(true);
      expect(pinchMoves).toHaveLength(1);
      expect(pinchMoves[0].scaleFactor).toBeCloseTo(2.0, 5);
      expect(pinchMoves[0].midX).toBeCloseTo(200, 5);
      expect(pinchMoves[0].midY).toBeCloseTo(100, 5);
      expect(pinchMoves[0].dx).toBeCloseTo(50, 5);
      expect(pinchMoves[0].dy).toBeCloseTo(0, 5);
      expect(pinchMoves[0].distance).toBeCloseTo(200, 5);

      // Pure 2-finger pan: move Finger 1 by (+10, +25) and Finger 2 by (+10, +25)
      ctrl.handlePointerMove(ptr(1, "touch", 110, 125));
      ctrl.handlePointerMove(ptr(2, "touch", 310, 125));
      const totalDx = pinchMoves[1].dx + pinchMoves[2].dx;
      const totalDy = pinchMoves[1].dy + pinchMoves[2].dy;
      const cumulativeScale = pinchMoves[1].scaleFactor * pinchMoves[2].scaleFactor;
      expect(totalDx).toBeCloseTo(10, 5);
      expect(totalDy).toBeCloseTo(25, 5);
      expect(cumulativeScale).toBeCloseTo(1.0, 5);
      expect(pinchMoves[2].midX).toBeCloseTo(210, 5);
      expect(pinchMoves[2].midY).toBeCloseTo(125, 5);

      // Lift Finger 2 -> exits pinch, stays consumed so Finger 1 doesn't trigger a stray click/drag
      const u2 = ctrl.handlePointerUp({ pointerId: 2, pointerType: "touch" });
      expect(u2.consumed).toBe(true);
      expect(u2.isPinching).toBe(false);
      expect(ctrl.isPinching).toBe(false);
      expect(pinchEnd).toHaveBeenCalledTimes(1);

      // Remaining Finger 1 move & lift are still suppressed until all touches lift
      expect(ctrl.handlePointerMove(ptr(1, "touch", 115, 130)).consumed).toBe(true);
      expect(ctrl.handlePointerUp({ pointerId: 1, pointerType: "touch" }).consumed).toBe(true);
      expect(ctrl.activeTouchCount).toBe(0);

      // Subsequent single-finger touch works normally again
      expect(ctrl.handlePointerDown(ptr(3, "touch", 50, 50)).consumed).toBe(false);
      ctrl.dispose();
    });

    it("handles a 3rd finger touching and lifting without a scale jump", () => {
      const pinchMoves: PinchGestureDelta[] = [];
      const ctrl = new TouchGestureController({
        onPinchMove: (d) => pinchMoves.push(d),
      });

      ctrl.handlePointerDown(ptr(1, "touch", 0, 0));
      ctrl.handlePointerDown(ptr(2, "touch", 100, 0));
      // 3rd finger lands
      expect(ctrl.handlePointerDown(ptr(3, "touch", 50, 50)).consumed).toBe(true);
      // Moves with 3 fingers don't emit erratic 2-finger pinch deltas
      ctrl.handlePointerMove(ptr(3, "touch", 60, 60));
      expect(pinchMoves).toHaveLength(0);

      // 3rd finger lifts -> re-seeds anchor cleanly from fingers 1 & 2
      expect(ctrl.handlePointerUp({ pointerId: 3, pointerType: "touch" }).consumed).toBe(true);
      ctrl.handlePointerMove(ptr(2, "touch", 150, 0));
      expect(pinchMoves).toHaveLength(1);
      expect(pinchMoves[0].scaleFactor).toBeCloseTo(1.5, 5);
      ctrl.dispose();
    });
  });

  describe("500ms long-press -> context menu", () => {
    it("fires after 500ms within 10px tolerance and suppresses subsequent pointerup click", () => {
      const onLongPress = vi.fn();
      const cancelSingle = vi.fn();
      const ctrl = new TouchGestureController(
        {
          onLongPress,
          onCancelSinglePointer: cancelSingle,
        },
        { hapticOnLongPress: false }
      );

      expect(ctrl.handlePointerDown(ptr(1, "touch", 120, 80, 220, 130)).consumed).toBe(false);

      // Small 5px jitter within 10px tolerance does NOT cancel long-press
      expect(ctrl.handlePointerMove(ptr(1, "touch", 123, 84, 223, 134)).consumed).toBe(false);

      vi.advanceTimersByTime(499);
      expect(onLongPress).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onLongPress).toHaveBeenCalledTimes(1);
      expect(onLongPress).toHaveBeenCalledWith({
        pointerId: 1,
        x: 123,
        y: 84,
        clientX: 223,
        clientY: 134,
      });
      expect(cancelSingle).toHaveBeenCalledTimes(1);
      expect(ctrl.isLongPressTriggered).toBe(true);

      // Subsequent move and pointerup are swallowed so no click/selection fires!
      const moveAfter = ctrl.handlePointerMove(ptr(1, "touch", 124, 85, 224, 135));
      expect(moveAfter.consumed).toBe(true);
      expect(moveAfter.longPressTriggered).toBe(true);

      const upAfter = ctrl.handlePointerUp({ pointerId: 1, pointerType: "touch" });
      expect(upAfter.consumed).toBe(true);
      expect(upAfter.longPressTriggered).toBe(true);
      expect(ctrl.isLongPressTriggered).toBe(false);
      ctrl.dispose();
    });

    it("cancels long-press if pointer drags more than 10px before 500ms", () => {
      const onLongPress = vi.fn();
      const ctrl = new TouchGestureController({ onLongPress }, { hapticOnLongPress: false });

      ctrl.handlePointerDown(ptr(1, "touch", 100, 100));
      // Euclidean distance = hypot(8, 7) = 10.63px > 10px
      ctrl.handlePointerMove(ptr(1, "touch", 108, 107));

      vi.advanceTimersByTime(600);
      expect(onLongPress).not.toHaveBeenCalled();
      expect(ctrl.handlePointerUp({ pointerId: 1, pointerType: "touch" }).consumed).toBe(false);
      ctrl.dispose();
    });

    it("cancels long-press if pointer lifts or cancels before 500ms", () => {
      const onLongPress = vi.fn();
      const ctrl = new TouchGestureController({ onLongPress }, { hapticOnLongPress: false });

      ctrl.handlePointerDown(ptr(1, "touch", 100, 100));
      vi.advanceTimersByTime(300);
      expect(ctrl.handlePointerUp({ pointerId: 1, pointerType: "touch" }).consumed).toBe(false);

      vi.advanceTimersByTime(300);
      expect(onLongPress).not.toHaveBeenCalled();

      // Also test pointercancel
      ctrl.handlePointerDown(ptr(2, "touch", 100, 100));
      vi.advanceTimersByTime(250);
      ctrl.handlePointerCancel({ pointerId: 2, pointerType: "touch" });
      vi.advanceTimersByTime(400);
      expect(onLongPress).not.toHaveBeenCalled();
      ctrl.dispose();
    });

    it("cancels long-press if a second finger touches down before 500ms", () => {
      const onLongPress = vi.fn();
      const ctrl = new TouchGestureController({ onLongPress }, { hapticOnLongPress: false });

      ctrl.handlePointerDown(ptr(1, "touch", 100, 100));
      vi.advanceTimersByTime(250);
      ctrl.handlePointerDown(ptr(2, "touch", 200, 100));

      vi.advanceTimersByTime(400);
      expect(onLongPress).not.toHaveBeenCalled();
      ctrl.dispose();
    });

    it("skips arming long-press when canLongPress returns false", () => {
      const onLongPress = vi.fn();
      const ctrl = new TouchGestureController(
        { onLongPress, canLongPress: () => false },
        { hapticOnLongPress: false }
      );

      ctrl.handlePointerDown(ptr(1, "touch", 100, 100));
      vi.advanceTimersByTime(600);
      expect(onLongPress).not.toHaveBeenCalled();
      expect(ctrl.handlePointerUp({ pointerId: 1, pointerType: "touch" }).consumed).toBe(false);
      ctrl.dispose();
    });

    it("triggers best-effort OSI haptic silently when window.__OSI_HOST__ + Tauri invoke exist", () => {
      const origWindow = globalThis.window;
      const invokeMock = vi.fn().mockResolvedValue(undefined);

      globalThis.window = {
        __OSI_HOST__: { schemaVersion: 1, platform: "ipados" },
        __TAURI_INTERNALS__: { invoke: invokeMock },
      } as unknown as Window & typeof globalThis;

      try {
        const onLongPress = vi.fn();
        const ctrl = new TouchGestureController({ onLongPress });
        ctrl.handlePointerDown(ptr(1, "touch", 50, 50));
        vi.advanceTimersByTime(500);

        expect(onLongPress).toHaveBeenCalledTimes(1);
        expect(invokeMock).toHaveBeenCalledWith("plugin:osi-platform|trigger_haptic", {
          style: "medium",
        });

        // Also verify rejecting invoke never throws
        invokeMock.mockRejectedValueOnce(new Error("unavailable"));
        expect(() => triggerOsiHaptic("light")).not.toThrow();
        ctrl.dispose();
      } finally {
        if (origWindow === undefined) {
          // @ts-expect-error restoring undefined window in node test env
          delete globalThis.window;
        } else {
          globalThis.window = origWindow;
        }
      }
    });
  });

  describe("Apple Pencil (pen) palm rejection", () => {
    it("ignores concurrent touch pointers while a pen pointer is active and until palm lifts", () => {
      const onPinchStart = vi.fn();
      const onLongPress = vi.fn();
      const ctrl = new TouchGestureController(
        { onPinchStart, onLongPress },
        { hapticOnLongPress: false }
      );

      // Apple Pencil down -> NOT consumed (canvas handles pen drag/selection)
      const penDown = ctrl.handlePointerDown(ptr(10, "pen", 100, 100));
      expect(penDown.consumed).toBe(false);
      expect(ctrl.isPenActive).toBe(true);

      // Palm touches down while pen is active -> suppressed!
      const palmDown = ctrl.handlePointerDown(ptr(11, "touch", 220, 260));
      expect(palmDown.consumed).toBe(true);
      expect(palmDown.isPalmRejected).toBe(true);
      expect(ctrl.isPinching).toBe(false);
      expect(onPinchStart).not.toHaveBeenCalled();

      // Second palm contact -> also suppressed!
      const palm2Down = ctrl.handlePointerDown(ptr(12, "touch", 240, 280));
      expect(palm2Down.consumed).toBe(true);
      expect(palm2Down.isPalmRejected).toBe(true);
      expect(onPinchStart).not.toHaveBeenCalled();

      // Palm moves -> suppressed; pen moves -> passes through
      expect(ctrl.handlePointerMove(ptr(11, "touch", 225, 262)).consumed).toBe(true);
      expect(ctrl.handlePointerMove(ptr(10, "pen", 140, 110)).consumed).toBe(false);

      // Even after 600ms, palm never triggers long-press
      vi.advanceTimersByTime(600);
      expect(onLongPress).not.toHaveBeenCalled();

      // Pen lifts -> passes through (commits pencil selection)
      expect(ctrl.handlePointerUp({ pointerId: 10, pointerType: "pen" }).consumed).toBe(false);
      expect(ctrl.isPenActive).toBe(false);

      // Palm lifts AFTER pen lifted -> STILL suppressed so lifting palm doesn't fire click/clear selection!
      const palmUp1 = ctrl.handlePointerUp({ pointerId: 11, pointerType: "touch" });
      expect(palmUp1.consumed).toBe(true);
      expect(palmUp1.isPalmRejected).toBe(true);

      const palmUp2 = ctrl.handlePointerUp({ pointerId: 12, pointerType: "touch" });
      expect(palmUp2.consumed).toBe(true);
      expect(palmUp2.isPalmRejected).toBe(true);

      // Fresh intentional touch now works normally
      expect(ctrl.handlePointerDown(ptr(13, "touch", 80, 80)).consumed).toBe(false);
      ctrl.dispose();
    });

    it("cancels an in-flight palm touch when Apple Pencil touches down right after", () => {
      const onLongPress = vi.fn();
      const cancelSingle = vi.fn();
      const ctrl = new TouchGestureController(
        { onLongPress, onCancelSinglePointer: cancelSingle },
        { hapticOnLongPress: false }
      );

      // Palm lands 20ms before pencil tip
      ctrl.handlePointerDown(ptr(1, "touch", 250, 250));
      vi.advanceTimersByTime(20);

      // Pencil tip lands -> cancels palm drag & long-press, lets pen proceed
      const penDown = ctrl.handlePointerDown(ptr(2, "pen", 100, 100));
      expect(penDown.consumed).toBe(false);
      expect(cancelSingle).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(600);
      expect(onLongPress).not.toHaveBeenCalled();

      // Palm move & lift are rejected
      expect(ctrl.handlePointerMove(ptr(1, "touch", 252, 252)).isPalmRejected).toBe(true);
      expect(ctrl.handlePointerUp({ pointerId: 1, pointerType: "touch" }).isPalmRejected).toBe(true);

      // Pen finishes normally
      expect(ctrl.handlePointerUp({ pointerId: 2, pointerType: "pen" }).consumed).toBe(false);
      ctrl.dispose();
    });

    it("does not treat Apple Pencil hover moves (without pointerdown) as active pen", () => {
      const ctrl = new TouchGestureController({}, { hapticOnLongPress: false });
      expect(ctrl.handlePointerMove(ptr(99, "pen", 100, 100)).consumed).toBe(false);
      expect(ctrl.isPenActive).toBe(false);
      expect(ctrl.handlePointerDown(ptr(1, "touch", 50, 50)).consumed).toBe(false);
      ctrl.dispose();
    });
  });

  describe("Desktop mouse pass-through & lifecycle", () => {
    it("passes all mouse events through untouched", () => {
      const onLongPress = vi.fn();
      const ctrl = new TouchGestureController({ onLongPress }, { hapticOnLongPress: false });

      expect(ctrl.handlePointerDown(ptr(1, "mouse", 10, 10)).consumed).toBe(false);
      vi.advanceTimersByTime(600);
      expect(onLongPress).not.toHaveBeenCalled();
      expect(ctrl.handlePointerMove(ptr(1, "mouse", 50, 50)).consumed).toBe(false);
      expect(ctrl.handlePointerUp({ pointerId: 1, pointerType: "mouse" }).consumed).toBe(false);
      ctrl.dispose();
    });

    it("dispose() clears pending long-press timers cleanly on unmount", () => {
      const onLongPress = vi.fn();
      const ctrl = new TouchGestureController({ onLongPress }, { hapticOnLongPress: false });

      ctrl.handlePointerDown(ptr(1, "touch", 40, 40));
      ctrl.dispose();
      vi.advanceTimersByTime(1000);

      expect(onLongPress).not.toHaveBeenCalled();
      expect(ctrl.activePointerCount).toBe(0);
    });

    it("createSyntheticContextMenuEvent returns SSR-safe MouseEvent-like object", () => {
      const fakeCanvas = {} as HTMLCanvasElement;
      const evt = createSyntheticContextMenuEvent(fakeCanvas, 321, 123);
      expect(evt.clientX).toBe(321);
      expect(evt.clientY).toBe(123);
      expect(evt.button).toBe(2);
      expect(evt.currentTarget).toBe(fakeCanvas);
      expect(evt.isDefaultPrevented()).toBe(false);
      evt.preventDefault();
      expect(evt.isDefaultPrevented()).toBe(true);
    });
  });
});
