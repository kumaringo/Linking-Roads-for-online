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
import { renderBoardView, renderOtherPlayersView, renderSideAndHandView } from "./card-view.js";
import { createGameInputController } from "./game-input.js";

const els = {
  roomLabelEl: document.getElementById("game-room-label"),
  playerLabelEl: document.getElementById("game-player-label"),
  returnLobbyBtn: document.getElementById("return-lobby-btn"),
  otherPlayersEl: document.getElementById("other-players-container"),
  statusBannerEl: document.getElementById("game-status-banner"),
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
let autoPassTimerId = null;

let selectedHandCard = null;
let boardPanX = 0;
let boardPanY = 0;
let boardScale = 1;
let dragState = null;
let pendingPlacement = null;

const requestRender = () => {
  needsRender = true;
};

function clearResetTimer() {
  if (resetTimerId) {
    clearTimeout(resetTimerId);
    resetTimerId = null;
  }
}

function clearAutoPassTimer() {
  if (autoPassTimerId) {
    clearTimeout(autoPassTimerId);
    autoPassTimerId = null;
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

function isMyTurn() {
  return Boolean(sessionState && !isGameFinished && getActivePlayerName() === getViewerName());
}

// 離脱したプレイヤーの自動処理を担当する「生きている最初のプレイヤー」かを判定（二重実行防止）
function isAutoHandler() {
  const players = getAllPlayers();
  const firstAlive = players.find((p) => !disconnectedPlayers[p]);
  return Boolean(firstAlive && firstAlive === getViewerName());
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

function performPassForPlayer(targetName) {
  const players = getAllPlayers();
  const activeCount = Math.max(1, players.filter((n) => !finishedOrder.includes(n)).length);
  if (consecutivePassCount === 0 || !firstPassPlayerName) firstPassPlayerName = targetName;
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
    if (firstIdx >= 0) currentTurnIndex = firstIdx;
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    hasDrawnThisTurn = false;
    pendingPenaltyCount = 0;
    boardResetNotice = `パスが1周したため盤面をリセットして山札から1枚配置しました。${players[currentTurnIndex]} から置いてください。`;
    if (drewLast) finalizeOnDeckEmpty("最後の山札が引かれたため、手札が少ない順に順位を決定しました。");
    persistSharedGameState();
    requestRender();
    return;
  }
  boardResetNotice = "";
  advanceTurn(0);
}

// 離脱したプレイヤーの手番が回ってきたときに自動で「1枚引いてパス」を実行
function checkAndScheduleAutoTurnForDisconnected() {
  clearAutoPassTimer();
  if (!sessionState || isGameFinished || !isAutoHandler()) return;

  const activeName = getActivePlayerName();
  if (!disconnectedPlayers[activeName]) return;

  autoPassTimerId = setTimeout(() => {
    autoPassTimerId = null;
    if (!sessionState || isGameFinished || !isAutoHandler()) return;
    const currentActive = getActivePlayerName();
    if (!disconnectedPlayers[currentActive]) return;

    // 盤面リセットのカード選択中だった場合は先頭カードを自動配置して進行
    if (resetPhase === "selecting_card" && resetTargetPlayer === currentActive) {
      const hand = handsByPlayer[currentActive] || [];
      const pick = hand.find((c) => !(hand.length === 1 && hasBlackEdge(c))) || hand[0];
      if (!pick) {
        advanceTurn(0);
        return;
      }
      const nextHand = hand.filter((c) => c.uid !== pick.uid);
      handsByPlayer[currentActive] = nextHand;
      boardCells = { [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...pick, rotation: 0 } } };
      lastPlacedCell = { gx: 0, gy: 0 };
      consecutivePassCount = 0;
      firstPassPlayerName = null;
      resetPhase = "none";
      resetTargetPlayer = null;
      selectedResetCardUid = null;
      boardResetNotice = `${currentActive} は離脱中のため自動でカードを配置しました。`;
      advanceTurn(pick.num > 0 ? pendingPenaltyCount + pick.num : 0);
      return;
    }

    if (resetPhase !== "none") return;

    // 1枚引く（ペナルティ中ならペナルティ分引く）
    const hand = [...(handsByPlayer[currentActive] || [])];
    const drawCount = pendingPenaltyCount > 0 ? Math.min(pendingPenaltyCount, sharedDeck.length) : sharedDeck.length > 0 ? 1 : 0;
    let drewLast = false;
    for (let i = 0; i < drawCount; i++) {
      if (sharedDeck.length === 1) drewLast = true;
      hand.push(sharedDeck.shift());
    }
    handsByPlayer[currentActive] = hand;
    pendingPenaltyCount = 0;
    hasDrawnThisTurn = true;

    if (drewLast) {
      finalizeOnDeckEmpty(`最後の山札を ${currentActive}（離脱中）が引いたため、手札が少ない順に順位を決定しました。`);
      persistSharedGameState();
      requestRender();
      return;
    }

    // パスして次の人へ
    performPassForPlayer(currentActive);
  }, 600);
}

function applySnapshot(raw) {
  if (!raw || typeof raw !== "object") return;
  sharedDeck = Array.isArray(raw.sharedDeck) ? raw.sharedDeck.map(deserializeCard).filter(Boolean) : [];
  const nextHands = {};
  for (const name of getAllPlayers()) {
    const list = raw.handsByPlayer?.[name];
    nextHands[name] = Array.isArray(list)
      ? list.map(deserializeCard).filter(Boolean)
      : list && typeof list === "object"
        ? Object.values(list).map(deserializeCard).filter(Boolean)
        : [];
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
  lastPlacedCell =
    raw.lastPlacedCell && typeof raw.lastPlacedCell.gx === "number"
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

  checkAndScheduleAutoTurnForDisconnected();
  requestRender();
}

function finalizeOnDeckEmpty(reasonText) {
  if (isGameFinished || finishedOrder.length > 0) return;
  const players = getAllPlayers();
  const sorted = [...players].sort((a, b) => {
    const diff = (handsByPlayer[a]?.length || 0) - (handsByPlayer[b]?.length || 0);
    return diff !== 0 ? diff : players.indexOf(a) - players.indexOf(b);
  });
  finishedOrder = [...sorted];
  rankings = sorted.map((name, idx) => ({ rank: idx + 1, name, cardCount: handsByPlayer[name]?.length || 0 }));
  isGameFinished = true;
  finishReason = reasonText;
  clearResetTimer();
  clearAutoPassTimer();
  resetPhase = "none";
  pendingPlacement = null;
  selectedHandCard = null;
}

function advanceTurn(nextPenalty = 0) {
  const players = getAllPlayers();
  let nextIdx = (currentTurnIndex + 1) % Math.max(1, players.length);
  let guard = 0;
  while (finishedOrder.includes(players[nextIdx]) && guard < players.length) {
    nextIdx = (nextIdx + 1) % players.length;
    guard += 1;
  }
  currentTurnIndex = nextIdx;
  hasDrawnThisTurn = false;
  pendingPenaltyCount = nextPenalty;
  pendingPlacement = null;
  selectedHandCard = null;
  dragState = null;
  persistSharedGameState();
  checkAndScheduleAutoTurnForDisconnected();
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
    if (resetPhase !== "selecting_card") return false;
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

const viewCallbacks = {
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
      pendingPlacement.reason = "黒を含むカードでは上がれません";
      requestRender();
      return;
    }

    const nextHand = hand.filter((c) => c.uid !== card.uid);
    handsByPlayer[viewer] = nextHand;
    boardCells[cellKey(gx, gy)] = { gx, gy, card: { ...card, rotation } };
    lastConnectorName = viewer;
    lastPlacedCell = { gx, gy };
    boardResetNotice = "";
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    pendingPlacement = null;
    selectedHandCard = null;

    if (nextHand.length === 0) {
      if (!finishedOrder.includes(viewer)) finishedOrder.push(viewer);
      const remaining = getAllPlayers().filter((p) => !finishedOrder.includes(p));
      if (remaining.length <= 1) {
        rankings = [...finishedOrder, ...remaining].map((name, idx) => ({ rank: idx + 1, name, cardCount: handsByPlayer[name]?.length || 0 }));
        isGameFinished = true;
        finishReason = "手札がなくなった順に順位が確定しました。";
      } else {
        rankings = finishedOrder.map((name, idx) => ({ rank: idx + 1, name, cardCount: 0 }));
      }
      persistSharedGameState();
      requestRender();
      return;
    }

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

    advanceTurn(card.num > 0 ? pendingPenaltyCount + card.num : 0);
  },
  onDrawCard: () => {
    if (!isMyTurn() || hasDrawnThisTurn || pendingPlacement || pendingPenaltyCount > 0 || resetPhase !== "none") return;
    const viewer = getViewerName();
    const drewLast = sharedDeck.length === 1;
    if (sharedDeck.length > 0) {
      handsByPlayer[viewer] = [...getViewerHand(), sharedDeck.shift()];
    }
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
    if (isGameFinished || resetPhase !== "selecting_card" || !selectedResetCardUid) return;
    const viewer = getViewerName();
    if (resetTargetPlayer && viewer !== resetTargetPlayer) return;
    const hand = getViewerHand();
    const chosen = hand.find((c) => c.uid === selectedResetCardUid);
    if (!chosen) return;
    if (hand.length === 1 && hasBlackEdge(chosen)) {
      boardResetNotice = "黒を含むカードでは上がれません。別のカードを選択してください。";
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
      const remaining = getAllPlayers().filter((p) => !finishedOrder.includes(p));
      if (remaining.length <= 1) {
        rankings = [...finishedOrder, ...remaining].map((name, idx) => ({ rank: idx + 1, name, cardCount: handsByPlayer[name]?.length || 0 }));
        isGameFinished = true;
        finishReason = "手札がなくなった順に順位が確定しました。";
      } else {
        rankings = finishedOrder.map((name, idx) => ({ rank: idx + 1, name, cardCount: 0 }));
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
  const canAct = isMyTurn() && resetPhase === "none" && !isGameFinished;
  const myHand = getViewerHand();

  if (selectedHandCard && !myHand.some((c) => c.uid === selectedHandCard.uid)) {
    selectedHandCard = null;
  }

  const validSpotKeys =
    selectedHandCard && isMyTurn() && !pendingPlacement
      ? computeValidSpotKeysForCard(boardCells, selectedHandCard, selectedHandCard.rotation || 0, pendingPenaltyCount, myHand.length)
      : new Set();

  if (boardResetNotice) {
    els.statusBannerEl.textContent = boardResetNotice;
    els.statusBannerEl.className = "status-banner notice";
  } else {
    const pText = pendingPenaltyCount > 0 ? ` / 累積ペナルティ: ${pendingPenaltyCount}枚` : "";
    const discText = disconnectedPlayers[activePlayerName] ? "（離脱中・自動パス）" : "";
    els.statusBannerEl.textContent = isGameFinished
      ? `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制） / ゲーム終了`
      : `Room: ${sessionState.roomCode}（${sessionState.maxPlayers}人制） / 山札残り: ${sharedDeck.length}枚 / 手番: ${activePlayerName}${discText}${pText} / ズーム: ${Math.round(boardScale * 100)}%`;
    els.statusBannerEl.className = "status-banner";
  }

  renderOtherPlayersView(els.otherPlayersEl, { viewerName, maxPlayers: sessionState.maxPlayers, players: getAllPlayers(), handsByPlayer, finishedOrder });
  renderBoardView(els, { boardCells, boardPanX, boardPanY, boardScale, validSpotKeys, dragState, pendingPlacement, lastPlacedCell, isGameFinished, rankings, finishReason }, viewCallbacks);
  renderSideAndHandView(els, { viewerName, activePlayerName, canAct, myHand, resetPhase, resetTargetPlayer, selectedResetCardUid, selectedHandCard, pendingPlacement, pendingPenaltyCount, hasDrawnThisTurn, deckCount: sharedDeck.length, dragState, isGameFinished }, viewCallbacks);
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
  clearAutoPassTimer();

  boardPanX = 0;
  boardPanY = 0;
  boardScale = 1;
  dragState = null;
  pendingPlacement = null;
  selectedHandCard = null;
  disconnectedPlayers = {};
  inputController.reset();

  els.roomLabelEl.textContent = `ルーム: ${config.roomCode}`;
  els.playerLabelEl.textContent = ` / プレイヤー: ${config.playerName}（${config.maxPlayers}人設定）`;

  if (dbInstance && config.roomCode) {
    // タブ閉じ・切断時に disconnectedPlayers に自分を記録する設定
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
  clearResetTimer();
  clearAutoPassTimer();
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
  inputController.reset();
  sessionState = null;
  if (typeof exitCallback === "function") exitCallback();
});