import {
  ref,
  get,
  update,
  onValue,
  onDisconnect
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import {
  INITIAL_HAND_SIZE,
  cellKey,
  computeValidSpotKeysForCard,
  createDeck,
  dealHandsToPlayers,
  evaluateConnectionAt,
  findBestPlacementForSelectedCard,
  hasAnyPhysicalConnectionSpot,
  hasBlackEdge
} from "./game-rules.js";
import {
  renderBoardView,
  renderOtherPlayersView,
  renderSideAndHandView,
  renderSpectatorHandPanel
} from "./card-view.js";
import { createGameInputController } from "./game-input.js";

const els = {
  roomLabelEl: document.getElementById("game-room-label"),
  playerLabelEl: document.getElementById("game-player-label"),
  returnLobbyBtn: document.getElementById("return-lobby-btn"),
  otherPlayersEl: document.getElementById("other-players-container"),
  statusBannerEl: document.getElementById("game-status-banner"),
  spectatorHandPanelEl: document.getElementById("spectator-hand-panel"),
  boardViewportEl: document.getElementById("board-viewport"),
  boardWorldEl: document.getElementById("board-world"),
  offscreenIndicatorEl: document.getElementById("offscreen-indicator"),
  pendingPopoverEl: document.getElementById("pending-popover"),
  rankingOverlayEl: document.getElementById("ranking-overlay"),
  sideActionPanelEl: document.getElementById("side-action-panel"),
  handLabelEl: document.getElementById("hand-label"),
  handViewportEl: document.getElementById("hand-viewport"),
  handLeftBtn: document.getElementById("hand-scroll-left-btn"),
  handRightBtn: document.getElementById("hand-scroll-right-btn"),
  floatingDragCardEl: document.getElementById("floating-drag-card")
};

let renderFrameId = null;
let needsRender = true;
let exitCallback = null;
let sessionState = null;
let dbInstance = null;
let unsubscribeGameState = null;
let disconnectRef = null;

let sharedDeck = [];
let handsByPlayer = {};
let boardCells = {};
let currentTurnIndex = 0;
let hasDrawnThisTurn = false;
let pendingPenaltyCount = 0;
let lastConnectorName = null;
let lastPlacedCell = null;
let boardResetNotice = "";
let consecutivePassCount = 0;
let firstPassPlayerName = null;
let finishedOrder = [];
let rankings = [];
let isGameFinished = false;
let finishReason = "";
let resetPhase = "none";
let resetTargetPlayer = null;
let selectedResetCardUid = null;
let disconnectedPlayers = {};
let resetTimerId = null;

let selectedHandCard = null;
let boardPanX = 0;
let boardPanY = 0;
let boardScale = 1;
let dragState = null;
let pendingPlacement = null;
let spectateChoiceMade = false;
let inspectedPlayerName = "";

const requestRender = () => {
  needsRender = true;
};

function clearResetTimer() {
  if (resetTimerId) {
    clearTimeout(resetTimerId);
    resetTimerId = null;
  }
}

function getAllPlayers() {
  if (!sessionState) return [];
  return Array.isArray(sessionState.players) && sessionState.players.length > 0
    ? sessionState.players
    : [sessionState.playerName || "Player"];
}

function getActivePlayerName() {
  const players = getAllPlayers();
  if (players.length === 0) return sessionState?.playerName || "Player";
  return players[currentTurnIndex % players.length];
}

function getViewerName() {
  return sessionState?.playerName || getActivePlayerName();
}

function getViewerHand() {
  return handsByPlayer[getViewerName()] || [];
}

function isDisconnected(name) {
  return Boolean(disconnectedPlayers && disconnectedPlayers[name]);
}

function isFinishedViewer() {
  return finishedOrder.includes(getViewerName());
}

function isMyTurn() {
  const viewer = getViewerName();
  return Boolean(
    sessionState &&
    !isGameFinished &&
    !isDisconnected(viewer) &&
    !finishedOrder.includes(viewer) &&
    getActivePlayerName() === viewer
  );
}

function isAutoHandler() {
  const players = getAllPlayers();
  const firstAlive = players.find((p) => !isDisconnected(p));
  return Boolean(firstAlive && firstAlive === getViewerName());
}

function releaseDisconnectIfFinished() {
  if (disconnectRef && isFinishedViewer()) {
    onDisconnect(disconnectRef).cancel().catch(() => {});
    disconnectRef = null;
  }
}

function evaluateConnection(gx, gy, card, rotation) {
  return evaluateConnectionAt(boardCells, gx, gy, card, rotation, pendingPenaltyCount, getViewerHand().length);
}

function serializeCard(card) {
  if (!card) return null;
  return {
    uid: card.uid || "",
    id: card.id || 0,
    num: card.num || 0,
    edges: card.edges || { top: 0, right: 0, bottom: 0, left: 0 },
    raw: Array.isArray(card.raw) ? [...card.raw] : [0, 0, 0, 0, 0],
    rotation: typeof card.rotation === "number" ? card.rotation : 0
  };
}

function deserializeCard(card) {
  if (!card) return null;
  const raw = Array.isArray(card.raw) ? card.raw : [0, 0, 0, 0, 0];
  return {
    uid: card.uid || `card_${Math.random().toString(36).slice(2, 8)}`,
    id: card.id || 0,
    num: typeof card.num === "number" ? card.num : raw[0] || 0,
    edges: card.edges || { top: raw[1] || 0, right: raw[2] || 0, bottom: raw[3] || 0, left: raw[4] || 0 },
    raw: [...raw],
    rotation: typeof card.rotation === "number" ? card.rotation : 0
  };
}

function buildRankings(orderedWinners = [], activeRemaining = []) {
  const players = getAllPlayers();
  const lastRank = players.length;
  const result = [];

  orderedWinners.forEach((name, idx) => {
    if (!isDisconnected(name)) {
      result.push({ rank: idx + 1, name, cardCount: handsByPlayer[name]?.length || 0 });
    }
  });

  activeRemaining.forEach((name) => {
    if (!isDisconnected(name) && !result.some((r) => r.name === name)) {
      result.push({ rank: result.length + 1, name, cardCount: handsByPlayer[name]?.length || 0 });
    }
  });

  players.forEach((name) => {
    if (isDisconnected(name) && !result.some((r) => r.name === name)) {
      result.push({ rank: lastRank, name, cardCount: handsByPlayer[name]?.length || 0 });
    }
  });

  return result;
}

function persistSharedGameState() {
  if (!dbInstance || !sessionState?.roomCode) return;
  const players = getAllPlayers();
  const serializedHands = {};
  for (const name of players) {
    serializedHands[name] = (handsByPlayer[name] || []).map(serializeCard);
  }
  const serializedBoard = {};
  for (const [k, entry] of Object.entries(boardCells)) {
    if (entry) serializedBoard[k] = { gx: entry.gx, gy: entry.gy, card: serializeCard(entry.card) };
  }

  update(ref(dbInstance, `rooms/${sessionState.roomCode}/gameState`), {
    sharedDeck: sharedDeck.map(serializeCard),
    handsByPlayer: serializedHands,
    boardCells: serializedBoard,
    currentTurnIndex,
    hasDrawnThisTurn,
    pendingPenaltyCount,
    lastConnectorName: lastConnectorName || "",
    lastPlacedCell: lastPlacedCell ? { gx: lastPlacedCell.gx, gy: lastPlacedCell.gy } : null,
    boardResetNotice: boardResetNotice || "",
    consecutivePassCount,
    firstPassPlayerName: firstPassPlayerName || "",
    finishedOrder,
    rankings,
    isGameFinished,
    finishReason: finishReason || "",
    resetPhase,
    resetTargetPlayer: resetTargetPlayer || "",
    selectedResetCardUid: selectedResetCardUid || "",
    disconnectedPlayers
  }).catch((err) => console.error("Firebase sync error:", err));
}

function finalizeOnDeckEmpty(reasonText) {
  if (isGameFinished) return;
  const players = getAllPlayers();
  const alive = players.filter((p) => !isDisconnected(p) && !finishedOrder.includes(p));
  const sortedAlive = [...alive].sort((a, b) => {
    const diff = (handsByPlayer[a]?.length || 0) - (handsByPlayer[b]?.length || 0);
    return diff !== 0 ? diff : players.indexOf(a) - players.indexOf(b);
  });
  finishedOrder = [...finishedOrder.filter((p) => !isDisconnected(p)), ...sortedAlive];
  rankings = buildRankings(finishedOrder, []);
  isGameFinished = true;
  finishReason = reasonText;
  clearResetTimer();
  resetPhase = "none";
  pendingPlacement = null;
  selectedHandCard = null;
}

function findNextAliveIndex(fromIndex) {
  const players = getAllPlayers();
  let nextIdx = (fromIndex + 1) % Math.max(1, players.length);
  let guard = 0;
  while ((finishedOrder.includes(players[nextIdx]) || isDisconnected(players[nextIdx])) && guard < players.length) {
    nextIdx = (nextIdx + 1) % players.length;
    guard += 1;
  }
  return nextIdx;
}

function advanceTurn(nextPenalty = 0) {
  currentTurnIndex = findNextAliveIndex(currentTurnIndex);
  hasDrawnThisTurn = false;
  pendingPenaltyCount = nextPenalty;
  pendingPlacement = null;
  selectedHandCard = null;
  dragState = null;
  persistSharedGameState();
  requestRender();
}

function handleDisconnectedPlayersCheck() {
  if (!sessionState || isGameFinished || !isAutoHandler()) return;
  const players = getAllPlayers();
  const activePlaying = players.filter((p) => !isDisconnected(p) && !finishedOrder.includes(p));

  if (activePlaying.length <= 1) {
    rankings = buildRankings(finishedOrder.filter((p) => !isDisconnected(p)), activePlaying);
    isGameFinished = true;
    finishReason = "順位が確定しました（退出者は最下位・勝ち抜け者は順位維持）。";
    clearResetTimer();
    resetPhase = "none";
    pendingPlacement = null;
    selectedHandCard = null;
    persistSharedGameState();
    requestRender();
    return;
  }

  const currentActive = getActivePlayerName();
  if (isDisconnected(currentActive)) {
    boardResetNotice = `${currentActive} は退出したため最下位となり、次のプレイヤーへ手番が移ります。`;
    advanceTurn(pendingPenaltyCount);
  }
}

function performPassForPlayer(targetName) {
  const players = getAllPlayers();
  const activeCount = Math.max(1, players.filter((n) => !finishedOrder.includes(n) && !isDisconnected(n)).length);
  if (consecutivePassCount === 0 || !firstPassPlayerName || isDisconnected(firstPassPlayerName)) {
    firstPassPlayerName = targetName;
  }
  consecutivePassCount += 1;

  if (consecutivePassCount >= activeCount) {
    const firstIdx = players.indexOf(firstPassPlayerName);
    boardCells = {};
    lastPlacedCell = null;
    boardPanX = 0;
    boardPanY = 0;
    boardScale = 1;
    const drewLast = sharedDeck.length === 1;
    if (sharedDeck.length > 0) {
      boardCells[cellKey(0, 0)] = { gx: 0, gy: 0, card: { ...sharedDeck.shift(), rotation: 0 } };
      lastPlacedCell = { gx: 0, gy: 0 };
    }
    if (firstIdx >= 0 && !isDisconnected(players[firstIdx]) && !finishedOrder.includes(players[firstIdx])) {
      currentTurnIndex = firstIdx;
    } else {
      currentTurnIndex = findNextAliveIndex(currentTurnIndex);
    }
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    hasDrawnThisTurn = false;
    pendingPenaltyCount = 0;
    boardResetNotice = `パスが1周したため盤面をリセットしました。${players[currentTurnIndex]} から置いてください。`;
    if (drewLast) finalizeOnDeckEmpty("最後の山札が引かれたため、手札が少ない順に順位を決定しました。");
    persistSharedGameState();
    requestRender();
    return;
  }
  boardResetNotice = "";
  advanceTurn(0);
}

function applySnapshot(raw) {
  if (!raw || typeof raw !== "object") return;
  sharedDeck = Array.isArray(raw.sharedDeck) ? raw.sharedDeck.map(deserializeCard).filter(Boolean) : [];
  const nextHands = {};
  for (const name of getAllPlayers()) {
    const list = raw.handsByPlayer?.[name];
    nextHands[name] = Array.isArray(list) ? list.map(deserializeCard).filter(Boolean) : [];
  }
  handsByPlayer = nextHands;

  const nextBoard = {};
  if (raw.boardCells && typeof raw.boardCells === "object") {
    for (const [k, entry] of Object.entries(raw.boardCells)) {
      if (entry?.card) nextBoard[k] = { gx: Number(entry.gx) || 0, gy: Number(entry.gy) || 0, card: deserializeCard(entry.card) };
    }
  }
  boardCells = nextBoard;

  currentTurnIndex = Number(raw.currentTurnIndex) || 0;
  hasDrawnThisTurn = Boolean(raw.hasDrawnThisTurn);
  pendingPenaltyCount = Number(raw.pendingPenaltyCount) || 0;
  lastConnectorName = raw.lastConnectorName || null;
  lastPlacedCell = raw.lastPlacedCell && typeof raw.lastPlacedCell.gx === "number"
    ? { gx: Number(raw.lastPlacedCell.gx), gy: Number(raw.lastPlacedCell.gy) }
    : null;
  boardResetNotice = raw.boardResetNotice || "";
  consecutivePassCount = Number(raw.consecutivePassCount) || 0;
  firstPassPlayerName = raw.firstPassPlayerName || null;
  finishedOrder = Array.isArray(raw.finishedOrder) ? raw.finishedOrder : [];
  rankings = Array.isArray(raw.rankings) ? raw.rankings : [];
  isGameFinished = Boolean(raw.isGameFinished);
  finishReason = raw.finishReason || "";
  resetPhase = raw.resetPhase || "none";
  resetTargetPlayer = raw.resetTargetPlayer || null;
  selectedResetCardUid = raw.selectedResetCardUid || null;
  disconnectedPlayers = raw.disconnectedPlayers && typeof raw.disconnectedPlayers === "object" ? { ...raw.disconnectedPlayers } : {};

  releaseDisconnectIfFinished();
  handleDisconnectedPlayersCheck();
  requestRender();
}

const inputController = createGameInputController(els, {
  isSessionActive: () => Boolean(sessionState),
  isGameFinished: () => isGameFinished,
  getViewState: () => ({ boardPanX, boardPanY, boardScale }),
  setBoardPan: (x, y) => { boardPanX = x; boardPanY = y; requestRender(); },
  setBoardScale: (s) => { boardScale = s; requestRender(); },
  canPlaceSelectedOnBoard: () => Boolean(selectedHandCard && isMyTurn() && !pendingPlacement && resetPhase === "none"),
  hasBoardCardAt: (k) => Boolean(boardCells[k]),
  placeSelectedCardAt: (gx, gy) => {
    const rot = selectedHandCard.rotation || 0;
    const evalResult = evaluateConnection(gx, gy, selectedHandCard, rot);
    pendingPlacement = { card: { ...selectedHandCard, rotation: rot }, gx, gy, rotation: rot, isValidConnection: evalResult.isValid, reason: evalResult.reason };
    selectedHandCard = null;
    requestRender();
  },
  trySelectResetCard: (card) => {
    if (resetPhase !== "selecting_card" || isDisconnected(getViewerName()) || isFinishedViewer()) return false;
    if (!resetTargetPlayer || getViewerName() === resetTargetPlayer) {
      selectedResetCardUid = selectedResetCardUid === card.uid ? null : card.uid;
      persistSharedGameState();
      requestRender();
    }
    return true;
  },
  canDragOrSelectHandCard: () => isMyTurn() && resetPhase === "none" && !pendingPlacement,
  getEffectiveCardRotation: (card) => (selectedHandCard?.uid === card.uid ? selectedHandCard.rotation || 0 : card.rotation || 0),
  getDragState: () => dragState,
  setDragState: (d) => { dragState = d; },
  clearSelectedHandCard: () => { selectedHandCard = null; },
  evaluateDragCell: (gx, gy, card) => evaluateConnection(gx, gy, card, card.rotation || 0),
  toggleSelectHandCard: (card) => {
    selectedHandCard = selectedHandCard?.uid === card.uid ? null : { ...card, rotation: card.rotation || 0 };
    requestRender();
  },
  createPendingFromDrop: (card, gx, gy) => {
    const rot = card.rotation || 0;
    const evalResult = evaluateConnection(gx, gy, card, rot);
    pendingPlacement = { card, gx, gy, rotation: rot, isValidConnection: evalResult.isValid, reason: evalResult.reason };
    requestRender();
  },
  requestRender
});

function cleanupAndExit() {
  clearResetTimer();
  if (disconnectRef) {
    onDisconnect(disconnectRef).cancel().catch(() => {});
    disconnectRef = null;
  }
  if (typeof unsubscribeGameState === "function") {
    unsubscribeGameState();
    unsubscribeGameState = null;
  }
  if (renderFrameId) {
    cancelAnimationFrame(renderFrameId);
    renderFrameId = null;
  }
  needsRender = false;
  dragState = null;
  pendingPlacement = null;
  selectedHandCard = null;
  inspectedPlayerName = "";
  spectateChoiceMade = false;
  inputController.reset();
  sessionState = null;
  if (typeof exitCallback === "function") exitCallback();
}

const viewCallbacks = {
  onInspectPlayer: (name) => {
    inspectedPlayerName = inspectedPlayerName === name ? "" : name;
    requestRender();
  },
  onCloseInspect: () => {
    inspectedPlayerName = "";
    requestRender();
  },
  onChooseSpectate: () => {
    spectateChoiceMade = true;
    const others = getAllPlayers().filter((p) => p !== getViewerName());
    inspectedPlayerName = others[0] || "";
    requestRender();
  },
  onLeaveAsWinner: () => {
    cleanupAndExit();
  },
  onHandCardPointerDown: inputController.handleHandCardPointerDown,
  onRotateSelected: (delta) => {
    if (!selectedHandCard) return;
    selectedHandCard = { ...selectedHandCard, rotation: (((selectedHandCard.rotation || 0) + delta) % 4 + 4) % 4 };
    requestRender();
  },
  onPlaceSelected: () => {
    if (!selectedHandCard || !isMyTurn()) return;
    const rot = selectedHandCard.rotation || 0;
    const best = findBestPlacementForSelectedCard(boardCells, selectedHandCard, rot, pendingPenaltyCount, getViewerHand().length);
    if (!best) return;
    pendingPlacement = { card: { ...selectedHandCard, rotation: rot }, gx: best.gx, gy: best.gy, rotation: rot, isValidConnection: best.evalResult.isValid, reason: best.evalResult.reason };
    selectedHandCard = null;
    requestRender();
  },
  onUnselectCard: () => { selectedHandCard = null; requestRender(); },
  onRotatePending: (delta) => {
    if (!pendingPlacement) return;
    pendingPlacement.rotation = (((pendingPlacement.rotation + delta) % 4) + 4) % 4;
    const res = evaluateConnection(pendingPlacement.gx, pendingPlacement.gy, pendingPlacement.card, pendingPlacement.rotation);
    pendingPlacement.isValidConnection = res.isValid;
    pendingPlacement.reason = res.reason;
    requestRender();
  },
  onCancelPending: () => { pendingPlacement = null; dragState = null; requestRender(); },
  onConfirmPending: () => {
    if (!pendingPlacement?.isValidConnection || !isMyTurn() || resetPhase !== "none") return;
    const viewer = getViewerName();
    const hand = getViewerHand();
    const { gx, gy, card, rotation } = pendingPlacement;
    if (hand.length === 1 && hasBlackEdge(card)) {
      pendingPlacement.isValidConnection = false;
      pendingPlacement.reason = "スペシャルを含むカードではあがれません";
      requestRender();
      return;
    }

    const nextHand = hand.filter((c) => c.uid !== card.uid);
    handsByPlayer[viewer] = nextHand;
    boardCells[cellKey(gx, gy)] = { gx, gy, card: { ...card, rotation } };
    lastConnectorName = viewer;
    lastPlacedCell = { gx, gy };
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    pendingPlacement = null;
    selectedHandCard = null;

    // 自分の手札が0枚になったときだけ勝ち抜け
    if (nextHand.length === 0) {
      if (!finishedOrder.includes(viewer)) finishedOrder.push(viewer);
      boardResetNotice = `${viewer} が ${finishedOrder.length}位で勝ち抜けました！`;
      releaseDisconnectIfFinished();
      const remainingAlive = getAllPlayers().filter((p) => !finishedOrder.includes(p) && !isDisconnected(p));
      if (remainingAlive.length <= 1) {
        rankings = buildRankings(finishedOrder, remainingAlive);
        isGameFinished = true;
        finishReason = "順位が確定しました（勝ち抜け者は順位維持・退出者は最下位）。";
      } else {
        rankings = buildRankings(finishedOrder, []);
      }
      persistSharedGameState();
      requestRender();
      return;
    }

    // 閉じた図形などで物理的に繋がる場所がなくなった場合のリセット処理
    if (!hasAnyPhysicalConnectionSpot(boardCells, sharedDeck, handsByPlayer)) {
      const players = getAllPlayers();
      const idx = players.indexOf(viewer);
      if (idx >= 0) currentTurnIndex = idx;
      resetPhase = "waiting_2s";
      resetTargetPlayer = viewer;
      selectedResetCardUid = null;
      boardResetNotice = "繋がる場所がなくなりました。2秒後にカード選択へ進みます...";
      persistSharedGameState();
      requestRender();
      clearResetTimer();
      resetTimerId = setTimeout(() => {
        resetTimerId = null;
        if (!sessionState || isGameFinished) return;
        boardCells = {};
        boardPanX = 0;
        boardPanY = 0;
        boardScale = 1;
        lastPlacedCell = null;
        hasDrawnThisTurn = false;
        pendingPenaltyCount = 0;
        resetPhase = "selecting_card";
        selectedResetCardUid = null;
        boardResetNotice = `${resetTargetPlayer} の番: 手札から1枚選択して「決定」を押してください`;
        persistSharedGameState();
        requestRender();
      }, 2000);
      return;
    }

    boardResetNotice = "";
    advanceTurn(card.num > 0 ? pendingPenaltyCount + card.num : 0);
  },
  onDrawCard: () => {
    if (!isMyTurn() || hasDrawnThisTurn || pendingPenaltyCount > 0 || resetPhase !== "none") return;
    const isBlackFinishOnPending = pendingPlacement && getViewerHand().length === 1 && hasBlackEdge(pendingPlacement.card);
    if (pendingPlacement && !isBlackFinishOnPending) return;
    pendingPlacement = null;
    dragState = null;

    const viewer = getViewerName();
    const drewLast = sharedDeck.length === 1;
    if (sharedDeck.length > 0) handsByPlayer[viewer] = [...getViewerHand(), sharedDeck.shift()];
    hasDrawnThisTurn = true;
    if (drewLast) finalizeOnDeckEmpty(`最後の山札を ${viewer} が引いたため、手札が少ない順に順位を決定しました。`);
    persistSharedGameState();
    requestRender();
  },
  onPenaltyDraw: () => {
    if (!isMyTurn() || pendingPlacement || pendingPenaltyCount <= 0 || resetPhase !== "none") return;
    const viewer = getViewerName();
    const count = Math.min(pendingPenaltyCount, sharedDeck.length);
    const hand = [...getViewerHand()];
    let drewLast = false;
    for (let i = 0; i < count; i++) {
      if (sharedDeck.length === 1) drewLast = true;
      hand.push(sharedDeck.shift());
    }
    handsByPlayer[viewer] = hand;
    pendingPenaltyCount = 0;
    if (drewLast) finalizeOnDeckEmpty(`最後の山札を ${viewer} が引いたため、手札が少ない順に順位を決定しました。`);
    persistSharedGameState();
    requestRender();
  },
  onPassTurn: () => {
    if (!isMyTurn() || !hasDrawnThisTurn || pendingPlacement || pendingPenaltyCount > 0 || resetPhase !== "none") return;
    performPassForPlayer(getViewerName());
  },
  onConfirmResetCard: () => {
    if (isGameFinished || resetPhase !== "selecting_card" || !selectedResetCardUid || isDisconnected(getViewerName()) || isFinishedViewer()) return;
    const viewer = getViewerName();
    const hand = getViewerHand();
    const chosen = hand.find((c) => c.uid === selectedResetCardUid);
    if (!chosen) return;
    if (hand.length === 1 && hasBlackEdge(chosen)) {
      boardResetNotice = "スペシャルを含むカードではあがれません。別のカードを選択してください。";
      persistSharedGameState();
      requestRender();
      return;
    }
    const nextHand = hand.filter((c) => c.uid !== chosen.uid);
    handsByPlayer[viewer] = nextHand;
    boardCells = { [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...chosen, rotation: 0 } } };
    lastPlacedCell = { gx: 0, gy: 0 };
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    resetPhase = "none";
    resetTargetPlayer = null;
    selectedResetCardUid = null;
    selectedHandCard = null;
    boardResetNotice = "";

    if (nextHand.length === 0) {
      if (!finishedOrder.includes(viewer)) finishedOrder.push(viewer);
      releaseDisconnectIfFinished();
      const remainingAlive = getAllPlayers().filter((p) => !finishedOrder.includes(p) && !isDisconnected(p));
      if (remainingAlive.length <= 1) {
        rankings = buildRankings(finishedOrder, remainingAlive);
        isGameFinished = true;
        finishReason = "順位が確定しました（勝ち抜け者は順位維持・退出者は最下位）。";
      } else {
        rankings = buildRankings(finishedOrder, []);
      }
      persistSharedGameState();
      requestRender();
      return;
    }

    advanceTurn(chosen.num > 0 ? pendingPenaltyCount + chosen.num : 0);
  },
  onClearResetCard: () => {
    selectedResetCardUid = null;
    persistSharedGameState();
    requestRender();
  }
};

function renderAll() {
  if (!sessionState) return;
  const viewerName = getViewerName();
  const activePlayerName = getActivePlayerName();
  const finishedViewer = isFinishedViewer();
  const canAct = isMyTurn() && resetPhase === "none" && !isGameFinished;
  const myHand = getViewerHand();

  els.returnLobbyBtn.style.display = isGameFinished ? "inline-block" : "none";

  const validSpotKeys =
    selectedHandCard && isMyTurn() && !pendingPlacement
      ? computeValidSpotKeysForCard(boardCells, selectedHandCard, selectedHandCard.rotation || 0, pendingPenaltyCount, myHand.length)
      : new Set();

  if (boardResetNotice) {
    els.statusBannerEl.textContent = boardResetNotice;
    els.statusBannerEl.className = "status-banner notice";
  } else {
    const pText = pendingPenaltyCount > 0 ? ` / 累積ペナルティ: ${pendingPenaltyCount}枚` : "";
    els.statusBannerEl.textContent = isGameFinished
      ? `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制） / ゲーム終了`
      : `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制） / 山札残り: ${sharedDeck.length}枚 / 手番: ${activePlayerName}${pText}`;
    els.statusBannerEl.className = "status-banner";
  }

  const canInspectHands = finishedViewer || isGameFinished;
  renderOtherPlayersView(
    els.otherPlayersEl,
    {
      viewerName,
      maxPlayers: sessionState.maxPlayers,
      players: getAllPlayers(),
      handsByPlayer,
      finishedOrder,
      disconnectedPlayers,
      canInspectHands,
      inspectedPlayerName
    },
    viewCallbacks
  );

  renderSpectatorHandPanel(
    els.spectatorHandPanelEl,
    { isSpectating: canInspectHands, inspectedPlayerName, handsByPlayer },
    viewCallbacks
  );

  renderBoardView(
    els,
    { boardCells, boardPanX, boardPanY, boardScale, validSpotKeys, dragState, pendingPlacement, lastPlacedCell, isGameFinished, rankings, finishReason, myHandCount: myHand.length },
    viewCallbacks
  );

  renderSideAndHandView(
    els,
    { viewerName, activePlayerName, canAct, isFinishedViewer: finishedViewer, spectateChoiceMade, myHand, resetPhase, resetTargetPlayer, selectedResetCardUid, selectedHandCard, pendingPlacement, pendingPenaltyCount, hasDrawnThisTurn, deckCount: sharedDeck.length, dragState, isGameFinished },
    viewCallbacks
  );
}

function loop() {
  if (!sessionState) return;
  if (needsRender) {
    needsRender = false;
    renderAll();
  }
  renderFrameId = requestAnimationFrame(loop);
}

export async function mountGameScreen(config) {
  sessionState = config;
  dbInstance = config.db || null;
  exitCallback = config.onExitToLobby || null;
  if (typeof unsubscribeGameState === "function") unsubscribeGameState();
  clearResetTimer();

  boardPanX = 0;
  boardPanY = 0;
  boardScale = 1;
  dragState = null;
  pendingPlacement = null;
  selectedHandCard = null;
  disconnectedPlayers = {};
  spectateChoiceMade = false;
  inspectedPlayerName = "";
  inputController.reset();

  els.returnLobbyBtn.style.display = "none";
  els.roomLabelEl.textContent = `ルーム: ${config.roomCode}`;
  els.playerLabelEl.textContent = ` / プレイヤー: ${config.playerName}（${config.maxPlayers}人設定）`;

  if (dbInstance && config.roomCode) {
    disconnectRef = ref(dbInstance, `rooms/${config.roomCode}/gameState/disconnectedPlayers/${config.playerName}`);
    onDisconnect(disconnectRef).set(true).catch((err) => console.error("onDisconnect error:", err));

    const targetRef = ref(dbInstance, `rooms/${config.roomCode}/gameState`);
    const snap = await get(targetRef);
    if (snap.exists()) {
      applySnapshot(snap.val());
    } else {
      const dealt = dealHandsToPlayers(createDeck(true), getAllPlayers(), INITIAL_HAND_SIZE);
      handsByPlayer = dealt.hands;
      const nextDeck = [...dealt.remainingDeck];
      boardCells = nextDeck.length > 0 ? { [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...nextDeck.shift(), rotation: 0 } } } : {};
      sharedDeck = nextDeck;
      currentTurnIndex = 0;
      hasDrawnThisTurn = false;
      pendingPenaltyCount = 0;
      lastConnectorName = null;
      lastPlacedCell = nextDeck.length > 0 ? { gx: 0, gy: 0 } : null;
      boardResetNotice = "";
      consecutivePassCount = 0;
      firstPassPlayerName = null;
      finishedOrder = [];
      rankings = [];
      isGameFinished = false;
      finishReason = "";
      resetPhase = "none";
      resetTargetPlayer = null;
      selectedResetCardUid = null;
      disconnectedPlayers = {};
      persistSharedGameState();
    }
    unsubscribeGameState = onValue(targetRef, (s) => {
      if (sessionState && s.exists()) applySnapshot(s.val());
    });
  }

  needsRender = true;
  if (renderFrameId) cancelAnimationFrame(renderFrameId);
  renderFrameId = requestAnimationFrame(loop);
}

els.returnLobbyBtn.addEventListener("click", () => {
  if (!isGameFinished) return;
  cleanupAndExit();
});