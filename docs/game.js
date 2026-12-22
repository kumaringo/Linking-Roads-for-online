import {
  INITIAL_HAND_SIZE, cellKey, computeValidSpotKeysForCard, createDeck, dealHandsToPlayers,
  evaluateConnectionAt, findBestPlacementForSelectedCard, hasBlackEdge
} from "./game-rules.js";
import { renderBoardView, renderOtherPlayersView, renderSideAndHandView, renderSpectatorHandPanel } from "./card-view.js";
import { createGameInputController } from "./game-input.js";
import { createGameSyncController, deserializeCard } from "./game-sync.js";
import { db } from "./auth.js";
import { claimRoomController, CONTROLLER_IDLE_MS, isControllerStale } from "./session-lock.js";

const els = {
  roomLabelEl: document.getElementById("game-room-label"), playerLabelEl: document.getElementById("game-player-label"),
  returnLobbyBtn: document.getElementById("return-lobby-btn"), otherPlayersEl: document.getElementById("other-players-container"),
  statusBannerEl: document.getElementById("game-status-banner"), spectatorHandPanelEl: document.getElementById("spectator-hand-panel"),
  boardViewportEl: document.getElementById("board-viewport"), boardWorldEl: document.getElementById("board-world"),
  offscreenIndicatorEl: document.getElementById("offscreen-indicator"), pendingPopoverEl: document.getElementById("pending-popover"),
  rankingOverlayEl: document.getElementById("ranking-overlay"), sideActionPanelEl: document.getElementById("side-action-panel"),
  handLabelEl: document.getElementById("hand-label"), handViewportEl: document.getElementById("hand-viewport"),
  handLeftBtn: document.getElementById("hand-scroll-left-btn"), handRightBtn: document.getElementById("hand-scroll-right-btn"),
  floatingDragCardEl: document.getElementById("floating-drag-card")
};

let takeoverBtnEl = null;
function ensureTakeoverButton() {
  if (takeoverBtnEl || !els.returnLobbyBtn?.parentElement) return takeoverBtnEl;
  const btn = document.createElement("button");
  btn.id = "takeover-controller-btn";
  btn.type = "button";
  btn.className = "secondary";
  btn.textContent = "操作権を引き継ぐ";
  btn.style.display = "none";
  btn.addEventListener("click", async () => {
    if (!sessionState?.roomCode || !sessionState?.playerUid || !sessionState?.tabId) return;
    btn.disabled = true;
    try {
      const coord = sessionState.sessionCoordinator;
      let nextEpoch = Number(sessionState.sessionEpoch || 1);
      if (coord?.claimOrTakeover) {
        const leaseRes = await coord.claimOrTakeover({
          force: false,
          route: "game",
          roomCode: sessionState.roomCode
        });
        if (!leaseRes.ok) return;
        nextEpoch = Number(leaseRes.epoch || nextEpoch);
      }
      const res = await claimRoomController(
        db,
        sessionState.roomCode,
        sessionState.playerUid,
        sessionState.tabId,
        { forceTakeover: true, epoch: nextEpoch }
      );
      if (res?.controller) controllerInfo = res.controller;
      requestRender();
    } finally {
      btn.disabled = false;
    }
  });
  els.returnLobbyBtn.parentElement.appendChild(btn);
  takeoverBtnEl = btn;
  return takeoverBtnEl;
}

let renderFrameId = null, needsRender = true, exitCallback = null, sessionState = null, resetTimerId = null;
let ffsEnabled = false, turnOrder = [];
let sharedDeck = [], handsByPlayer = {}, boardCells = {}, currentTurnIndex = 0, hasDrawnThisTurn = false;
let pendingPenaltyCount = 0, lastConnectorName = null, lastPlacedCell = null, boardResetNotice = "";
let consecutivePassCount = 0, firstPassPlayerName = null, finishedOrder = [], rankings = [];
let isGameFinished = false, finishReason = "", resetPhase = "none", resetTargetPlayer = null;
let selectedResetCardUid = null, disconnectedPlayers = {}, selectedHandCard = null;
let boardPanX = 0, boardPanY = 0, boardScale = 1, dragState = null, pendingPlacement = null;
let spectateChoiceMade = false, inspectedPlayerName = "", controllerInfo = null;

const requestRender = () => { needsRender = true; };
const clearResetTimer = () => { if (resetTimerId) { clearTimeout(resetTimerId); resetTimerId = null; } };
const getAllPlayers = () => {
  if (!sessionState) return [];
  if (Array.isArray(turnOrder) && turnOrder.length > 0) return turnOrder;
  if (Array.isArray(sessionState.turnOrder) && sessionState.turnOrder.length > 0) return sessionState.turnOrder;
  return Array.isArray(sessionState.players) && sessionState.players.length > 0
    ? sessionState.players
    : [sessionState.playerName || "Player"];
};
const getOrderedOpponents = (players, viewerName) => {
  const idx = players.indexOf(viewerName);
  if (idx === -1) return players.filter((p) => p !== viewerName);
  return [...players.slice(idx + 1), ...players.slice(0, idx)];
};
const getActivePlayerName = () => { const p = getAllPlayers(); return p.length === 0 ? (sessionState?.playerName || "Player") : p[currentTurnIndex % p.length]; };
const getViewerName = () => sessionState?.playerName || getActivePlayerName();
const getViewerHand = () => handsByPlayer[getViewerName()] || [];
const isDisconnected = (n) => Boolean(disconnectedPlayers && disconnectedPlayers[n]);
const isFinishedViewer = () => finishedOrder.includes(getViewerName());
const hasControlLock = () => {
  const myTabId = sessionState?.tabId;
  const leaseSnap = sessionState?.sessionCoordinator?.getSnapshot?.();
  if (leaseSnap?.locked) return true;
  if (!myTabId || !controllerInfo || !controllerInfo.tabId) return false;
  return controllerInfo.tabId !== myTabId;
};
const canTakeOverController = () => {
  if (!hasControlLock()) return false;
  const leaseSnap = sessionState?.sessionCoordinator?.getSnapshot?.();
  return Boolean(leaseSnap?.canTakeover || isControllerStale(controllerInfo, Date.now(), CONTROLLER_IDLE_MS));
};
const isMyTurn = () => {
  const v = getViewerName();
  return Boolean(
    sessionState &&
    !hasControlLock() &&
    !isGameFinished &&
    !isDisconnected(v) &&
    !finishedOrder.includes(v) &&
    getActivePlayerName() === v
  );
};
const isAutoHandler = () => {
  if (hasControlLock()) return false;
  const firstAlive = getAllPlayers().find((p) => !isDisconnected(p));
  return Boolean(firstAlive && firstAlive === getViewerName());
};
const evaluateConnection = (gx, gy, card, rot) => evaluateConnectionAt(boardCells, gx, gy, card, rot, pendingPenaltyCount, getViewerHand().length);

function getSyncSnapshot() {
  return {
    ffsEnabled,
    turnOrder: getAllPlayers(),
    sharedDeck, handsByPlayer, boardCells, currentTurnIndex, hasDrawnThisTurn, pendingPenaltyCount,
    lastConnectorName, lastPlacedCell, boardResetNotice, consecutivePassCount, firstPassPlayerName,
    finishedOrder, rankings, isGameFinished, finishReason, resetPhase, resetTargetPlayer,
    selectedResetCardUid, disconnectedPlayers
  };
}

function setGameState(patch) {
  if ("ffsEnabled" in patch) ffsEnabled = Boolean(patch.ffsEnabled);
  if ("turnOrder" in patch && Array.isArray(patch.turnOrder) && patch.turnOrder.length > 0) turnOrder = [...patch.turnOrder];
  if ("sharedDeck" in patch) sharedDeck = patch.sharedDeck;
  if ("handsByPlayer" in patch) handsByPlayer = patch.handsByPlayer;
  if ("boardCells" in patch) boardCells = patch.boardCells;
  if ("currentTurnIndex" in patch) currentTurnIndex = patch.currentTurnIndex;
  if ("hasDrawnThisTurn" in patch) hasDrawnThisTurn = patch.hasDrawnThisTurn;
  if ("pendingPenaltyCount" in patch) pendingPenaltyCount = patch.pendingPenaltyCount;
  if ("lastConnectorName" in patch) lastConnectorName = patch.lastConnectorName;
  if ("lastPlacedCell" in patch) lastPlacedCell = patch.lastPlacedCell;
  if ("boardResetNotice" in patch) boardResetNotice = patch.boardResetNotice;
  if ("consecutivePassCount" in patch) consecutivePassCount = patch.consecutivePassCount;
  if ("firstPassPlayerName" in patch) firstPassPlayerName = patch.firstPassPlayerName;
  if ("finishedOrder" in patch) finishedOrder = patch.finishedOrder;
  if ("rankings" in patch) rankings = patch.rankings;
  if ("isGameFinished" in patch) isGameFinished = patch.isGameFinished;
  if ("finishReason" in patch) finishReason = patch.finishReason;
  if ("resetPhase" in patch) resetPhase = patch.resetPhase;
  if ("resetTargetPlayer" in patch) resetTargetPlayer = patch.resetTargetPlayer;
  if ("selectedResetCardUid" in patch) selectedResetCardUid = patch.selectedResetCardUid;
  if ("selectedHandCard" in patch) selectedHandCard = patch.selectedHandCard;
  if ("pendingPlacement" in patch) pendingPlacement = patch.pendingPlacement;
}

const syncController = createGameSyncController({
  getAllPlayers,
  get playerUid() { return sessionState?.playerUid || ""; },
  get tabId() { return sessionState?.tabId || ""; },
  canWriteController: () => !hasControlLock(),
  isSessionActive: () => Boolean(sessionState),
  onControllerChange: (ctrl) => {
    controllerInfo = ctrl;
    if (hasControlLock()) {
      pendingPlacement = null;
      selectedHandCard = null;
      dragState = null;
    }
    requestRender();
  },
  onSnapshot: applySnapshot
});

async function persistGuarded() {
  if (hasControlLock()) return false;
  if (sessionState?.sessionCoordinator?.assertCanWrite) {
    const check = await sessionState.sessionCoordinator.assertCanWrite();
    if (!check.ok) {
      requestRender();
      return false;
    }
    await sessionState.sessionCoordinator.touchActivity({
      route: "game",
      roomCode: sessionState.roomCode
    });
  }
  syncController.persist(getSyncSnapshot());
  return true;
}

const releaseDisconnectIfFinished = () => { if (isFinishedViewer()) syncController.releaseDisconnect(); };

function buildRankings(orderedWinners = [], activeRemaining = []) {
  const players = getAllPlayers(), lastRank = players.length, result = [];
  orderedWinners.forEach((n, idx) => { if (!isDisconnected(n)) result.push({ rank: idx + 1, name: n, cardCount: handsByPlayer[n]?.length || 0 }); });
  activeRemaining.forEach((n) => { if (!isDisconnected(n) && !result.some((r) => r.name === n)) result.push({ rank: result.length + 1, name: n, cardCount: handsByPlayer[n]?.length || 0 }); });
  players.forEach((n) => { if (isDisconnected(n) && !result.some((r) => r.name === n)) result.push({ rank: lastRank, name: n, cardCount: handsByPlayer[n]?.length || 0 }); });
  return result;
}

function findNextAliveIndex(fromIndex) {
  const players = getAllPlayers();
  let nextIdx = (fromIndex + 1) % Math.max(1, players.length), guard = 0;
  while ((finishedOrder.includes(players[nextIdx]) || isDisconnected(players[nextIdx])) && guard < players.length) { nextIdx = (nextIdx + 1) % players.length; guard += 1; }
  return nextIdx;
}

function advanceTurn(nextPenalty = 0) {
  if (hasControlLock()) return;
  currentTurnIndex = findNextAliveIndex(currentTurnIndex);
  hasDrawnThisTurn = false; pendingPenaltyCount = nextPenalty; pendingPlacement = null; selectedHandCard = null; dragState = null;
  void persistGuarded();
  requestRender();
}

function finalizeOnDeckEmpty(reason) {
  const players = getAllPlayers();
  const active = players.filter((n) => !isDisconnected(n) && !finishedOrder.includes(n));
  active.sort((a, b) => (handsByPlayer[a]?.length || 0) - (handsByPlayer[b]?.length || 0));
  rankings = buildRankings(finishedOrder.filter((n) => !isDisconnected(n)), active);
  isGameFinished = true;
  finishReason = reason;
  clearResetTimer();
  resetPhase = "none";
  pendingPlacement = null;
  selectedHandCard = null;
  dragState = null;
}

function finishIfSoloRemaining(viewer, nextOrder) {
  const remaining = getAllPlayers().filter((n) => !isDisconnected(n) && !nextOrder.includes(n));
  if (remaining.length <= 1) {
    rankings = buildRankings(nextOrder.filter((n) => !isDisconnected(n)), remaining);
    isGameFinished = true;
    finishReason = `${viewer} があがり、残りが1人になったため順位を確定しました。`;
    clearResetTimer();
    resetPhase = "none";
  }
}

function confirmPendingPlacement() {
  if (hasControlLock() || !pendingPlacement || !pendingPlacement.isValidConnection) return;
  const viewer = getViewerName();
  const hand = [...getViewerHand()];
  const idx = hand.findIndex((c) => c.uid === pendingPlacement.card.uid);
  if (idx === -1) return;
  const [placedCard] = hand.splice(idx, 1);
  const key = cellKey(pendingPlacement.gx, pendingPlacement.gy);
  boardCells = {
    ...boardCells,
    [key]: { gx: pendingPlacement.gx, gy: pendingPlacement.gy, card: { ...placedCard, rotation: pendingPlacement.rotation } }
  };
  handsByPlayer = { ...handsByPlayer, [viewer]: hand };
  lastPlacedCell = { gx: pendingPlacement.gx, gy: pendingPlacement.gy };
  lastConnectorName = viewer;
  consecutivePassCount = 0;
  firstPassPlayerName = null;
  pendingPlacement = null;
  selectedHandCard = null;
  dragState = null;
  if (hand.length === 0) {
    const nextOrder = finishedOrder.includes(viewer) ? [...finishedOrder] : [...finishedOrder, viewer];
    finishedOrder = nextOrder;
    finishIfSoloRemaining(viewer, nextOrder);
    void persistGuarded();
    requestRender();
    if (!isGameFinished) advanceTurn(0);
    return;
  }
  advanceTurn(placedCard.num > 0 ? pendingPenaltyCount + placedCard.num : 0);
}

function performPassForPlayer(viewer) {
  if (hasControlLock()) return;
  if (!firstPassPlayerName) firstPassPlayerName = viewer;
  consecutivePassCount += 1;
  const aliveCount = getAllPlayers().filter((n) => !isDisconnected(n) && !finishedOrder.includes(n)).length;
  if (aliveCount > 0 && consecutivePassCount >= aliveCount) {
    boardResetNotice = `${firstPassPlayerName} さんのリセット選択待ちへ移行します。`;
    resetPhase = "selecting_card";
    resetTargetPlayer = firstPassPlayerName;
    selectedResetCardUid = null;
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    clearResetTimer();
    resetTimerId = setTimeout(() => {
      resetTimerId = null;
      if (!sessionState || isGameFinished || hasControlLock()) return;
      boardCells = {}; boardPanX = 0; boardPanY = 0; boardScale = 1; lastPlacedCell = null; hasDrawnThisTurn = false; pendingPenaltyCount = 0;
      pendingPlacement = null; selectedHandCard = null; dragState = null;
      resetPhase = "selecting_card"; selectedResetCardUid = null;
      boardResetNotice = `${resetTargetPlayer} の番: 手札から1枚選択して「決定」を押してください`;
      void persistGuarded();
      requestRender();
    }, 2000);
    void persistGuarded();
    requestRender();
    return;
  }
  advanceTurn(pendingPenaltyCount);
}

function handleDisconnectedPlayersCheck() {
  if (!sessionState || isGameFinished || !isAutoHandler()) return;
  const activePlaying = getAllPlayers().filter((p) => !isDisconnected(p) && !finishedOrder.includes(p));
  if (activePlaying.length <= 1) {
    rankings = buildRankings(finishedOrder.filter((p) => !isDisconnected(p)), activePlaying);
    isGameFinished = true; finishReason = "順位が確定しました（退出者は最下位・勝ち抜け者は順位維持）。";
    clearResetTimer(); resetPhase = "none"; pendingPlacement = null; selectedHandCard = null; dragState = null;
    void persistGuarded(); requestRender(); return;
  }
  const currentActive = getActivePlayerName();
  if (isDisconnected(currentActive)) { boardResetNotice = `${currentActive} は退出したため最下位となり、次のプレイヤーへ手番が移ります。`; advanceTurn(pendingPenaltyCount); }
}

function applySnapshot(raw) {
  if (!raw || typeof raw !== "object") return;
  if (typeof raw.ffsEnabled === "boolean") ffsEnabled = raw.ffsEnabled;
  if (Array.isArray(raw.turnOrder) && raw.turnOrder.length > 0) turnOrder = [...raw.turnOrder];
  sharedDeck = Array.isArray(raw.sharedDeck) ? raw.sharedDeck.map(deserializeCard).filter(Boolean) : [];
  const nextHands = {};
  for (const name of getAllPlayers()) nextHands[name] = Array.isArray(raw.handsByPlayer?.[name]) ? raw.handsByPlayer[name].map(deserializeCard).filter(Boolean) : [];
  handsByPlayer = nextHands;
  const nextBoard = {};
  if (raw.boardCells && typeof raw.boardCells === "object") {
    for (const [k, entry] of Object.entries(raw.boardCells)) if (entry?.card) nextBoard[k] = { gx: Number(entry.gx) || 0, gy: Number(entry.gy) || 0, card: deserializeCard(entry.card) };
  }
  boardCells = nextBoard;
  currentTurnIndex = Number(raw.currentTurnIndex) || 0; hasDrawnThisTurn = Boolean(raw.hasDrawnThisTurn);
  pendingPenaltyCount = Number(raw.pendingPenaltyCount) || 0; lastConnectorName = raw.lastConnectorName || null;
  lastPlacedCell = raw.lastPlacedCell && typeof raw.lastPlacedCell.gx === "number" ? { gx: Number(raw.lastPlacedCell.gx), gy: Number(raw.lastPlacedCell.gy) } : null;
  boardResetNotice = raw.boardResetNotice || ""; consecutivePassCount = Number(raw.consecutivePassCount) || 0;
  firstPassPlayerName = raw.firstPassPlayerName || null; finishedOrder = Array.isArray(raw.finishedOrder) ? raw.finishedOrder : [];
  rankings = Array.isArray(raw.rankings) ? raw.rankings : []; isGameFinished = Boolean(raw.isGameFinished);
  finishReason = raw.finishReason || ""; resetPhase = raw.resetPhase || "none"; resetTargetPlayer = raw.resetTargetPlayer || null;
  selectedResetCardUid = raw.selectedResetCardUid || null;
  disconnectedPlayers = raw.disconnectedPlayers && typeof raw.disconnectedPlayers === "object" ? { ...raw.disconnectedPlayers } : {};
  if (isGameFinished || resetPhase === "selecting_card" || hasControlLock()) {
    pendingPlacement = null;
    selectedHandCard = null;
    dragState = null;
  }
  releaseDisconnectIfFinished(); handleDisconnectedPlayersCheck(); requestRender();
}

const inputController = createGameInputController(els, {
  isSessionActive: () => Boolean(sessionState), isGameFinished: () => isGameFinished,
  getViewState: () => ({ boardPanX, boardPanY, boardScale }),
  setBoardPan: (x, y) => { boardPanX = x; boardPanY = y; requestRender(); },
  setBoardScale: (s) => { boardScale = s; requestRender(); },
  canPlaceSelectedOnBoard: () => Boolean(!hasControlLock() && selectedHandCard && isMyTurn() && !pendingPlacement && resetPhase === "none"),
  hasBoardCardAt: (k) => Boolean(boardCells[k]),
  placeSelectedCardAt: (gx, gy) => {
    if (hasControlLock() || !selectedHandCard || boardCells[cellKey(gx, gy)]) {
      pendingPlacement = null;
      requestRender();
      return;
    }
    const rot = selectedHandCard.rotation || 0, evalResult = evaluateConnection(gx, gy, selectedHandCard, rot);
    pendingPlacement = { card: { ...selectedHandCard, rotation: rot }, gx, gy, rotation: rot, isValidConnection: evalResult.isValid, reason: evalResult.reason };
    selectedHandCard = null; requestRender();
  },
  trySelectResetCard: (card) => {
    if (hasControlLock() || resetPhase !== "selecting_card" || isDisconnected(getViewerName()) || isFinishedViewer()) return false;
    if (!resetTargetPlayer || getViewerName() === resetTargetPlayer) {
      selectedResetCardUid = selectedResetCardUid === card.uid ? null : card.uid;
      void persistGuarded();
      requestRender();
    }
    return true;
  },
  canDragOrSelectHandCard: () => !hasControlLock() && isMyTurn() && resetPhase === "none" && !pendingPlacement,
  getEffectiveCardRotation: (card) => (selectedHandCard?.uid === card.uid ? selectedHandCard.rotation || 0 : card.rotation || 0),
  getDragState: () => dragState, setDragState: (d) => { dragState = hasControlLock() ? null : d; }, clearSelectedHandCard: () => { selectedHandCard = null; },
  evaluateDragCell: (gx, gy, card) => evaluateConnection(gx, gy, card, card.rotation || 0),
  toggleSelectHandCard: () => { requestRender(); },
  createPendingFromDrop: (card, gx, gy) => {
    if (hasControlLock() || boardCells[cellKey(gx, gy)]) {
      pendingPlacement = null;
      requestRender();
      return;
    }
    const rot = card.rotation || 0, evalResult = evaluateConnection(gx, gy, card, rot);
    pendingPlacement = { card, gx, gy, rotation: rot, isValidConnection: evalResult.isValid, reason: evalResult.reason };
    requestRender();
  },
  requestRender
});

function cleanupAndExit() {
  clearResetTimer(); syncController.detach();
  if (renderFrameId) { cancelAnimationFrame(renderFrameId); renderFrameId = null; }
  needsRender = false; dragState = null; pendingPlacement = null; selectedHandCard = null; inspectedPlayerName = ""; spectateChoiceMade = false;
  controllerInfo = null;
  if (takeoverBtnEl) takeoverBtnEl.style.display = "none";
  turnOrder = []; ffsEnabled = false;
  inputController.reset(); sessionState = null;
  if (typeof exitCallback === "function") exitCallback();
}

function leaveAsWinnerOrSpectator() {
  const viewer = getViewerName();
  if (sessionState && viewer && !isGameFinished && !hasControlLock()) {
    disconnectedPlayers = { ...disconnectedPlayers, [viewer]: true };
    void persistGuarded();
  }
  syncController.releaseDisconnect();
  cleanupAndExit();
}

const viewCallbacks = {
  onInspectPlayer: (name) => { inspectedPlayerName = inspectedPlayerName === name ? "" : name; requestRender(); },
  onCloseInspect: () => { inspectedPlayerName = ""; requestRender(); },
  onChooseSpectate: () => { spectateChoiceMade = true; inspectedPlayerName = getOrderedOpponents(getAllPlayers(), getViewerName())[0] || ""; requestRender(); },
  onLeaveAsWinner: leaveAsWinnerOrSpectator,
  onLeaveFinishedGame: cleanupAndExit,
  onHandCardPointerDown: (ev, card) => { if (!hasControlLock()) inputController.handleHandCardPointerDown(ev, card); },
  onRotateSelected: (delta) => { if (!hasControlLock() && selectedHandCard) { selectedHandCard = { ...selectedHandCard, rotation: (((selectedHandCard.rotation || 0) + delta) % 4 + 4) % 4 }; requestRender(); } },
  onPlaceSelected: () => {
    if (hasControlLock() || !selectedHandCard || !isMyTurn()) return;
    const rot = selectedHandCard.rotation || 0, best = findBestPlacementForSelectedCard(boardCells, selectedHandCard, rot, pendingPenaltyCount, getViewerHand().length);
    if (!best || boardCells[cellKey(best.gx, best.gy)]) return;
    pendingPlacement = { card: { ...selectedHandCard, rotation: rot }, gx: best.gx, gy: best.gy, rotation: rot, isValidConnection: best.evalResult.isValid, reason: best.evalResult.reason };
    selectedHandCard = null; requestRender();
  },
  onUnselectCard: () => { selectedHandCard = null; requestRender(); },
  onRotatePending: (delta) => {
    if (hasControlLock() || !pendingPlacement) return;
    pendingPlacement.rotation = (((pendingPlacement.rotation + delta) % 4) + 4) % 4;
    const res = evaluateConnection(pendingPlacement.gx, pendingPlacement.gy, pendingPlacement.card, pendingPlacement.rotation);
    pendingPlacement.isValidConnection = res.isValid; pendingPlacement.reason = res.reason; requestRender();
  },
  onCancelPending: () => { pendingPlacement = null; dragState = null; requestRender(); },
  onConfirmPending: () => { confirmPendingPlacement(); },
  onDrawCard: () => {
    if (hasControlLock() || !isMyTurn() || hasDrawnThisTurn || pendingPenaltyCount > 0 || resetPhase !== "none") return;
    const isBlackFinishOnPending = pendingPlacement && getViewerHand().length === 1 && hasBlackEdge(pendingPlacement.card);
    if (pendingPlacement && !isBlackFinishOnPending) return;
    pendingPlacement = null; dragState = null;
    const viewer = getViewerName(), nextDeck = [...sharedDeck], drewLast = nextDeck.length === 1;
    if (nextDeck.length > 0) handsByPlayer = { ...handsByPlayer, [viewer]: [...getViewerHand(), nextDeck.shift()] };
    sharedDeck = nextDeck; hasDrawnThisTurn = true;
    if (drewLast) finalizeOnDeckEmpty(`最後の山札を ${viewer} が引いたため、手札が少ない順に順位を決定しました。`);
    void persistGuarded(); requestRender();
  },
  onPenaltyDraw: () => {
    if (hasControlLock() || !isMyTurn() || pendingPlacement || pendingPenaltyCount <= 0 || resetPhase !== "none") return;
    const viewer = getViewerName(), nextDeck = [...sharedDeck], count = Math.min(pendingPenaltyCount, nextDeck.length), hand = [...getViewerHand()];
    let drewLast = false;
    for (let i = 0; i < count; i++) { if (nextDeck.length === 1) drewLast = true; hand.push(nextDeck.shift()); }
    sharedDeck = nextDeck; handsByPlayer = { ...handsByPlayer, [viewer]: hand }; pendingPenaltyCount = 0;
    if (drewLast) finalizeOnDeckEmpty(`最後の山札を ${viewer} が引いたため、手札が少ない順に順位を決定しました。`);
    void persistGuarded(); requestRender();
  },
  onPassTurn: () => { if (!hasControlLock() && isMyTurn() && hasDrawnThisTurn && !pendingPlacement && pendingPenaltyCount === 0 && resetPhase === "none") performPassForPlayer(getViewerName()); },
  onConfirmResetCard: () => {
    if (hasControlLock() || isGameFinished || resetPhase !== "selecting_card" || !selectedResetCardUid || isDisconnected(getViewerName()) || isFinishedViewer()) return;
    const viewer = getViewerName(), hand = getViewerHand(), chosen = hand.find((c) => c.uid === selectedResetCardUid);
    if (!chosen) return;
    if (hand.length === 1 && hasBlackEdge(chosen)) { boardResetNotice = "スペシャルを含むカードではあがれません。別のカードを選択してください。"; void persistGuarded(); requestRender(); return; }
    handsByPlayer = { ...handsByPlayer, [viewer]: hand.filter((c) => c.uid !== chosen.uid) };
    boardCells = { [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...chosen, rotation: 0 } } };
    lastPlacedCell = { gx: 0, gy: 0 }; consecutivePassCount = 0; firstPassPlayerName = null; resetPhase = "none"; resetTargetPlayer = null; selectedResetCardUid = null; selectedHandCard = null; pendingPlacement = null; boardResetNotice = "";
    if (handsByPlayer[viewer].length === 0) {
      const nextOrder = finishedOrder.includes(viewer) ? [...finishedOrder] : [...finishedOrder, viewer];
      finishedOrder = nextOrder;
      finishIfSoloRemaining(viewer, nextOrder);
      void persistGuarded();
      requestRender();
      if (!isGameFinished) advanceTurn(0);
      return;
    }
    advanceTurn(chosen.num > 0 ? pendingPenaltyCount + chosen.num : 0);
  },
  onClearResetCard: () => { if (hasControlLock()) return; selectedResetCardUid = null; void persistGuarded(); requestRender(); }
};

function renderAll() {
  if (!sessionState) return;
  const locked = hasControlLock();
  const canTakeOver = canTakeOverController();
  const takeoverBtn = ensureTakeoverButton();
  if (takeoverBtn) {
    takeoverBtn.style.display = locked && canTakeOver ? "inline-block" : "none";
  }

  const allPlayers = getAllPlayers();
  const viewerName = getViewerName(), activePlayerName = getActivePlayerName(), finishedViewer = isFinishedViewer();
  const canAct = !locked && isMyTurn() && resetPhase === "none" && !isGameFinished, myHand = getViewerHand();
  const orderedOpponents = getOrderedOpponents(allPlayers, viewerName);
  els.returnLobbyBtn.style.display = isGameFinished ? "inline-block" : "none";
  const validSpotKeys = !locked && selectedHandCard && isMyTurn() && !pendingPlacement ? computeValidSpotKeysForCard(boardCells, selectedHandCard, selectedHandCard.rotation || 0, pendingPenaltyCount, myHand.length) : new Set();

  const modeLabel = ffsEnabled ? "FFS" : "通常";
  if (locked) {
    const ownerDevice = sessionState?.sessionCoordinator?.getSnapshot?.()?.ownerDevice || "別端末・別タブ";
    els.statusBannerEl.textContent = `${ownerDevice} で操作中のためロック中：「操作権を引き継ぐ」で奪取できます`;
    els.statusBannerEl.className = "status-banner notice";
  } else if (boardResetNotice) {
    els.statusBannerEl.textContent = boardResetNotice; els.statusBannerEl.className = "status-banner notice";
  } else {
    const pText = pendingPenaltyCount > 0 ? ` / 累積ペナルティ: ${pendingPenaltyCount}枚` : "";
    els.statusBannerEl.textContent = isGameFinished ? `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制・${modeLabel}） / ゲーム終了` : `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制・${modeLabel}） / 山札残り: ${sharedDeck.length}枚 / 手番: ${activePlayerName}${pText}`;
    els.statusBannerEl.className = "status-banner";
  }

  const canInspectHands = finishedViewer || isGameFinished;
  renderOtherPlayersView(els.otherPlayersEl, { viewerName, activePlayerName, maxPlayers: sessionState.maxPlayers, players: allPlayers, turnOrder: allPlayers, orderedOpponents, handsByPlayer, finishedOrder, disconnectedPlayers, canInspectHands, inspectedPlayerName }, viewCallbacks);
  renderSpectatorHandPanel(els.spectatorHandPanelEl, { isSpectating: canInspectHands, inspectedPlayerName, handsByPlayer }, viewCallbacks);
  renderBoardView(els, { boardCells, boardPanX, boardPanY, boardScale, validSpotKeys, dragState, pendingPlacement, lastPlacedCell, isGameFinished, rankings, finishReason, myHandCount: myHand.length }, viewCallbacks);
  renderSideAndHandView(els, { viewerName, activePlayerName, canAct, isFinishedViewer: finishedViewer, spectateChoiceMade, myHand, resetPhase, resetTargetPlayer, selectedResetCardUid, selectedHandCard, pendingPlacement, pendingPenaltyCount, hasDrawnThisTurn, deckCount: sharedDeck.length, dragState, isGameFinished }, viewCallbacks);
}

function loop() { if (!sessionState) return; if (needsRender) { needsRender = false; renderAll(); } renderFrameId = requestAnimationFrame(loop); }

export async function mountGameScreen(config) {
  sessionState = config; exitCallback = config.onExitToLobby || null; clearResetTimer();
  ffsEnabled = Boolean(config.ffsEnabled);
  turnOrder = Array.isArray(config.turnOrder) && config.turnOrder.length > 0 ? [...config.turnOrder] : (Array.isArray(config.players) ? [...config.players] : []);
  boardPanX = 0; boardPanY = 0; boardScale = 1; dragState = null; pendingPlacement = null; selectedHandCard = null;
  disconnectedPlayers = {}; spectateChoiceMade = false; inspectedPlayerName = ""; controllerInfo = null; inputController.reset();
  els.returnLobbyBtn.style.display = "none";
  ensureTakeoverButton();
  if (takeoverBtnEl) takeoverBtnEl.style.display = "none";
  els.roomLabelEl.textContent = `ルーム: ${config.roomCode}`;
  els.playerLabelEl.textContent = ` / プレイヤー: ${config.playerName}（${config.maxPlayers}人・${ffsEnabled ? "FFS" : "通常"}）`;

  await syncController.connect(config, () => {
    const players = getAllPlayers();
    const dealt = dealHandsToPlayers(createDeck(true, { ffsEnabled }), players, INITIAL_HAND_SIZE);
    handsByPlayer = dealt.hands;
    const nextDeck = [...dealt.remainingDeck];
    boardCells = nextDeck.length > 0 ? { [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...nextDeck.shift(), rotation: 0 } } } : {};
    sharedDeck = nextDeck; currentTurnIndex = 0; hasDrawnThisTurn = false; pendingPenaltyCount = 0; lastConnectorName = null;
    lastPlacedCell = nextDeck.length > 0 ? { gx: 0, gy: 0 } : null; boardResetNotice = ""; consecutivePassCount = 0; firstPassPlayerName = null;
    finishedOrder = []; rankings = []; isGameFinished = false; finishReason = ""; resetPhase = "none"; resetTargetPlayer = null; selectedResetCardUid = null; disconnectedPlayers = {};
    void persistGuarded();
  });

  needsRender = true;
  if (renderFrameId) cancelAnimationFrame(renderFrameId);
  renderFrameId = requestAnimationFrame(loop);
}

els.returnLobbyBtn.addEventListener("click", () => { if (isGameFinished) cleanupAndExit(); });
