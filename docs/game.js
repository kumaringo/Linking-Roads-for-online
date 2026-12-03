import {
  ref,
  get,
  update,
  onValue
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import { CARD_CODES, parseCardCode, rotateCardCode } from "./card.js";
import {
  HAND_CARD_GAP,
  HAND_CARD_SIZE,
  TOUCH_DRAG_LIFT_Y,
  drawGameFrame,
  getCanvasBoardMetrics,
  getHandCardRects,
  getHandScrollControlRects,
  getHandViewportRect
} from "./draw.js";

const INITIAL_HAND_SIZE = 7;
const BLACK_EDGE_CODE = 4;
const DRAG_THRESHOLD_PX = 6;

const canvas = document.getElementById("game-canvas");
const ctx = canvas.getContext("2d");

const roomLabelEl = document.getElementById("game-room-label");
const playerLabelEl = document.getElementById("game-player-label");
const returnLobbyBtn = document.getElementById("return-lobby-btn");

let animationFrameId = null;
let exitCallback = null;
let sessionState = null;
let dbInstance = null;
let unsubscribeGameState = null;

let sharedDeck = [];
let handsByPlayer = {};
let boardCells = {};
let currentTurnIndex = 0;
let hasDrawnThisTurn = false;
let pendingPenaltyCount = 0;
let lastConnectorName = null;
let lastPlacedCell = null;
let boardResetNotice = "";

// 連続パス管理
let consecutivePassCount = 0;
let firstPassPlayerName = null;

// 順位・ゲーム終了管理
let finishedOrder = [];
let rankings = [];
let isGameFinished = false;
let finishReason = "";

// 繋がり切りリセット時のフェーズ管理:
// "none" | "waiting_2s" | "selecting_card"
let resetPhase = "none";
let resetTargetPlayer = null;
let selectedResetCardUid = null;
let resetTimerId = null;

let handScrollX = 0;
let handPanState = null;

let boardPanX = 0;
let boardPanY = 0;
let boardScale = 1;
let boardPanState = null;
let activePointers = new Map();
let pinchState = null;

let dragState = null;
let pendingPlacement = null;
let lastButtonRects = {};

function gameStateRef() {
  if (!dbInstance || !sessionState || !sessionState.roomCode) return null;
  return ref(dbInstance, `rooms/${sessionState.roomCode}/gameState`);
}

function clearResetTimer() {
  if (resetTimerId) {
    clearTimeout(resetTimerId);
    resetTimerId = null;
  }
}

function detachGameListener() {
  if (typeof unsubscribeGameState === "function") {
    unsubscribeGameState();
    unsubscribeGameState = null;
  }
}

function getAllSessionPlayers() {
  if (!sessionState) return [];
  if (Array.isArray(sessionState.players) && sessionState.players.length > 0) {
    return sessionState.players;
  }
  return [sessionState.playerName || "Player"];
}

function getActiveEligiblePlayersCount() {
  const players = getAllSessionPlayers();
  const activeCount = players.filter((name) => !finishedOrder.includes(name)).length;
  return Math.max(1, activeCount);
}

function hasBlackEdge(card) {
  if (!card || !Array.isArray(card.raw)) return false;
  const edges = card.raw.slice(1, 5);
  return edges.includes(BLACK_EDGE_CODE);
}

function finalizeRankingsByHandCountOnDeckEmpty(
  reasonText = "最後の山札が引かれたため、手札枚数の少ない順に順位を決定しました。"
) {
  if (isGameFinished) return;
  if (finishedOrder.length > 0) return;

  const players = getAllSessionPlayers();
  const sorted = [...players].sort((a, b) => {
    const countA = Array.isArray(handsByPlayer[a]) ? handsByPlayer[a].length : 0;
    const countB = Array.isArray(handsByPlayer[b]) ? handsByPlayer[b].length : 0;
    if (countA !== countB) return countA - countB;
    return players.indexOf(a) - players.indexOf(b);
  });

  finishedOrder = [...sorted];
  rankings = sorted.map((name, idx) => ({
    rank: idx + 1,
    name,
    cardCount: Array.isArray(handsByPlayer[name]) ? handsByPlayer[name].length : 0
  }));
  isGameFinished = true;
  finishReason = reasonText;
  clearResetTimer();
  resetPhase = "none";
  pendingPlacement = null;
  dragState = null;
}

function recordPlayerEmptyHand(playerName) {
  if (!finishedOrder.includes(playerName)) {
    finishedOrder.push(playerName);
  }

  const players = getAllSessionPlayers();
  const remainingPlayers = players.filter((p) => !finishedOrder.includes(p));

  if (remainingPlayers.length <= 1) {
    const ordered = [...finishedOrder, ...remainingPlayers];
    rankings = ordered.map((name, idx) => ({
      rank: idx + 1,
      name,
      cardCount: Array.isArray(handsByPlayer[name]) ? handsByPlayer[name].length : 0
    }));
    isGameFinished = true;
    finishReason = "手札がなくなった順に順位が確定しました。";
    clearResetTimer();
    resetPhase = "none";
    pendingPlacement = null;
    dragState = null;
  } else {
    rankings = finishedOrder.map((name, idx) => ({
      rank: idx + 1,
      name,
      cardCount: 0
    }));
  }
}

function serializeCard(card) {
  if (!card) return null;
  return {
    uid: card.uid || "",
    id: card.id || 0,
    num: card.num || 0,
    edges: {
      top: card.edges ? card.edges.top : 0,
      right: card.edges ? card.edges.right : 0,
      bottom: card.edges ? card.edges.bottom : 0,
      left: card.edges ? card.edges.left : 0
    },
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
    edges: card.edges && typeof card.edges === "object"
      ? card.edges
      : { top: raw[1] || 0, right: raw[2] || 0, bottom: raw[3] || 0, left: raw[4] || 0 },
    raw: [...raw],
    rotation: typeof card.rotation === "number" ? card.rotation : 0
  };
}

function buildSerializedGameState() {
  const players = getAllSessionPlayers();
  const serializedHands = {};
  for (const name of players) {
    const h = Array.isArray(handsByPlayer[name]) ? handsByPlayer[name] : [];
    serializedHands[name] = h.map(serializeCard);
  }

  const serializedBoard = {};
  for (const [key, entry] of Object.entries(boardCells || {})) {
    if (!entry) continue;
    serializedBoard[key] = {
      gx: entry.gx,
      gy: entry.gy,
      card: serializeCard(entry.card)
    };
  }

  return {
    sharedDeck: Array.isArray(sharedDeck) ? sharedDeck.map(serializeCard) : [],
    handsByPlayer: serializedHands,
    boardCells: serializedBoard,
    currentTurnIndex,
    hasDrawnThisTurn,
    pendingPenaltyCount,
    lastConnectorName: lastConnectorName || "",
    lastPlacedCell:
      lastPlacedCell && typeof lastPlacedCell.gx === "number"
        ? { gx: lastPlacedCell.gx, gy: lastPlacedCell.gy }
        : null,
    boardResetNotice: boardResetNotice || "",
    consecutivePassCount,
    firstPassPlayerName: firstPassPlayerName || "",
    finishedOrder: Array.isArray(finishedOrder) ? finishedOrder : [],
    rankings: Array.isArray(rankings) ? rankings : [],
    isGameFinished,
    finishReason: finishReason || "",
    resetPhase: resetPhase || "none",
    resetTargetPlayer: resetTargetPlayer || "",
    selectedResetCardUid: selectedResetCardUid || ""
  };
}

function applyGameStateSnapshot(rawState) {
  if (!rawState || typeof rawState !== "object") return;

  sharedDeck = Array.isArray(rawState.sharedDeck)
    ? rawState.sharedDeck.map(deserializeCard).filter(Boolean)
    : [];

  const nextHands = {};
  const players = getAllSessionPlayers();
  for (const name of players) {
    const list = rawState.handsByPlayer && rawState.handsByPlayer[name];
    if (Array.isArray(list)) {
      nextHands[name] = list.map(deserializeCard).filter(Boolean);
    } else if (list && typeof list === "object") {
      nextHands[name] = Object.values(list).map(deserializeCard).filter(Boolean);
    } else {
      nextHands[name] = [];
    }
  }
  handsByPlayer = nextHands;

  const nextBoard = {};
  if (rawState.boardCells && typeof rawState.boardCells === "object") {
    for (const [key, entry] of Object.entries(rawState.boardCells)) {
      if (!entry || !entry.card) continue;
      nextBoard[key] = {
        gx: Number(entry.gx) || 0,
        gy: Number(entry.gy) || 0,
        card: deserializeCard(entry.card)
      };
    }
  }
  boardCells = nextBoard;

  currentTurnIndex =
    typeof rawState.currentTurnIndex === "number" ? rawState.currentTurnIndex : 0;
  hasDrawnThisTurn = Boolean(rawState.hasDrawnThisTurn);
  pendingPenaltyCount =
    typeof rawState.pendingPenaltyCount === "number" ? rawState.pendingPenaltyCount : 0;
  lastConnectorName = rawState.lastConnectorName || null;
  lastPlacedCell =
    rawState.lastPlacedCell && typeof rawState.lastPlacedCell.gx === "number"
      ? { gx: Number(rawState.lastPlacedCell.gx), gy: Number(rawState.lastPlacedCell.gy) }
      : null;
  boardResetNotice = rawState.boardResetNotice || "";
  consecutivePassCount =
    typeof rawState.consecutivePassCount === "number" ? rawState.consecutivePassCount : 0;
  firstPassPlayerName = rawState.firstPassPlayerName || null;
  finishedOrder = Array.isArray(rawState.finishedOrder) ? rawState.finishedOrder : [];
  rankings = Array.isArray(rawState.rankings) ? rawState.rankings : [];
  isGameFinished = Boolean(rawState.isGameFinished);
  finishReason = rawState.finishReason || "";
  resetPhase = rawState.resetPhase || "none";
  resetTargetPlayer = rawState.resetTargetPlayer || null;
  selectedResetCardUid = rawState.selectedResetCardUid || null;
}

function persistSharedGameState() {
  const targetRef = gameStateRef();
  if (!targetRef) return;
  update(targetRef, buildSerializedGameState()).catch((err) => {
    console.error("Failed to sync gameState to Firebase:", err);
  });
}

function shuffleCards(cards) {
  const copy = [...cards];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function createDeck(shouldShuffle = true) {
  const deck = CARD_CODES.map((code, idx) => ({
    uid: `card_${idx + 1}_${Math.random().toString(36).slice(2, 7)}`,
    ...parseCardCode(code, idx),
    rotation: 0
  }));

  return shouldShuffle ? shuffleCards(deck) : deck;
}

function dealHandsToPlayers(deck, playerNames, handSize = INITIAL_HAND_SIZE) {
  const nextDeck = [...deck];
  const nextHands = {};

  for (const name of playerNames) {
    nextHands[name] = [];
  }

  for (let round = 0; round < handSize; round++) {
    for (const name of playerNames) {
      if (nextDeck.length === 0) break;
      const card = nextDeck.shift();
      nextHands[name].push(card);
    }
  }

  return {
    remainingDeck: nextDeck,
    hands: nextHands
  };
}

function cellKey(gx, gy) {
  return `${gx},${gy}`;
}

function getRotatedEdges(card, rotation) {
  const [, top, right, bottom, left] = rotateCardCode(card.raw, rotation);
  return { top, right, bottom, left };
}

function edgesMatch(edgeA, edgeB) {
  if (edgeA === 0 || edgeB === 0) return false;
  if (edgeA === 5 || edgeB === 5) return true;
  return edgeA === edgeB;
}

function evaluateConnectionAt(cellsMap, gx, gy, card, rotation, penaltyCount = 0, currentHandCount = null) {
  const key = cellKey(gx, gy);
  if (cellsMap[key]) {
    return { isValid: false, reason: "すでにカードがあります" };
  }

  if (currentHandCount === 1 && hasBlackEdge(card)) {
    return { isValid: false, reason: "黒を含むカードでは上がれません" };
  }

  if (penaltyCount > 0 && !(card && card.num > 0)) {
    return {
      isValid: false,
      reason: `ペナルティ中: 数字カードかペナルティドロー(${penaltyCount}枚)`
    };
  }

  const existingEntries = Object.values(cellsMap);
  if (existingEntries.length === 0) {
    return { isValid: true, reason: "配置OK（盤面スタート）" };
  }

  const myEdges = getRotatedEdges(card, rotation);

  const neighbors = [
    { dx: 0, dy: -1, mySide: "top", theirSide: "bottom" },
    { dx: 1, dy: 0, mySide: "right", theirSide: "left" },
    { dx: 0, dy: 1, mySide: "bottom", theirSide: "top" },
    { dx: -1, dy: 0, mySide: "left", theirSide: "right" }
  ];

  let hasAdjacentCard = false;
  let connectedCount = 0;

  for (const n of neighbors) {
    const neighborEntry = cellsMap[cellKey(gx + n.dx, gy + n.dy)];
    if (!neighborEntry) continue;

    hasAdjacentCard = true;
    const theirEdges = getRotatedEdges(neighborEntry.card, neighborEntry.card.rotation || 0);
    const a = myEdges[n.mySide];
    const b = theirEdges[n.theirSide];

    if (edgesMatch(a, b)) {
      connectedCount += 1;
    } else if (a !== 0 || b !== 0) {
      return { isValid: false, reason: "辺の繋がりが合いません" };
    }
  }

  if (!hasAdjacentCard) {
    return { isValid: false, reason: "既存カードの隣に置いてください" };
  }

  if (connectedCount <= 0) {
    return { isValid: false, reason: "繋がる辺がありません" };
  }

  return { isValid: true, reason: `繋がりOK（${connectedCount}辺接続）` };
}

function evaluateConnection(gx, gy, card, rotation) {
  const handCount = getViewerHand().length;
  return evaluateConnectionAt(boardCells, gx, gy, card, rotation, pendingPenaltyCount, handCount);
}

function collectAllCandidateCards() {
  const list = [];
  if (Array.isArray(sharedDeck)) {
    list.push(...sharedDeck);
  }
  if (handsByPlayer && typeof handsByPlayer === "object") {
    for (const hand of Object.values(handsByPlayer)) {
      if (Array.isArray(hand)) {
        list.push(...hand);
      }
    }
  }
  return list;
}

function hasAnyPhysicalConnectionSpot() {
  const entries = Object.values(boardCells);
  if (entries.length === 0) return true;

  const candidateCards = collectAllCandidateCards();
  if (candidateCards.length === 0) return false;

  const candidateCells = new Map();
  const dirs = [
    { dx: 0, dy: -1 },
    { dx: 1, dy: 0 },
    { dx: 0, dy: 1 },
    { dx: -1, dy: 0 }
  ];

  for (const entry of entries) {
    for (const d of dirs) {
      const nx = entry.gx + d.dx;
      const ny = entry.gy + d.dy;
      const k = cellKey(nx, ny);
      if (!boardCells[k] && !candidateCells.has(k)) {
        candidateCells.set(k, { gx: nx, gy: ny });
      }
    }
  }

  if (candidateCells.size === 0) return false;

  const uniqueByRaw = new Map();
  for (const c of candidateCards) {
    const rawKey = Array.isArray(c.raw) ? c.raw.join(",") : String(c.uid);
    if (!uniqueByRaw.has(rawKey)) {
      uniqueByRaw.set(rawKey, c);
    }
  }

  for (const pos of candidateCells.values()) {
    for (const card of uniqueByRaw.values()) {
      for (let rot = 0; rot < 4; rot++) {
        const res = evaluateConnectionAt(boardCells, pos.gx, pos.gy, card, rot, 0, null);
        if (res.isValid) {
          return true;
        }
      }
    }
  }

  return false;
}

function startTwoSecondResetSequence(connectorName) {
  if (isGameFinished) return;

  const players = getAllSessionPlayers();
  const targetPlayer = connectorName || getActivePlayerName();
  const targetIdx = players.indexOf(targetPlayer);

  if (targetIdx >= 0) {
    currentTurnIndex = targetIdx;
  }

  consecutivePassCount = 0;
  firstPassPlayerName = null;
  resetPhase = "waiting_2s";
  resetTargetPlayer = targetPlayer;
  selectedResetCardUid = null;
  boardResetNotice = "繋がる場所がなくなりました。2秒後にカード選択へ進みます...";
  persistSharedGameState();

  clearResetTimer();
  resetTimerId = setTimeout(() => {
    resetTimerId = null;
    if (isGameFinished) return;

    boardCells = {};
    boardPanX = 0;
    boardPanY = 0;
    boardScale = 1;
    lastPlacedCell = null;
    hasDrawnThisTurn = false;
    pendingPenaltyCount = 0;
    resetPhase = "selecting_card";
    selectedResetCardUid = null;
    boardResetNotice = `${resetTargetPlayer} の番: 手札から1枚クリックして「決定」を押してください（自動で配置されます）`;
    persistSharedGameState();
  }, 2000);
}

function confirmAutoPlacedResetCard() {
  if (isGameFinished || resetPhase !== "selecting_card" || !selectedResetCardUid) return;
  const viewerName = sessionState.playerName || getActivePlayerName();
  if (resetTargetPlayer && viewerName !== resetTargetPlayer) return;

  const hand = handsByPlayer[viewerName] || [];
  const chosenCard = hand.find((c) => c.uid === selectedResetCardUid);
  if (!chosenCard) return;

  if (hand.length === 1 && hasBlackEdge(chosenCard)) {
    boardResetNotice = "黒を含むカードでは上がれません。別のカードを選択してください。";
    persistSharedGameState();
    return;
  }

  const nextHand = hand.filter((c) => c.uid !== chosenCard.uid);
  handsByPlayer[viewerName] = nextHand;
  clampHandScroll(nextHand.length);

  boardCells = {
    [cellKey(0, 0)]: {
      gx: 0,
      gy: 0,
      card: {
        ...chosenCard,
        rotation: 0
      }
    }
  };
  lastPlacedCell = { gx: 0, gy: 0 };
  consecutivePassCount = 0;
  firstPassPlayerName = null;

  resetPhase = "none";
  resetTargetPlayer = null;
  selectedResetCardUid = null;
  boardResetNotice = "";

  if (nextHand.length === 0) {
    recordPlayerEmptyHand(viewerName);
    persistSharedGameState();
    return;
  }

  const nextPenalty = chosenCard.num > 0 ? pendingPenaltyCount + chosenCard.num : 0;
  advanceTurnToNextPlayer(nextPenalty);
}

function refreshPendingConnection() {
  if (!pendingPlacement) return;
  const evalResult = evaluateConnection(
    pendingPlacement.gx,
    pendingPlacement.gy,
    pendingPlacement.card,
    pendingPlacement.rotation
  );
  pendingPlacement.isValidConnection = evalResult.isValid;
  pendingPlacement.reason = evalResult.reason;
}

function getActivePlayerName() {
  if (!sessionState) return "Player";
  const players = getAllSessionPlayers();
  if (players.length === 0) return sessionState.playerName || "Player";
  return players[currentTurnIndex % players.length];
}

function getViewerHand() {
  if (!sessionState) return [];
  const viewerName = sessionState.playerName || getActivePlayerName();
  return handsByPlayer[viewerName] || [];
}

function isMyTurn() {
  if (!sessionState || isGameFinished) return false;
  const viewerName = sessionState.playerName || getActivePlayerName();
  return getActivePlayerName() === viewerName;
}

function getCanvasPointerPos(event) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / Math.max(1, rect.width);
  const scaleY = canvas.height / Math.max(1, rect.height);
  return {
    x: (event.clientX - rect.left) * scaleX,
    y: (event.clientY - rect.top) * scaleY
  };
}

function hitTestRect(px, py, r, pad = 0) {
  return (
    r &&
    px >= r.x - pad &&
    px <= r.x + r.w + pad &&
    py >= r.y - pad &&
    py <= r.y + r.h + pad
  );
}

function clampHandScroll(handCount) {
  const viewport = getHandViewportRect(canvas);
  const totalWidth = handCount > 0 ? handCount * HAND_CARD_SIZE + (handCount - 1) * HAND_CARD_GAP : 0;
  const maxScroll = Math.max(0, totalWidth - viewport.w);
  if (handScrollX < 0) handScrollX = 0;
  if (handScrollX > maxScroll) handScrollX = maxScroll;
}

function stepHandScroll(delta) {
  const hand = getViewerHand();
  handScrollX += delta;
  clampHandScroll(hand.length);
}

function rotatePending(deltaTurns) {
  if (!pendingPlacement) return;
  pendingPlacement.rotation = (((pendingPlacement.rotation + deltaTurns) % 4) + 4) % 4;
  refreshPendingConnection();
}

function cancelPending() {
  pendingPlacement = null;
  dragState = null;
}

function advanceTurnToNextPlayer(nextPenalty = 0) {
  const players = getAllSessionPlayers();
  const total = Math.max(1, players.length);
  let nextIdx = (currentTurnIndex + 1) % total;
  let guard = 0;

  while (finishedOrder.includes(players[nextIdx]) && guard < total) {
    nextIdx = (nextIdx + 1) % total;
    guard += 1;
  }

  currentTurnIndex = nextIdx;
  hasDrawnThisTurn = false;
  pendingPenaltyCount = nextPenalty;
  pendingPlacement = null;
  dragState = null;
  persistSharedGameState();
}

function drawOneFromSharedDeck() {
  if (
    isGameFinished ||
    !isMyTurn() ||
    hasDrawnThisTurn ||
    pendingPlacement ||
    pendingPenaltyCount > 0 ||
    resetPhase !== "none"
  ) {
    return;
  }

  const viewerName = sessionState.playerName || getActivePlayerName();
  let drewLastDeckCard = false;

  if (sharedDeck.length > 0) {
    drewLastDeckCard = sharedDeck.length === 1;
    const drawnCard = sharedDeck.shift();
    const currentHand = Array.isArray(handsByPlayer[viewerName]) ? handsByPlayer[viewerName] : [];
    handsByPlayer[viewerName] = [...currentHand, drawnCard];
    clampHandScroll(handsByPlayer[viewerName].length);
  }

  hasDrawnThisTurn = true;

  if (drewLastDeckCard && finishedOrder.length === 0) {
    finalizeRankingsByHandCountOnDeckEmpty(
      `最後の山札を ${viewerName} が引いたため、手札が少ない順に順位を決定しました。`
    );
  }

  persistSharedGameState();
}

function executePenaltyDraw() {
  if (isGameFinished || !isMyTurn() || pendingPlacement || pendingPenaltyCount <= 0 || resetPhase !== "none") {
    return;
  }

  const viewerName = sessionState.playerName || getActivePlayerName();
  const drawCount = Math.min(pendingPenaltyCount, sharedDeck.length);
  const currentHand = Array.isArray(handsByPlayer[viewerName]) ? handsByPlayer[viewerName] : [];
  let drewLastDeckCard = false;

  for (let i = 0; i < drawCount; i++) {
    if (sharedDeck.length === 1) {
      drewLastDeckCard = true;
    }
    const drawnCard = sharedDeck.shift();
    if (drawnCard) {
      currentHand.push(drawnCard);
    }
  }

  handsByPlayer[viewerName] = currentHand;
  clampHandScroll(currentHand.length);
  pendingPenaltyCount = 0;

  if (drewLastDeckCard && finishedOrder.length === 0) {
    finalizeRankingsByHandCountOnDeckEmpty(
      `最後の山札を ${viewerName} が引いたため、手札が少ない順に順位を決定しました。`
    );
  }

  persistSharedGameState();
}

function passCurrentTurn() {
  if (
    isGameFinished ||
    !isMyTurn() ||
    !hasDrawnThisTurn ||
    pendingPlacement ||
    pendingPenaltyCount > 0 ||
    resetPhase !== "none"
  ) {
    return;
  }

  const viewerName = sessionState.playerName || getActivePlayerName();
  const players = getAllSessionPlayers();
  const eligibleCount = getActiveEligiblePlayersCount();

  if (consecutivePassCount === 0 || !firstPassPlayerName) {
    firstPassPlayerName = viewerName;
  }
  consecutivePassCount += 1;

  if (consecutivePassCount >= eligibleCount) {
    const firstPassIdx = players.indexOf(firstPassPlayerName);

    boardCells = {};
    lastPlacedCell = null;
    boardPanX = 0;
    boardPanY = 0;
    boardScale = 1;

    let drewLastDeckCard = false;
    if (sharedDeck.length > 0) {
      drewLastDeckCard = sharedDeck.length === 1;
      const nextCard = sharedDeck.shift();
      boardCells[cellKey(0, 0)] = {
        gx: 0,
        gy: 0,
        card: {
          ...nextCard,
          rotation: 0
        }
      };
      lastPlacedCell = { gx: 0, gy: 0 };
    }

    if (firstPassIdx >= 0) {
      currentTurnIndex = firstPassIdx;
    }

    const starterPlayerName = players[currentTurnIndex] || firstPassPlayerName || viewerName;
    consecutivePassCount = 0;
    firstPassPlayerName = null;
    hasDrawnThisTurn = false;
    pendingPenaltyCount = 0;
    pendingPlacement = null;
    dragState = null;
    boardResetNotice = `パスが1周したため盤面をリセットして山札から1枚配置しました。${starterPlayerName} から置いてください。`;

    if (drewLastDeckCard && finishedOrder.length === 0) {
      finalizeRankingsByHandCountOnDeckEmpty(
        `最後の山札が引かれたため、手札が少ない順に順位を決定しました。`
      );
    }

    persistSharedGameState();
    return;
  }

  boardResetNotice = "";
  advanceTurnToNextPlayer(0);
}

function confirmPending() {
  if (isGameFinished || !pendingPlacement || !pendingPlacement.isValidConnection || !isMyTurn() || resetPhase !== "none") {
    return;
  }

  const viewerName = sessionState.playerName || getActivePlayerName();
  const hand = handsByPlayer[viewerName] || [];
  const { gx, gy, card, rotation } = pendingPlacement;

  if (hand.length === 1 && hasBlackEdge(card)) {
    pendingPlacement.isValidConnection = false;
    pendingPlacement.reason = "黒を含むカードでは上がれません";
    return;
  }

  const nextHand = hand.filter((c) => c.uid !== card.uid);
  handsByPlayer[viewerName] = nextHand;
  clampHandScroll(nextHand.length);

  boardCells[cellKey(gx, gy)] = {
    gx,
    gy,
    card: {
      ...card,
      rotation
    }
  };

  lastConnectorName = viewerName;
  lastPlacedCell = { gx, gy };
  boardResetNotice = "";
  consecutivePassCount = 0;
  firstPassPlayerName = null;
  pendingPlacement = null;
  dragState = null;

  if (nextHand.length === 0) {
    recordPlayerEmptyHand(viewerName);
    persistSharedGameState();
    return;
  }

  if (!hasAnyPhysicalConnectionSpot()) {
    startTwoSecondResetSequence(lastConnectorName);
    return;
  }

  const nextPenalty = card && card.num > 0 ? pendingPenaltyCount + card.num : 0;
  advanceTurnToNextPlayer(nextPenalty);
}

function computeHoverCellFromPointer(pos, pointerType, metrics) {
  const liftY = pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
  const effectiveX = pos.x;
  const effectiveY = pos.y - liftY;

  const inBoard =
    effectiveX >= metrics.boardRect.x - 16 &&
    effectiveX <= metrics.boardRect.x + metrics.boardRect.w + 16 &&
    effectiveY >= metrics.boardRect.y - 16 &&
    effectiveY <= metrics.boardRect.y + metrics.boardRect.h + 16;

  if (!inBoard) {
    return null;
  }

  const gx = Math.round((effectiveX - metrics.tileSize / 2 - metrics.originX) / metrics.step);
  const gy = Math.round((effectiveY - metrics.tileSize / 2 - metrics.originY) / metrics.step);
  return { gx, gy };
}

function getTwoPointerMetrics() {
  const pts = Array.from(activePointers.values());
  if (pts.length < 2) return null;
  const [a, b] = pts;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return {
    dist: Math.max(10, Math.hypot(dx, dy)),
    centerX: (a.x + b.x) / 2,
    centerY: (a.y + b.y) / 2
  };
}

function capturePointerSafely(pointerId) {
  if (typeof canvas.setPointerCapture === "function" && typeof pointerId === "number") {
    try {
      canvas.setPointerCapture(pointerId);
    } catch (_) {
      // キャプチャできない環境でも続行
    }
  }
}

function releasePointerSafely(pointerId) {
  if (typeof canvas.releasePointerCapture === "function" && typeof pointerId === "number") {
    try {
      if (canvas.hasPointerCapture(pointerId)) {
        canvas.releasePointerCapture(pointerId);
      }
    } catch (_) {
      // 無視
    }
  }
}

function handlePointerDown(event) {
  if (!sessionState) return;
  if (event.cancelable) {
    event.preventDefault();
  }
  const pos = getCanvasPointerPos(event);
  const pointerType = event.pointerType || "mouse";
  activePointers.set(event.pointerId, { x: pos.x, y: pos.y });

  if (activePointers.size >= 2) {
    if (dragState) {
      releasePointerSafely(dragState.pointerId);
    }
    dragState = null;
    handPanState = null;
    boardPanState = null;
    const pMetrics = getTwoPointerMetrics();
    const boardMetrics = getCanvasBoardMetrics(canvas, boardPanX, boardPanY, boardScale);
    if (pMetrics) {
      pinchState = {
        initialDist: pMetrics.dist,
        initialScale: boardScale,
        initialPanX: boardPanX,
        initialPanY: boardPanY,
        centerX: pMetrics.centerX,
        centerY: pMetrics.centerY,
        boardCenterX: boardMetrics.boardRect.x + boardMetrics.boardRect.w / 2,
        boardCenterY: boardMetrics.boardRect.y + boardMetrics.boardRect.h / 2
      };
    }
    return;
  }

  const hitPad = pointerType === "touch" ? 6 : 2;

  const scrollControls = getHandScrollControlRects(canvas);
  if (hitTestRect(pos.x, pos.y, scrollControls.leftBtn, hitPad)) {
    stepHandScroll(-170);
    return;
  }
  if (hitTestRect(pos.x, pos.y, scrollControls.rightBtn, hitPad)) {
    stepHandScroll(170);
    return;
  }

  const metrics = getCanvasBoardMetrics(canvas, boardPanX, boardPanY, boardScale);

  if (isGameFinished) {
    const viewport = getHandViewportRect(canvas);
    if (hitTestRect(pos.x, pos.y, viewport, hitPad)) {
      handPanState = { startX: pos.x, initialScrollX: handScrollX };
      return;
    }
    if (hitTestRect(pos.x, pos.y, metrics.boardRect)) {
      boardPanState = {
        startX: pos.x,
        startY: pos.y,
        initialPanX: boardPanX,
        initialPanY: boardPanY
      };
    }
    return;
  }

  if (resetPhase === "selecting_card") {
    const viewerName = sessionState.playerName || getActivePlayerName();
    const isTarget = !resetTargetPlayer || viewerName === resetTargetPlayer;

    if (isTarget) {
      if (hitTestRect(pos.x, pos.y, lastButtonRects.confirmResetCard, hitPad)) {
        confirmAutoPlacedResetCard();
        return;
      }
      if (hitTestRect(pos.x, pos.y, lastButtonRects.clearResetCard, hitPad)) {
        selectedResetCardUid = null;
        persistSharedGameState();
        return;
      }

      const hand = getViewerHand();
      const handRects = getHandCardRects(canvas, hand.length, handScrollX);
      for (let i = 0; i < handRects.length; i++) {
        if (hitTestRect(pos.x, pos.y, handRects[i], hitPad)) {
          selectedResetCardUid = hand[i].uid;
          persistSharedGameState();
          return;
        }
      }
    }

    const viewport = getHandViewportRect(canvas);
    if (hitTestRect(pos.x, pos.y, viewport, hitPad)) {
      handPanState = { startX: pos.x, initialScrollX: handScrollX };
      return;
    }
    if (hitTestRect(pos.x, pos.y, metrics.boardRect)) {
      boardPanState = {
        startX: pos.x,
        startY: pos.y,
        initialPanX: boardPanX,
        initialPanY: boardPanY
      };
    }
    return;
  }

  if (resetPhase === "waiting_2s") {
    const viewport = getHandViewportRect(canvas);
    if (hitTestRect(pos.x, pos.y, viewport, hitPad)) {
      handPanState = { startX: pos.x, initialScrollX: handScrollX };
      return;
    }
    if (hitTestRect(pos.x, pos.y, metrics.boardRect)) {
      boardPanState = {
        startX: pos.x,
        startY: pos.y,
        initialPanX: boardPanX,
        initialPanY: boardPanY
      };
    }
    return;
  }

  if (isMyTurn()) {
    if (!pendingPlacement) {
      if (hitTestRect(pos.x, pos.y, lastButtonRects.penaltyDraw, hitPad)) {
        executePenaltyDraw();
        return;
      }
      if (hitTestRect(pos.x, pos.y, lastButtonRects.drawCard, hitPad)) {
        drawOneFromSharedDeck();
        return;
      }
      if (hitTestRect(pos.x, pos.y, lastButtonRects.passTurn, hitPad)) {
        passCurrentTurn();
        return;
      }
    }

    if (pendingPlacement) {
      if (hitTestRect(pos.x, pos.y, lastButtonRects.rotateRight, hitPad)) {
        rotatePending(1);
        return;
      }
      if (hitTestRect(pos.x, pos.y, lastButtonRects.rotateLeft, hitPad)) {
        rotatePending(-1);
        return;
      }
      if (hitTestRect(pos.x, pos.y, lastButtonRects.confirm, hitPad)) {
        if (pendingPlacement.isValidConnection) {
          confirmPending();
        }
        return;
      }
      if (hitTestRect(pos.x, pos.y, lastButtonRects.cancel, hitPad)) {
        cancelPending();
        return;
      }

      const cellX = metrics.originX + pendingPlacement.gx * metrics.step;
      const cellY = metrics.originY + pendingPlacement.gy * metrics.step;
      if (
        pos.x >= cellX - hitPad &&
        pos.x <= cellX + metrics.tileSize + hitPad &&
        pos.y >= cellY - hitPad &&
        pos.y <= cellY + metrics.tileSize + hitPad
      ) {
        capturePointerSafely(event.pointerId);
        const hoverCell = computeHoverCellFromPointer(pos, pointerType, metrics) || {
          gx: pendingPlacement.gx,
          gy: pendingPlacement.gy
        };
        dragState = {
          pointerId: event.pointerId,
          pointerType,
          startX: pos.x,
          startY: pos.y,
          isDragging: true,
          card: { ...pendingPlacement.card, rotation: pendingPlacement.rotation },
          pointerX: pos.x,
          pointerY: pos.y,
          hoverCell,
          hoverEval: evaluateConnection(
            hoverCell.gx,
            hoverCell.gy,
            pendingPlacement.card,
            pendingPlacement.rotation
          )
        };
        pendingPlacement = null;
        return;
      }
    }

    const hand = getViewerHand();
    const handRects = getHandCardRects(canvas, hand.length, handScrollX);
    for (let i = handRects.length - 1; i >= 0; i--) {
      if (hitTestRect(pos.x, pos.y, handRects[i], hitPad)) {
        capturePointerSafely(event.pointerId);
        dragState = {
          pointerId: event.pointerId,
          pointerType,
          startX: pos.x,
          startY: pos.y,
          isDragging: pointerType === "touch",
          card: { ...hand[i] },
          pointerX: pos.x,
          pointerY: pos.y,
          hoverCell: null,
          hoverEval: null
        };
        if (dragState.isDragging) {
          const metricsNow = getCanvasBoardMetrics(canvas, boardPanX, boardPanY, boardScale);
          const hoverCell = computeHoverCellFromPointer(pos, pointerType, metricsNow);
          dragState.hoverCell = hoverCell;
          dragState.hoverEval = hoverCell
            ? evaluateConnection(hoverCell.gx, hoverCell.gy, dragState.card, dragState.card.rotation || 0)
            : null;
        }
        return;
      }
    }
  }

  const viewport = getHandViewportRect(canvas);
  if (hitTestRect(pos.x, pos.y, viewport, hitPad)) {
    handPanState = { startX: pos.x, initialScrollX: handScrollX };
    return;
  }

  if (hitTestRect(pos.x, pos.y, metrics.boardRect)) {
    boardPanState = {
      startX: pos.x,
      startY: pos.y,
      initialPanX: boardPanX,
      initialPanY: boardPanY
    };
  }
}

function handlePointerMove(event) {
  if (event.cancelable && (event.pointerType === "touch" || dragState || handPanState || boardPanState)) {
    event.preventDefault();
  }
  const pos = getCanvasPointerPos(event);
  if (activePointers.has(event.pointerId)) {
    activePointers.set(event.pointerId, { x: pos.x, y: pos.y });
  }

  if (pinchState && activePointers.size >= 2) {
    const pMetrics = getTwoPointerMetrics();
    if (pMetrics) {
      const rawScale = pinchState.initialScale * (pMetrics.dist / pinchState.initialDist);
      const nextScale = Math.min(2.2, Math.max(0.5, Number(rawScale.toFixed(2))));
      const ratio = nextScale / pinchState.initialScale;
      const cx = pinchState.boardCenterX;
      const cy = pinchState.boardCenterY;

      boardScale = nextScale;
      boardPanX =
        pMetrics.centerX -
        cx -
        (pinchState.centerX - cx - pinchState.initialPanX) * ratio;
      boardPanY =
        pMetrics.centerY -
        cy -
        (pinchState.centerY - cy - pinchState.initialPanY) * ratio;
    }
    return;
  }

  if (handPanState) {
    const dx = pos.x - handPanState.startX;
    handScrollX = handPanState.initialScrollX - dx;
    clampHandScroll(getViewerHand().length);
    return;
  }

  if (boardPanState) {
    boardPanX = boardPanState.initialPanX + (pos.x - boardPanState.startX);
    boardPanY = boardPanState.initialPanY + (pos.y - boardPanState.startY);
    return;
  }

  if (!dragState || event.pointerId !== dragState.pointerId) return;

  const movedDist = Math.hypot(pos.x - dragState.startX, pos.y - dragState.startY);
  if (!dragState.isDragging && movedDist >= DRAG_THRESHOLD_PX) {
    dragState.isDragging = true;
  }

  dragState.pointerX = pos.x;
  dragState.pointerY = pos.y;

  if (!dragState.isDragging) {
    dragState.hoverCell = null;
    dragState.hoverEval = null;
    return;
  }

  const metrics = getCanvasBoardMetrics(canvas, boardPanX, boardPanY, boardScale);
  const hoverCell = computeHoverCellFromPointer(pos, dragState.pointerType, metrics);
  dragState.hoverCell = hoverCell;

  if (hoverCell) {
    dragState.hoverEval = evaluateConnection(
      hoverCell.gx,
      hoverCell.gy,
      dragState.card,
      dragState.card.rotation || 0
    );
  } else {
    dragState.hoverEval = null;
  }
}

function handlePointerUp(event) {
  if (event && typeof event.pointerId === "number") {
    activePointers.delete(event.pointerId);
    releasePointerSafely(event.pointerId);
  }

  if (activePointers.size < 2) {
    pinchState = null;
  }

  if (handPanState) {
    handPanState = null;
  }
  if (boardPanState) {
    boardPanState = null;
  }

  if (!dragState) return;
  if (event && typeof event.pointerId === "number" && event.pointerId !== dragState.pointerId) {
    return;
  }

  const { card, hoverCell, isDragging } = dragState;
  dragState = null;

  if (!isDragging || !hoverCell) {
    return;
  }

  const initialRotation = card.rotation || 0;
  const evalResult = evaluateConnection(hoverCell.gx, hoverCell.gy, card, initialRotation);

  pendingPlacement = {
    card,
    gx: hoverCell.gx,
    gy: hoverCell.gy,
    rotation: initialRotation,
    isValidConnection: evalResult.isValid,
    reason: evalResult.reason
  };
}

function handleWheel(event) {
  const pos = getCanvasPointerPos(event);

  const handViewport = getHandViewportRect(canvas);
  if (hitTestRect(pos.x, pos.y, handViewport)) {
    event.preventDefault();
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    stepHandScroll(delta);
    return;
  }

  const metrics = getCanvasBoardMetrics(canvas, boardPanX, boardPanY, boardScale);
  if (hitTestRect(pos.x, pos.y, metrics.boardRect)) {
    event.preventDefault();
    const zoomFactor = event.deltaY < 0 ? 1.1 : 0.9;
    const nextScale = Math.min(2.2, Math.max(0.5, Number((boardScale * zoomFactor).toFixed(2))));

    const cx = metrics.boardRect.x + metrics.boardRect.w / 2;
    const cy = metrics.boardRect.y + metrics.boardRect.h / 2;
    const ratio = nextScale / boardScale;
    boardPanX = pos.x - cx - (pos.x - cx - boardPanX) * ratio;
    boardPanY = pos.y - cy - (pos.y - cy - boardPanY) * ratio;
    boardScale = nextScale;
  }
}

function loop(timestamp) {
  if (!sessionState) return;

  const { roomCode, playerName, maxPlayers, players } = sessionState;
  const viewerName = playerName || getActivePlayerName();
  const activePlayerName = getActivePlayerName();
  const myHand = getViewerHand();
  clampHandScroll(myHand.length);

  const otherPlayers = players
    .filter((name) => name !== viewerName)
    .slice(0, Math.max(0, maxPlayers - 1))
    .map((name) => ({
      name,
      cardCount: (handsByPlayer[name] || []).length,
      rankIndex: finishedOrder.indexOf(name)
    }));

  const drawResult = drawGameFrame(
    ctx,
    canvas,
    {
      roomCode,
      playerName: viewerName,
      activePlayerName,
      canAct: isMyTurn() && resetPhase === "none" && !isGameFinished,
      hasDrawnThisTurn,
      pendingPenaltyCount,
      lastPlacedCell,
      boardResetNotice,
      consecutivePassCount,
      firstPassPlayerName,
      resetPhase,
      resetTargetPlayer,
      selectedResetCardUid,
      finishedOrder,
      rankings,
      isGameFinished,
      finishReason,
      handScrollX,
      boardPanX,
      boardPanY,
      boardScale,
      maxPlayers,
      players,
      turnIndex: currentTurnIndex,
      deckCount: sharedDeck.length,
      myHand,
      otherPlayers,
      boardCells,
      dragState,
      pendingPlacement
    },
    timestamp
  );

  if (drawResult && drawResult.buttonRects) {
    lastButtonRects = drawResult.buttonRects;
  } else {
    lastButtonRects = {};
  }

  animationFrameId = requestAnimationFrame(loop);
}

export async function mountGameScreen(config) {
  sessionState = config;
  dbInstance = config.db || null;
  exitCallback = config.onExitToLobby || null;
  detachGameListener();

  const playerList =
    Array.isArray(config.players) && config.players.length > 0
      ? config.players
      : [config.playerName || "Player"];

  handScrollX = 0;
  handPanState = null;
  boardPanX = 0;
  boardPanY = 0;
  boardScale = 1;
  boardPanState = null;
  activePointers.clear();
  pinchState = null;
  dragState = null;
  pendingPlacement = null;
  lastButtonRects = {};

  roomLabelEl.textContent = `ルーム: ${config.roomCode}`;
  playerLabelEl.textContent = ` / プレイヤー: ${config.playerName}（${config.maxPlayers}人設定）`;

  const targetRef = gameStateRef();
  if (targetRef) {
    try {
      const snap = await get(targetRef);
      if (snap.exists()) {
        applyGameStateSnapshot(snap.val());
      } else {
        const initialDeck = createDeck(true);
        const dealt = dealHandsToPlayers(initialDeck, playerList, INITIAL_HAND_SIZE);
        handsByPlayer = dealt.hands;

        const nextDeck = [...dealt.remainingDeck];
        boardCells = {};
        if (nextDeck.length > 0) {
          const starterCard = nextDeck.shift();
          boardCells[cellKey(0, 0)] = {
            gx: 0,
            gy: 0,
            card: {
              ...starterCard,
              rotation: 0
            }
          };
        }

        sharedDeck = nextDeck;
        currentTurnIndex = 0;
        hasDrawnThisTurn = false;
        pendingPenaltyCount = 0;
        lastConnectorName = null;
        lastPlacedCell = null;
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

        await update(targetRef, buildSerializedGameState());
      }
    } catch (err) {
      console.error("Failed to initialize gameState:", err);
    }

    unsubscribeGameState = onValue(targetRef, (snap) => {
      if (!sessionState || !dbInstance) return;
      if (snap.exists()) {
        applyGameStateSnapshot(snap.val());
      }
    });
  }

  if (animationFrameId) {
    cancelAnimationFrame(animationFrameId);
  }
  animationFrameId = requestAnimationFrame(loop);
}

canvas.addEventListener("pointerdown", handlePointerDown, { passive: false });
window.addEventListener("pointermove", handlePointerMove, { passive: false });
window.addEventListener("pointerup", handlePointerUp);
window.addEventListener("pointercancel", handlePointerUp);
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("wheel", handleWheel, { passive: false });

returnLobbyBtn.addEventListener("click", () => {
  clearResetTimer();
  detachGameListener();
  if (animationFrameId) {
    cancelAnimationFrame(animationFrameId);
    animationFrameId = null;
  }
  dragState = null;
  pendingPlacement = null;
  handPanState = null;
  boardPanState = null;
  activePointers.clear();
  pinchState = null;
  if (typeof exitCallback === "function") {
    exitCallback();
  }
});