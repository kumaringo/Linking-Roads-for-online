import { BASE_TILE_GAP, BASE_TILE_SIZE } from "./card-view.js";

export function createBoardGestureController(els, store) {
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
    const gx = Math.round((localX - tileSize / 2 - (rect.width / 2 + boardPanX - tileSize / 2)) / step);
    const gy = Math.round((localY - tileSize / 2 - (rect.height / 2 + boardPanY - tileSize / 2)) / step);
    return {
      gx,
      gy,
      inside: localX >= -12 && localX <= rect.width + 12 && localY >= -12 && localY <= rect.height + 12
    };
  }

  function getTwoPointerInfo() {
    const pts = Array.from(activePointers.values());
    if (pts.length < 2) return null;
    return { dist: Math.max(10, Math.hypot(pts[1].clientX - pts[0].clientX, pts[1].clientY - pts[0].clientY)) };
  }

  function onPointerDown(event) {
    activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    const view = store.getViewState();
    if (activePointers.size >= 2) {
      boardPanState = null;
      const pInfo = getTwoPointerInfo();
      if (pInfo) pinchState = { initialDist: pInfo.dist, initialScale: view.boardScale };
      return true;
    }
    const cellInfo = getBoardGridCoordsFromClient(event.clientX, event.clientY);
    if (store.canPlaceSelectedOnBoard?.(cellInfo.gx, cellInfo.gy)) {
      store.placeSelectedCardAt?.(cellInfo.gx, cellInfo.gy);
      return true;
    }
    boardPanState = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      initialPanX: view.boardPanX,
      initialPanY: view.boardPanY
    };
    return false;
  }

  function onPointerMove(event) {
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    }
    if (pinchState && activePointers.size >= 2) {
      if (event.cancelable) event.preventDefault();
      const pInfo = getTwoPointerInfo();
      if (pInfo) {
        store.setBoardScale(Math.min(2.2, Math.max(0.5, Number((pinchState.initialScale * (pInfo.dist / pinchState.initialDist)).toFixed(2)))));
      }
      return true;
    }
    if (boardPanState && event.pointerId === boardPanState.pointerId) {
      if (event.cancelable) event.preventDefault();
      store.setBoardPan(
        boardPanState.initialPanX + (event.clientX - boardPanState.startClientX),
        boardPanState.initialPanY + (event.clientY - boardPanState.startClientY)
      );
      return true;
    }
    return false;
  }

  function onPointerUp(event) {
    if (typeof event.pointerId === "number") activePointers.delete(event.pointerId);
    if (activePointers.size < 2) pinchState = null;
    if (boardPanState && event.pointerId === boardPanState.pointerId) boardPanState = null;
  }

  function onWheel(event) {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.1 : 0.9;
    store.setBoardScale(Math.min(2.2, Math.max(0.5, Number((store.getViewState().boardScale * factor).toFixed(2)))));
  }

  function reset() {
    activePointers.clear();
    pinchState = null;
    boardPanState = null;
  }

  return { getBoardGridCoordsFromClient, onPointerDown, onPointerMove, onPointerUp, onWheel, reset };
}