import {
  INITIAL_HAND_SIZE, cellKey, computeValidSpotKeysForCard, createDeck, dealHandsToPlayers,
  evaluateConnectionAt, findBestPlacementForSelectedCard, hasBlackEdge
} from "./game-rules.js";
import { renderBoardView, renderOtherPlayersView, renderSideAndHandView, renderSpectatorHandPanel } from "./card-view.js";
import { createGameInputController } from "./game-input.js";
import { createGameSyncController, deserializeCard } from "./game-sync.js";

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

let renderFrameId = null, needsRender = true, exitCallback = null, sessionState = null, resetTimerId = null;
let noticeTimerId = null, passBadgeTimers = {};
let ffsEnabled = false, turnOrder = [];
let sharedDeck = [], handsByPlayer = {}, boardCells = {}, currentTurnIndex = 0, hasDrawnThisTurn = false;
let pendingPenaltyCount = 0, lastConnectorName = null, lastPlacedCell = null, boardResetNotice = "";
let consecutivePassCount = 0, firstPassPlayerName = null, finishedOrder = [], rankings = [];
let isGameFinished = false, finishReason = "", resetPhase = "none", resetTargetPlayer = null;
let selectedResetCardUid = null, disconnectedPlayers = {}, selectedHandCard = null;
let passBadges = {};
let passBadgesUntil = {};
  document.getElementById('self-pass-status-badge')?.remove();
let lastPassedPlayerName = null, lastPassAt = 0;
let boardPanX = 0, boardPanY = 0, boardScale = 1, dragState = null, pendingPlacement = null;
let spectateChoiceMade = false, inspectedPlayerName = "", controllerInfo = null;

const requestRender = () => { needsRender = true; };
const clearResetTimer = () => { if (resetTimerId) { clearTimeout(resetTimerId); resetTimerId = null; } };
const clearNoticeTimer = () => { if (noticeTimerId) { clearTimeout(noticeTimerId); noticeTimerId = null; } };
const clearAllPassBadgeTimers = () => {
  Object.values(passBadgeTimers).forEach((id) => clearTimeout(id));
  passBadgeTimers = {};
};

function scheduleNoticeClear() {
  clearNoticeTimer();
  noticeTimerId = setTimeout(() => {
    boardResetNotice = "";
    requestRender();
  }, 2000);
}

function showPassBadge(playerName) {
  if (!playerName || playerName === getViewerName()) return;
  const until = Date.now() + 2000;
  passBadges = { ...passBadges, [playerName]: true };
  passBadgesUntil = { ...passBadgesUntil, [playerName]: until };
  if (passBadgeTimers[playerName]) clearTimeout(passBadgeTimers[playerName]);
  passBadgeTimers[playerName] = setTimeout(() => {
    const nextBadges = { ...passBadges };
    const nextUntil = { ...passBadgesUntil };
    delete nextBadges[playerName];
    delete nextUntil[playerName];
    passBadges = nextBadges;
    passBadgesUntil = nextUntil;
    delete passBadgeTimers[playerName];
    requestRender();
  }, 2000);
  requestRender();
}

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
const isFinishedViewer = () => finishedOrder.includes(getViewerName());

const hasControlLock = () => {
  const mgrSnap = sessionState?.sessionManager?.getSnapshot?.();
  return Boolean(mgrSnap?.locked);
};

const isMyTurn = () => {
  const v = getViewerName();
  return Boolean(
    sessionState &&
    !hasControlLock() &&
    !isGameFinished &&
    !finishedOrder.includes(v) &&
    getActivePlayerName() === v
  );
};
const evaluateConnection = (gx, gy, card, rot) => evaluateConnectionAt(boardCells, gx, gy, card, rot, pendingPenaltyCount, getViewerHand().length);

function getSyncSnapshot() {
  return {
    ffsEnabled,
    turnOrder: getAllPlayers(),
    sharedDeck, handsByPlayer, boardCells, currentTurnIndex, hasDrawnThisTurn, pendingPenaltyCount,
    lastConnectorName, lastPlacedCell, boardResetNotice, consecutivePassCount, firstPassPlayerName,
    finishedOrder, rankings, isGameFinished, finishReason, resetPhase, resetTargetPlayer,
    selectedResetCardUid, lastPassedPlayerName, lastPassAt, disconnectedPlayers: {}
  };
}

const syncController = createGameSyncController({
  getAllPlayers,
  get playerUid() { return sessionState?.playerUid || ""; },
  get sessionId() { return sessionState?.sessionId || sessionState?.tabId || ""; },
  get tabId() { return sessionState?.sessionId || sessionState?.tabId || ""; },
  canWriteController: () => {
    if (hasControlLock()) return false;
    const mgr = sessionState?.sessionManager;
    if (mgr?.canWrite && !mgr.canWrite()) return false;
    return true;
  },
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

function persistGuarded() {
  if (hasControlLock()) return false;
  const mgr = sessionState?.sessionManager;
  if (mgr?.canWrite && !mgr.canWrite()) return false;
  syncController.persist(getSyncSnapshot());
  return true;
}

const releaseDisconnectIfFinished = () => {};

function buildRankings(orderedWinners = [], activeRemaining = []) {
  const players = getAllPlayers(), result = [];
  orderedWinners.forEach((n, idx) => result.push({ rank: idx + 1, name: n, cardCount: handsByPlayer[n]?.length || 0 }));
  activeRemaining.forEach((n) => { if (!result.some((r) => r.name === n)) result.push({ rank: result.length + 1, name: n, cardCount: handsByPlayer[n]?.length || 0 }); });
  return result;
}

function findNextAliveIndex(fromIndex) {
  const players = getAllPlayers();
  let nextIdx = (fromIndex + 1) % Math.max(1, players.length), guard = 0;
  while (finishedOrder.includes(players[nextIdx]) && guard < players.length) { nextIdx = (nextIdx + 1) % players.length; guard += 1; }
  return nextIdx;
}

function advanceTurn(nextPenalty = 0, fromIndex = currentTurnIndex) {
  if (hasControlLock()) return;
  currentTurnIndex = findNextAliveIndex(fromIndex);
  hasDrawnThisTurn = false; pendingPenaltyCount = Math.max(0, Number(nextPenalty) || 0);
  pendingPlacement = null; selectedHandCard = null; dragState = null;
  persistGuarded();
  requestRender();
}

function finalizeOnDeckEmpty(reason) {
  const players = getAllPlayers();
  const active = players.filter((n) => !finishedOrder.includes(n));
  active.sort((a, b) => (handsByPlayer[a]?.length || 0) - (handsByPlayer[b]?.length || 0));
  rankings = buildRankings(finishedOrder, active);
  isGameFinished = true;
  finishReason = reason;
  clearResetTimer();
  resetPhase = "none";
  pendingPlacement = null;
  selectedHandCard = null;
  dragState = null;
}

function finishIfSoloRemaining(viewer, nextOrder) {
  const remaining = getAllPlayers().filter((n) => !nextOrder.includes(n));
  if (remaining.length <= 1) {
    rankings = buildRankings(nextOrder, remaining);
    isGameFinished = true;
    finishReason = `${viewer} があがり、残りが1人になったため順位を確定しました。`;
    clearResetTimer();
    resetPhase = "none";
  }
}

function hasAnyValidSpotForHands(cells, handsMap) {
  const entries = Object.values(cells || {});
  if (entries.length === 0) return true;
  const candidateCoords = new Map();
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const entry of entries) {
    for (const [dx, dy] of dirs) {
      const gx = entry.gx + dx;
      const gy = entry.gy + dy;
      const k = cellKey(gx, gy);
      if (!cells[k] && !candidateCoords.has(k)) {
        candidateCoords.set(k, { gx, gy });
      }
    }
  }
  if (candidateCoords.size === 0) return false;
  const allHands = Object.values(handsMap || {}).flat();
  if (allHands.length === 0) return true;
  const effectivePenalty = Number(pendingPenaltyCount) || 0;
  for (const card of allHands) {
    if (effectivePenalty > 0 && !(card && card.num > 0)) continue;
    for (let rot = 0; rot < 4; rot++) {
      for (const { gx, gy } of candidateCoords.values()) {
        const res = evaluateConnectionAt(cells, gx, gy, card, rot, effectivePenalty, allHands.length);
        if (res?.isValid) return true;
      }
    }
  }
  return false;
}

function confirmPendingPlacement() {
  if (hasControlLock() || !pendingPlacement || !pendingPlacement.isValidConnection) return;
  const viewer = getViewerName();
  const hand = [...getViewerHand()];
  const idx = hand.findIndex((c) => c.uid === pendingPlacement.card.uid);
  if (idx === -1) return;
  const [placedCard] = hand.splice(idx, 1);
  const key = cellKey(pendingPlacement.gx, pendingPlacement.gy);
  const nextBoard = {
    ...boardCells,
    [key]: { gx: pendingPlacement.gx, gy: pendingPlacement.gy, card: { ...placedCard, rotation: pendingPlacement.rotation } }
  };
  const nextHands = { ...handsByPlayer, [viewer]: hand };
  boardCells = nextBoard;
  handsByPlayer = nextHands;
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
    persistGuarded();
    requestRender();
    if (!isGameFinished) advanceTurn(0);
    return;
  }

  const outgoingPenalty = placedCard.num > 0 ? pendingPenaltyCount + placedCard.num : 0;

  if (!hasAnyValidSpotForHands(nextBoard, nextHands)) {
    const players = getAllPlayers();
    const viewerIdx = players.indexOf(viewer);
    boardResetNotice = `${viewer} さんが閉じ切りました。2秒後にカード選択へ進みます。`;
    scheduleNoticeClear();
    persistGuarded();
    requestRender();
    clearResetTimer();
    resetTimerId = setTimeout(() => {
      resetTimerId = null;
      if (!sessionState || hasControlLock() || isGameFinished) return;
      boardCells = {};
      boardPanX = 0;
      boardPanY = 0;
      boardScale = 1;
      lastPlacedCell = null;
      hasDrawnThisTurn = false;
      pendingPenaltyCount = outgoingPenalty;
      currentTurnIndex = viewerIdx >= 0 ? viewerIdx : currentTurnIndex;
      resetPhase = "selecting_card";
      resetTargetPlayer = viewer;
      selectedResetCardUid = null;
      boardResetNotice = `${viewer} さんが閉じ切りました。新しく開始する1枚を手札から選択してください。`;
      scheduleNoticeClear();
      persistGuarded();
      requestRender();
    }, 2000);
    return;
  }

  pendingPenaltyCount = 0;
  advanceTurn(outgoingPenalty);
}

function performPassForPlayer(viewer) {
  if (hasControlLock()) return;
  lastPassedPlayerName = viewer;
  lastPassAt = Math.max(Date.now(), lastPassAt + 1);
  if (!firstPassPlayerName) firstPassPlayerName = viewer;
  consecutivePassCount += 1;
  const aliveCount = getAllPlayers().filter((n) => !finishedOrder.includes(n)).length;
  if (aliveCount > 0 && consecutivePassCount >= aliveCount) {
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    clearResetTimer();
    boardResetNotice = "全員がパスしたため、2秒後に場を流して山札から1枚出します。";
    scheduleNoticeClear();
    persistGuarded();
    requestRender();
    resetTimerId = setTimeout(() => {
      resetTimerId = null;
      if (!sessionState || hasControlLock() || isGameFinished) return;
      boardCells = {};
      boardPanX = 0;
      boardPanY = 0;
      boardScale = 1;
      lastPlacedCell = null;
      hasDrawnThisTurn = false;
      pendingPenaltyCount = 0;
      pendingPlacement = null;
      selectedHandCard = null;
      dragState = null;
      resetPhase = "none";
      resetTargetPlayer = null;
      selectedResetCardUid = null;

      const nextDeck = [...sharedDeck];
      if (nextDeck.length > 0) {
        const starterCard = nextDeck.shift();
        boardCells = { [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...starterCard, rotation: 0 } } };
        lastPlacedCell = { gx: 0, gy: 0 };
        sharedDeck = nextDeck;
        boardResetNotice = "全員がパスしたため場を流し、山札から1枚場に出しました。";
        scheduleNoticeClear();
        if (nextDeck.length === 0) {
          finalizeOnDeckEmpty("最後の山札を場に出したため、手札が少ない順に順位を決定しました。");
          persistGuarded();
          requestRender();
          return;
        }
      } else {
        finalizeOnDeckEmpty("山札がなくなったため、手札が少ない順に順位を決定しました。");
        persistGuarded();
        requestRender();
        return;
      }
      advanceTurn(0);
    }, 2000);
    return;
  }
  advanceTurn(pendingPenaltyCount);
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
  const nextNotice = raw.boardResetNotice || "";
  if (nextNotice && nextNotice !== boardResetNotice) {
    boardResetNotice = nextNotice;
    scheduleNoticeClear();
  } else if (!nextNotice) {
    boardResetNotice = "";
  }
  consecutivePassCount = Number(raw.consecutivePassCount) || 0;
  firstPassPlayerName = raw.firstPassPlayerName || null; finishedOrder = Array.isArray(raw.finishedOrder) ? raw.finishedOrder : [];
  rankings = Array.isArray(raw.rankings) ? raw.rankings : []; isGameFinished = Boolean(raw.isGameFinished);
  finishReason = raw.finishReason || ""; resetPhase = raw.resetPhase || "none"; resetTargetPlayer = raw.resetTargetPlayer || null;
  selectedResetCardUid = raw.selectedResetCardUid || null;
  const remotePassName = raw.lastPassedPlayerName || null;
  const remotePassAt = Number(raw.lastPassAt) || 0;
  if (remotePassName && remotePassAt > 0 && remotePassAt !== lastPassAt) {
    lastPassedPlayerName = remotePassName;
    lastPassAt = remotePassAt;
    if (remotePassName !== getViewerName() && (Date.now() - remotePassAt < 5000 || remotePassAt > 0)) {
      showPassBadge(remotePassName);
    }
  }
  disconnectedPlayers = {};
  if (isGameFinished || resetPhase === "selecting_card" || hasControlLock()) {
    pendingPlacement = null;
    selectedHandCard = null;
    dragState = null;
  }
  requestRender();
}

const inputController = createGameInputController(els, {
  isSessionActive: () => Boolean(sessionState) && !hasControlLock(), isGameFinished: () => isGameFinished,
  getViewState: () => ({ boardPanX, boardPanY, boardScale }),
  setBoardPan: (x, y) => { if (!hasControlLock()) { boardPanX = x; boardPanY = y; requestRender(); } },
  setBoardScale: (s) => { if (!hasControlLock()) { boardScale = s; requestRender(); } },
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
    if (hasControlLock() || resetPhase !== "selecting_card" || isFinishedViewer()) return false;
    if (!resetTargetPlayer || getViewerName() === resetTargetPlayer) {
      selectedResetCardUid = selectedResetCardUid === card.uid ? null : card.uid;
      persistGuarded();
      requestRender();
    }
    return true;
  },
  canDragOrSelectHandCard: () => !hasControlLock() && isMyTurn() && resetPhase === "none" && !pendingPlacement,
  getEffectiveCardRotation: (card) => (selectedHandCard?.uid === card.uid ? selectedHandCard.rotation || 0 : card.rotation || 0),
  getDragState: () => dragState, setDragState: (d) => { dragState = hasControlLock() ? null : d; }, clearSelectedHandCard: () => { selectedHandCard = null; },
  evaluateDragCell: (gx, gy, card) => evaluateConnection(gx, gy, card, card.rotation || 0),
  toggleSelectHandCard: () => { if (!hasControlLock()) requestRender(); },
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
  clearResetTimer();
  clearNoticeTimer();
  clearAllPassBadgeTimers();
  passBadges = {};
  syncController.detach();
  if (renderFrameId) { cancelAnimationFrame(renderFrameId); renderFrameId = null; }
  needsRender = false; dragState = null; pendingPlacement = null; selectedHandCard = null; inspectedPlayerName = ""; spectateChoiceMade = false;
  controllerInfo = null;
  turnOrder = []; ffsEnabled = false;
  inputController.reset(); sessionState = null;
  if (typeof exitCallback === "function") exitCallback();
}

function leaveAsWinnerOrSpectator() {
  if (hasControlLock()) return;
  syncController.releaseDisconnect();
  cleanupAndExit();
}

const viewCallbacks = {
  onInspectPlayer: (name) => { if (!hasControlLock()) { inspectedPlayerName = inspectedPlayerName === name ? "" : name; requestRender(); } },
  onCloseInspect: () => { if (!hasControlLock()) { inspectedPlayerName = ""; requestRender(); } },
  onChooseSpectate: () => { if (!hasControlLock()) { spectateChoiceMade = true; inspectedPlayerName = getOrderedOpponents(getAllPlayers(), getViewerName())[0] || ""; requestRender(); } },
  onLeaveAsWinner: leaveAsWinnerOrSpectator,
  onLeaveFinishedGame: () => { if (!hasControlLock()) cleanupAndExit(); },
  onHandCardPointerDown: (ev, card) => { if (!hasControlLock()) inputController.handleHandCardPointerDown(ev, card); },
  onRotateSelected: (delta) => { if (!hasControlLock() && selectedHandCard) { selectedHandCard = { ...selectedHandCard, rotation: (((selectedHandCard.rotation || 0) + delta) % 4 + 4) % 4 }; requestRender(); } },
  onPlaceSelected: () => {
    if (hasControlLock() || !selectedHandCard || !isMyTurn()) return;
    const rot = selectedHandCard.rotation || 0, best = findBestPlacementForSelectedCard(boardCells, selectedHandCard, rot, pendingPenaltyCount, getViewerHand().length);
    if (!best || boardCells[cellKey(best.gx, best.gy)]) return;
    pendingPlacement = { card: { ...selectedHandCard, rotation: rot }, gx: best.gx, gy: best.gy, rotation: rot, isValidConnection: best.evalResult.isValid, reason: best.evalResult.reason };
    selectedHandCard = null; requestRender();
  },
  onUnselectCard: () => { if (!hasControlLock()) { selectedHandCard = null; requestRender(); } },
  onRotatePending: (delta) => {
    if (hasControlLock() || !pendingPlacement) return;
    pendingPlacement.rotation = (((pendingPlacement.rotation + delta) % 4) + 4) % 4;
    const res = evaluateConnection(pendingPlacement.gx, pendingPlacement.gy, pendingPlacement.card, pendingPlacement.rotation);
    pendingPlacement.isValidConnection = res.isValid; pendingPlacement.reason = res.reason; requestRender();
  },
  onCancelPending: () => { if (!hasControlLock()) { pendingPlacement = null; dragState = null; requestRender(); } },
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
    persistGuarded(); requestRender();
  },
  onPenaltyDraw: () => {
    if (hasControlLock() || !isMyTurn() || pendingPlacement || pendingPenaltyCount <= 0 || resetPhase !== "none") return;
    const viewer = getViewerName(), nextDeck = [...sharedDeck], count = Math.min(pendingPenaltyCount, nextDeck.length), hand = [...getViewerHand()];
    let drewLast = false;
    for (let i = 0; i < count; i++) { if (nextDeck.length === 1) drewLast = true; hand.push(nextDeck.shift()); }
    sharedDeck = nextDeck; handsByPlayer = { ...handsByPlayer, [viewer]: hand }; pendingPenaltyCount = 0;
    if (drewLast) finalizeOnDeckEmpty(`最後の山札を ${viewer} が引いたため、手札が少ない順に順位を決定しました。`);
    persistGuarded(); requestRender();
  },
  onPassTurn: () => { if (!hasControlLock() && isMyTurn() && hasDrawnThisTurn && !pendingPlacement && pendingPenaltyCount === 0 && resetPhase === "none") performPassForPlayer(getViewerName()); },
  onConfirmResetCard: () => {
    if (hasControlLock() || isGameFinished || resetPhase !== "selecting_card" || !selectedResetCardUid || isFinishedViewer()) return;
    const viewer = getViewerName(), hand = getViewerHand(), chosen = hand.find((c) => c.uid === selectedResetCardUid);
    if (!chosen) return;
    if (hand.length === 1 && hasBlackEdge(chosen)) { boardResetNotice = "スペシャルを含むカードではあがれません。別のカードを選択してください。"; scheduleNoticeClear(); persistGuarded(); requestRender(); return; }
    handsByPlayer = { ...handsByPlayer, [viewer]: hand.filter((c) => c.uid !== chosen.uid) };
    boardCells = { [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...chosen, rotation: 0 } } };
    lastPlacedCell = { gx: 0, gy: 0 };
    lastConnectorName = viewer;
    consecutivePassCount = 0; firstPassPlayerName = null; resetPhase = "none"; resetTargetPlayer = null; selectedResetCardUid = null; selectedHandCard = null; pendingPlacement = null; boardResetNotice = "";
    clearNoticeTimer();
    const players = getAllPlayers();
    const viewerIdx = players.indexOf(viewer);
    const baseIdx = viewerIdx >= 0 ? viewerIdx : currentTurnIndex;
    const nextPenalty = chosen.num > 0 ? pendingPenaltyCount + Number(chosen.num) : pendingPenaltyCount;
    if (handsByPlayer[viewer].length === 0) {
      const nextOrder = finishedOrder.includes(viewer) ? [...finishedOrder] : [...finishedOrder, viewer];
      finishedOrder = nextOrder;
      finishIfSoloRemaining(viewer, nextOrder);
      persistGuarded();
      requestRender();
      if (!isGameFinished) advanceTurn(0, baseIdx);
      return;
    }
    advanceTurn(nextPenalty, baseIdx);
  },
  onClearResetCard: () => { if (hasControlLock()) return; selectedResetCardUid = null; persistGuarded(); requestRender(); }
};

function syncPassBadgesInDom() {
  const viewerName = getViewerName();
  if (!els.otherPlayersEl) return;
  const now = Date.now();
  const cards = els.otherPlayersEl.querySelectorAll(".other-player-card");
  cards.forEach((cardEl) => {
    const titleEl = cardEl.querySelector(".other-player-title");
    const titleText = (titleEl?.textContent || cardEl.textContent || "").trim();
    const playerName = cardEl.dataset.playerName || "";
    const matchedName =
      (playerName && playerName !== viewerName && passBadges[playerName] && (passBadgesUntil[playerName] || 0) > now)
        ? playerName
        : Object.keys(passBadges).find(
            (name) => name !== viewerName && passBadges[name] && (passBadgesUntil[name] || 0) > now && titleText.includes(name)
          );
    let badgeEl = cardEl.querySelector(".pass-status-badge");
    if (matchedName) {
      cardEl.style.position = "relative";
      cardEl.style.paddingRight = "52px";
      if (!badgeEl) {
        badgeEl = document.createElement("span");
        badgeEl.className = "pass-status-badge";
        badgeEl.textContent = "パス";
        cardEl.appendChild(badgeEl);
      }
    } else {
      cardEl.style.paddingRight = "";
      if (badgeEl) badgeEl.remove();
    }
  });
}

function renderAll() {
  if (!sessionState) return;
  const locked = hasControlLock();

  const allPlayers = getAllPlayers();
  const viewerName = getViewerName(), activePlayerName = getActivePlayerName(), finishedViewer = isFinishedViewer();
  const canAct = !locked && isMyTurn() && resetPhase === "none" && !isGameFinished, myHand = getViewerHand();
  const orderedOpponents = getOrderedOpponents(allPlayers, viewerName);
  els.returnLobbyBtn.style.display = isGameFinished && !locked ? "inline-block" : "none";
  const validSpotKeys = !locked && selectedHandCard && isMyTurn() && !pendingPlacement ? computeValidSpotKeysForCard(boardCells, selectedHandCard, selectedHandCard.rotation || 0, pendingPenaltyCount, myHand.length) : new Set();

  const modeLabel = ffsEnabled ? "FFS" : "通常";
  if (locked) {
    els.statusBannerEl.textContent = "別の端末・タブでログインされたため、この端末の操作はすべて停止しています。";
    els.statusBannerEl.className = "status-banner notice";
  } else if (boardResetNotice) {
    els.statusBannerEl.textContent = boardResetNotice; els.statusBannerEl.className = "status-banner notice";
  } else {
    const pText = pendingPenaltyCount > 0 ? ` / 累積ペナルティ: ${pendingPenaltyCount}枚` : "";
    els.statusBannerEl.textContent = isGameFinished ? `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制・${modeLabel}） / ゲーム終了` : `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制・${modeLabel}） / 山札残り: ${sharedDeck.length}枚 / 手番: ${activePlayerName}${pText}`;
    els.statusBannerEl.className = "status-banner";
  }

  const canInspectHands = !locked && (finishedViewer || isGameFinished);
  renderOtherPlayersView(els.otherPlayersEl, { viewerName, activePlayerName, maxPlayers: sessionState.maxPlayers, players: allPlayers, turnOrder: allPlayers, orderedOpponents, handsByPlayer, finishedOrder, disconnectedPlayers, canInspectHands, inspectedPlayerName }, viewCallbacks);
  syncPassBadgesInDom();
  renderSpectatorHandPanel(els.spectatorHandPanelEl, { isSpectating: canInspectHands, inspectedPlayerName, handsByPlayer }, viewCallbacks);
  renderBoardView(els, { boardCells, boardPanX, boardPanY, boardScale, validSpotKeys, dragState, pendingPlacement, lastPlacedCell, isGameFinished, rankings, finishReason, myHandCount: myHand.length }, viewCallbacks);
  renderSideAndHandView(els, { viewerName, activePlayerName, canAct, isFinishedViewer: finishedViewer, spectateChoiceMade, myHand, resetPhase, resetTargetPlayer, selectedResetCardUid, selectedHandCard, pendingPlacement, pendingPenaltyCount, hasDrawnThisTurn, deckCount: sharedDeck.length, dragState, isGameFinished }, viewCallbacks);
}

function loop() { if (!sessionState) return; if (needsRender) { needsRender = false; renderAll(); } renderFrameId = requestAnimationFrame(loop); }

export async function mountGameScreen(config) {
  sessionState = config; exitCallback = config.onExitToLobby || null; clearResetTimer(); clearNoticeTimer(); clearAllPassBadgeTimers(); passBadges = {};
  ffsEnabled = Boolean(config.ffsEnabled);
  turnOrder = Array.isArray(config.turnOrder) && config.turnOrder.length > 0 ? [...config.turnOrder] : (Array.isArray(config.players) ? [...config.players] : []);
  boardPanX = 0; boardPanY = 0; boardScale = 1; dragState = null; pendingPlacement = null; selectedHandCard = null;
  disconnectedPlayers = {}; spectateChoiceMade = false; inspectedPlayerName = ""; controllerInfo = null; inputController.reset();
  els.returnLobbyBtn.style.display = "none";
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
    persistGuarded();
  });

  needsRender = true;
  if (renderFrameId) cancelAnimationFrame(renderFrameId);
  renderFrameId = requestAnimationFrame(loop);
}

els.returnLobbyBtn.addEventListener("click", () => { if (isGameFinished && !hasControlLock()) cleanupAndExit(); });
