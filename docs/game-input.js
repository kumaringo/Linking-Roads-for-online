import { BASE_TILE_GAP, BASE_TILE_SIZE, createCardSvgElement } from "./card-view.js";
import { cellKey } from "./game-rules.js";

const DRAG_THRESHOLD_PX = 6;
const TOUCH_DRAG_LIFT_Y = 42;

export function createGameInputController(els, store) {
  let activePointers = new Map();
  let pinchState = null;
  let boardPanState = null;

  function getBoardGridCoordsFromClient(clientX, clientY) {
    const rect = els.boardViewportEl.getBoundingClientRect();
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;

    const { boardPanX, boardPanY, boardScale } = store.getViewState();
    const step = (BASE_TILE_SIZE + BASE_TILE_GAP) * boardScale;
    const tileSize = BASE_TILE_SIZE * boardScale;
    const centerX = rect.width / 2 + boardPanX;
    const centerY = rect.height / 2 + boardPanY;

    const gx = Math.round((localX - tileSize / 2 - (centerX - tileSize / 2)) / step);
    const gy = Math.round((localY - tileSize / 2 - (centerY - tileSize / 2)) / step);
    return {
      gx,
      gy,
      inside: localX >= -12 && localX <= rect.width + 12 && localY >= -12 && localY <= rect.height + 12
    };
  }

  function updateFloatingDragVisual(dragState) {
    if (!dragState || !dragState.isDragging) {
      els.floatingDragCardEl.style.display = "none";
      return;
    }
    const size = dragState.pointerType === "touch" ? 76 : 68;
    const liftY = dragState.pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
    els.floatingDragCardEl.style.display = "block";
    els.floatingDragCardEl.style.width = `${size}px`;
    els.floatingDragCardEl.style.height = `${size}px`;
    els.floatingDragCardEl.style.left = `${dragState.clientX - size / 2}px`;
    els.floatingDragCardEl.style.top = `${dragState.clientY - size / 2 - liftY}px`;
    els.floatingDragCardEl.innerHTML = "";
    els.floatingDragCardEl.appendChild(createCardSvgElement(dragState.card, dragState.card.rotation || 0));
  }

  function getTwoPointerInfo() {
    const pts = Array.from(activePointers.values());
    if (pts.length < 2) return null;
    const [a, b] = pts;
    return {
      dist: Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY))
    };
  }

  function handleBoardPointerDown(event) {
    if (!store.isSessionActive() || store.isGameFinished()) return;
    if (event.target.closest(".pending-popover") || event.target.closest(".ranking-overlay")) return;
    if (event.cancelable) event.preventDefault();

    activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });

    const view = store.getViewState();
    if (activePointers.size >= 2) {
      boardPanState = null;
      const pInfo = getTwoPointerInfo();
      if (pInfo) {
        pinchState = { initialDist: pInfo.dist, initialScale: view.boardScale };
      }
      return;
    }

    const cellInfo = getBoardGridCoordsFromClient(event.clientX, event.clientY);
    if (store.canPlaceSelectedOnBoard() && !store.hasBoardCardAt(cellKey(cellInfo.gx, cellInfo.gy))) {
      store.placeSelectedCardAt(cellInfo.gx, cellInfo.gy);
      return;
    }

    boardPanState = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      initialPanX: view.boardPanX,
      initialPanY: view.boardPanY
    };
  }

  function handleHandCardPointerDown(event, card) {
    if (!store.isSessionActive() || store.isGameFinished()) return;

    if (store.trySelectResetCard(card)) {
      return;
    }

    if (!store.canDragOrSelectHandCard()) return;
    if (event.cancelable) event.preventDefault();

    const currentRot = store.getEffectiveCardRotation(card);
    store.setDragState({
      pointerId: event.pointerId,
      pointerType: event.pointerType || "mouse",
      startClientX: event.clientX,
      startClientY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      isDragging: false,
      card: { ...card, rotation: currentRot },
      hoverCell: null,
      hoverEval: null
    });
  }

  function handleGlobalPointerMove(event) {
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    }

    if (pinchState && activePointers.size >= 2) {
      if (event.cancelable) event.preventDefault();
      const pInfo = getTwoPointerInfo();
      if (pInfo) {
        const nextScale = Math.min(
          2.2,
          Math.max(0.5, Number((pinchState.initialScale * (pInfo.dist / pinchState.initialDist)).toFixed(2)))
        );
        store.setBoardScale(nextScale);
      }
      return;
    }

    if (boardPanState && event.pointerId === boardPanState.pointerId) {
      if (event.cancelable) event.preventDefault();
      store.setBoardPan(
        boardPanState.initialPanX + (event.clientX - boardPanState.startClientX),
        boardPanState.initialPanY + (event.clientY - boardPanState.startClientY)
      );
      return;
    }

    const dragState = store.getDragState();
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    if (event.cancelable) event.preventDefault();

    dragState.clientX = event.clientX;
    dragState.clientY = event.clientY;

    const moved = Math.hypot(event.clientX - dragState.startClientX, event.clientY - dragState.startClientY);
    if (!dragState.isDragging && moved >= DRAG_THRESHOLD_PX) {
      dragState.isDragging = true;
      store.clearSelectedHandCard();
    }

    if (dragState.isDragging) {
      const liftY = dragState.pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
      const gInfo = getBoardGridCoordsFromClient(event.clientX, event.clientY - liftY);
      if (gInfo.inside) {
        dragState.hoverCell = { gx: gInfo.gx, gy: gInfo.gy };
        dragState.hoverEval = store.evaluateDragCell(gInfo.gx, gInfo.gy, dragState.card);
      } else {
        dragState.hoverCell = null;
        dragState.hoverEval = null;
      }
      updateFloatingDragVisual(dragState);
      store.requestRender();
    }
  }

  function handleGlobalPointerUp(event) {
    if (typeof event.pointerId === "number") {
      activePointers.delete(event.pointerId);
    }
    if (activePointers.size < 2) pinchState = null;
    if (boardPanState && event.pointerId === boardPanState.pointerId) {
      boardPanState = null;
    }

    const dragState = store.getDragState();
    if (!dragState || event.pointerId !== dragState.pointerId) return;

    store.setDragState(null);
    els.floatingDragCardEl.style.display = "none";

    if (!dragState.isDragging) {
      store.toggleSelectHandCard(dragState.card);
      return;
    }

    if (dragState.hoverCell) {
      store.createPendingFromDrop(dragState.card, dragState.hoverCell.gx, dragState.hoverCell.gy);
    } else {
      store.requestRender();
    }
  }

  function handleWheel(event) {
    event.preventDefault();
    const { boardScale } = store.getViewState();
    const factor = event.deltaY < 0 ? 1.1 : 0.9;
    const nextScale = Math.min(2.2, Math.max(0.5, Number((boardScale * factor).toFixed(2))));
    store.setBoardScale(nextScale);
  }

  els.boardViewportEl.addEventListener("pointerdown", handleBoardPointerDown, { passive: false });
  window.addEventListener("pointermove", handleGlobalPointerMove, { passive: false });
  window.addEventListener("pointerup", handleGlobalPointerUp);
  window.addEventListener("pointercancel", handleGlobalPointerUp);
  els.boardViewportEl.addEventListener("wheel", handleWheel, { passive: false });

  els.handLeftBtn.addEventListener("click", () => {
    els.handViewportEl.scrollBy({ left: -160, behavior: "smooth" });
  });
  els.handRightBtn.addEventListener("click", () => {
    els.handViewportEl.scrollBy({ left: 160, behavior: "smooth" });
  });

  return {
    handleHandCardPointerDown,
    reset() {
      activePointers.clear();
      pinchState = null;
      boardPanState = null;
      els.floatingDragCardEl.style.display = "none";
    }
  };
}