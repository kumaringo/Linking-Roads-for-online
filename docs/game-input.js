import { createCardSvgElement } from "./card-view.js";
import { cellKey } from "./game-rules.js";
import { createBoardGestureController } from "./board-gesture.js";

const DRAG_THRESHOLD_PX = 6;
const TOUCH_DRAG_LIFT_Y = 42;

export function createGameInputController(els, store) {
  const gesture = createBoardGestureController(els, {
    getViewState: store.getViewState,
    setBoardPan: store.setBoardPan,
    setBoardScale: store.setBoardScale,
    canPlaceSelectedOnBoard: (gx, gy) =>
      store.canPlaceSelectedOnBoard() && !store.hasBoardCardAt(cellKey(gx, gy)),
    placeSelectedCardAt: store.placeSelectedCardAt
  });

  function updateFloatingDragVisual(dragState) {
    if (!dragState || !dragState.isDragging) {
      els.floatingDragCardEl.style.display = "none";
      return;
    }
    const size = dragState.pointerType === "touch" ? 76 : 68;
    const liftY = dragState.pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
    els.floatingDragCardEl.style.cssText = `display:block;width:${size}px;height:${size}px;left:${dragState.clientX - size / 2}px;top:${dragState.clientY - size / 2 - liftY}px;`;
    els.floatingDragCardEl.innerHTML = "";
    els.floatingDragCardEl.appendChild(createCardSvgElement(dragState.card, dragState.card.rotation || 0));
  }

  function handleBoardPointerDown(event) {
    if (!store.isSessionActive() || store.isGameFinished()) return;
    if (event.target.closest(".pending-popover") || event.target.closest(".ranking-overlay")) return;
    if (event.cancelable) event.preventDefault();
    gesture.onPointerDown(event);
  }

  function handleHandCardPointerDown(event, card) {
    if (!store.isSessionActive() || store.isGameFinished()) return;
    if (store.trySelectResetCard(card) || !store.canDragOrSelectHandCard()) return;
    if (event.cancelable) event.preventDefault();
    store.setDragState({
      pointerId: event.pointerId,
      pointerType: event.pointerType || "mouse",
      startClientX: event.clientX,
      startClientY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      isDragging: false,
      card: { ...card, rotation: store.getEffectiveCardRotation(card) },
      hoverCell: null,
      hoverEval: null
    });
  }

  function handleGlobalPointerMove(event) {
    if (gesture.onPointerMove(event)) return;
    const dragState = store.getDragState();
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    if (event.cancelable) event.preventDefault();

    dragState.clientX = event.clientX;
    dragState.clientY = event.clientY;
    if (!dragState.isDragging && Math.hypot(event.clientX - dragState.startClientX, event.clientY - dragState.startClientY) >= DRAG_THRESHOLD_PX) {
      dragState.isDragging = true;
      store.clearSelectedHandCard();
    }
    if (dragState.isDragging) {
      const liftY = dragState.pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
      const gInfo = gesture.getBoardGridCoordsFromClient(event.clientX, event.clientY - liftY);
      dragState.hoverCell = gInfo.inside ? { gx: gInfo.gx, gy: gInfo.gy } : null;
      dragState.hoverEval = gInfo.inside ? store.evaluateDragCell(gInfo.gx, gInfo.gy, dragState.card) : null;
      updateFloatingDragVisual(dragState);
      store.requestRender();
    }
  }

  function handleGlobalPointerUp(event) {
    gesture.onPointerUp(event);
    const dragState = store.getDragState();
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    store.setDragState(null);
    els.floatingDragCardEl.style.display = "none";
    if (!dragState.isDragging) store.toggleSelectHandCard(dragState.card);
    else if (dragState.hoverCell) store.createPendingFromDrop(dragState.card, dragState.hoverCell.gx, dragState.hoverCell.gy);
    else store.requestRender();
  }

  els.boardViewportEl.addEventListener("pointerdown", handleBoardPointerDown, { passive: false });
  window.addEventListener("pointermove", handleGlobalPointerMove, { passive: false });
  window.addEventListener("pointerup", handleGlobalPointerUp);
  window.addEventListener("pointercancel", handleGlobalPointerUp);
  els.boardViewportEl.addEventListener("wheel", gesture.onWheel, { passive: false });
  els.handLeftBtn.addEventListener("click", () => els.handViewportEl.scrollBy({ left: -160, behavior: "smooth" }));
  els.handRightBtn.addEventListener("click", () => els.handViewportEl.scrollBy({ left: 160, behavior: "smooth" }));

  return {
    handleHandCardPointerDown,
    reset() {
      gesture.reset();
      els.floatingDragCardEl.style.display = "none";
    }
  };
}