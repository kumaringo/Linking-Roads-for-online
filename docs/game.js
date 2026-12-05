import {
  ref,
  get,
  update,
  onValue
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import { CARD_CODES, COLOR_MAP, parseCardCode, rotateCardCode } from "./card.js";

const INITIAL_HAND_SIZE = 7;
const BLACK_EDGE_CODE = 4;
const DRAG_THRESHOLD_PX = 6;
const TOUCH_DRAG_LIFT_Y = 42;
const BASE_TILE_SIZE = 56;
const BASE_TILE_GAP = 4;

const roomLabelEl = document.getElementById("game-room-label");
const playerLabelEl = document.getElementById("game-player-label");
const returnLobbyBtn = document.getElementById("return-lobby-btn");

const otherPlayersEl = document.getElementById("other-players-container");
const statusBannerEl = document.getElementById("game-status-banner");
const boardViewportEl = document.getElementById("board-viewport");
const boardWorldEl = document.getElementById("board-world");
const offscreenIndicatorEl = document.getElementById("offscreen-indicator");
const pendingPopoverEl = document.getElementById("pending-popover");
const rankingOverlayEl = document.getElementById("ranking-overlay");
const sideActionPanelEl = document.getElementById("side-action-panel");
const handLabelEl = document.getElementById("hand-label");
const handViewportEl = document.getElementById("hand-viewport");
const handLeftBtn = document.getElementById("hand-scroll-left-btn");
const handRightBtn = document.getElementById("hand-scroll-right-btn");
const floatingDragCardEl = document.getElementById("floating-drag-card");

let renderFrameId = null;
let needsRender = true;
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

// 手札選択・仮置き・パン/ズーム管理
let selectedHandCard = null;
let boardPanX = 0;
let boardPanY = 0;
let boardScale = 1;
let boardPanState = null;
let activePointers = new Map();
let pinchState = null;
let dragState = null;
let pendingPlacement = null;

function requestDomRender() {
  needsRender = true;
}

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
  selectedHandCard = null;
  dragState = null;
  requestDomRender();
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
    selectedHandCard = null;
    dragState = null;
  } else {
    rankings = finishedOrder.map((name, idx) => ({
      rank: idx + 1,
      name,
      cardCount: 0
    }));
  }
  requestDomRender();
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
    edges:
      card.edges && typeof card.edges === "object"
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

  currentTurnIndex = typeof rawState.currentTurnIndex === "number" ? rawState.currentTurnIndex : 0;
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
  requestDomRender();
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

function evaluateConnection(gx, gy, card, rotation) {
  const handCount = getViewerHand().length;
  return evaluateConnectionAt(boardCells, gx, gy, card, rotation, pendingPenaltyCount, handCount);
}

function getCandidateNeighborCells() {
  const entries = Object.values(boardCells);
  if (entries.length === 0) {
    return [{ gx: 0, gy: 0 }];
  }

  const map = new Map();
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
      if (!boardCells[k] && !map.has(k)) {
        map.set(k, { gx: nx, gy: ny });
      }
    }
  }
  return Array.from(map.values());
}

function computeValidSpotKeysForCard(card, rotation) {
  const set = new Set();
  if (!card) return set;
  const candidates = getCandidateNeighborCells();
  for (const pos of candidates) {
    const res = evaluateConnection(pos.gx, pos.gy, card, rotation);
    if (res.isValid) {
      set.add(cellKey(pos.gx, pos.gy));
    }
  }
  return set;
}

function findBestPlacementForSelectedCard(card, rotation) {
  if (!card) return null;
  const candidates = getCandidateNeighborCells();
  for (const pos of candidates) {
    const res = evaluateConnection(pos.gx, pos.gy, card, rotation);
    if (res.isValid) {
      return { gx: pos.gx, gy: pos.gy, rotation, evalResult: res };
    }
  }
  if (candidates.length > 0) {
    const first = candidates[0];
    return {
      gx: first.gx,
      gy: first.gy,
      rotation,
      evalResult: evaluateConnection(first.gx, first.gy, card, rotation)
    };
  }
  return null;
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
  selectedHandCard = null;
  boardResetNotice = "繋がる場所がなくなりました。2秒後にカード選択へ進みます...";
  persistSharedGameState();
  requestDomRender();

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
    boardResetNotice = `${resetTargetPlayer} の番: 手札から1枚選択して「決定」を押してください`;
    persistSharedGameState();
    requestDomRender();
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
    requestDomRender();
    return;
  }

  const nextHand = hand.filter((c) => c.uid !== chosenCard.uid);
  handsByPlayer[viewerName] = nextHand;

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
  selectedHandCard = null;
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
  requestDomRender();
}

function rotateSelectedCard(deltaTurns) {
  if (!selectedHandCard) return;
  selectedHandCard = {
    ...selectedHandCard,
    rotation: ((((selectedHandCard.rotation || 0) + deltaTurns) % 4) + 4) % 4
  };
  requestDomRender();
}

function placeSelectedCardToPending(targetGx = null, targetGy = null) {
  if (!selectedHandCard || !isMyTurn()) return;
  const rot = selectedHandCard.rotation || 0;

  if (typeof targetGx === "number" && typeof targetGy === "number") {
    const evalResult = evaluateConnection(targetGx, targetGy, selectedHandCard, rot);
    pendingPlacement = {
      card: { ...selectedHandCard, rotation: rot },
      gx: targetGx,
      gy: targetGy,
      rotation: rot,
      isValidConnection: evalResult.isValid,
      reason: evalResult.reason
    };
    selectedHandCard = null;
    requestDomRender();
    return;
  }

  const best = findBestPlacementForSelectedCard(selectedHandCard, rot);
  if (!best) return;

  pendingPlacement = {
    card: { ...selectedHandCard, rotation: rot },
    gx: best.gx,
    gy: best.gy,
    rotation: rot,
    isValidConnection: best.evalResult.isValid,
    reason: best.evalResult.reason
  };
  selectedHandCard = null;
  requestDomRender();
}

function rotatePending(deltaTurns) {
  if (!pendingPlacement) return;
  pendingPlacement.rotation = (((pendingPlacement.rotation + deltaTurns) % 4) + 4) % 4;
  refreshPendingConnection();
}

function cancelPending() {
  pendingPlacement = null;
  dragState = null;
  requestDomRender();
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
  selectedHandCard = null;
  dragState = null;
  persistSharedGameState();
  requestDomRender();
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
  }

  hasDrawnThisTurn = true;

  if (drewLastDeckCard && finishedOrder.length === 0) {
    finalizeRankingsByHandCountOnDeckEmpty(
      `最後の山札を ${viewerName} が引いたため、手札が少ない順に順位を決定しました。`
    );
  }

  persistSharedGameState();
  requestDomRender();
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
  pendingPenaltyCount = 0;

  if (drewLastDeckCard && finishedOrder.length === 0) {
    finalizeRankingsByHandCountOnDeckEmpty(
      `最後の山札を ${viewerName} が引いたため、手札が少ない順に順位を決定しました。`
    );
  }

  persistSharedGameState();
  requestDomRender();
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
    selectedHandCard = null;
    dragState = null;
    boardResetNotice = `パスが1周したため盤面をリセットして山札から1枚配置しました。${starterPlayerName} から置いてください。`;

    if (drewLastDeckCard && finishedOrder.length === 0) {
      finalizeRankingsByHandCountOnDeckEmpty(
        `最後の山札が引かれたため、手札が少ない順に順位を決定しました。`
      );
    }

    persistSharedGameState();
    requestDomRender();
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
    requestDomRender();
    return;
  }

  const nextHand = hand.filter((c) => c.uid !== card.uid);
  handsByPlayer[viewerName] = nextHand;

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
  selectedHandCard = null;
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

function createCardSvgElement(card, rotationOverride = null) {
  const baseCode = card && Array.isArray(card.raw) ? card.raw : [0, 0, 0, 0, 0];
  const turns =
    rotationOverride !== null && rotationOverride !== undefined
      ? rotationOverride
      : card && typeof card.rotation === "number"
        ? card.rotation
        : 0;
  const [num, top, right, bottom, left] = rotateCardCode(baseCode, turns);

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 100 100");

  const baseRect = document.createElementNS(svgNS, "rect");
  baseRect.setAttribute("x", "0");
  baseRect.setAttribute("y", "0");
  baseRect.setAttribute("width", "100");
  baseRect.setAttribute("height", "100");
  baseRect.setAttribute("rx", "8");
  baseRect.setAttribute("fill", "#ffffff");
  baseRect.setAttribute("stroke", "#222222");
  baseRect.setAttribute("stroke-width", "2.5");
  svg.appendChild(baseRect);

  const center = 50;
  const hubRadius = 15;
  const edgeConfigs = [
    {
      code: top,
      line: { x1: center, y1: 14, x2: center, y2: center - hubRadius },
      rect: { x: center - 12, y: 2, width: 24, height: 12 },
      text: { x: center, y: 11 }
    },
    {
      code: right,
      line: { x1: center + hubRadius, y1: center, x2: 86, y2: center },
      rect: { x: 86, y: center - 12, width: 12, height: 24 },
      text: { x: 92, y: center + 4 }
    },
    {
      code: bottom,
      line: { x1: center, y1: center + hubRadius, x2: center, y2: 86 },
      rect: { x: center - 12, y: 86, width: 24, height: 12 },
      text: { x: center, y: 95 }
    },
    {
      code: left,
      line: { x1: 14, y1: center, x2: center - hubRadius, y2: center },
      rect: { x: 2, y: center - 12, width: 12, height: 24 },
      text: { x: 8, y: center + 4 }
    }
  ];

  for (const cfg of edgeConfigs) {
    const colorInfo = COLOR_MAP[cfg.code];
    if (!colorInfo) continue;

    const lineEl = document.createElementNS(svgNS, "line");
    lineEl.setAttribute("x1", String(cfg.line.x1));
    lineEl.setAttribute("y1", String(cfg.line.y1));
    lineEl.setAttribute("x2", String(cfg.line.x2));
    lineEl.setAttribute("y2", String(cfg.line.y2));
    lineEl.setAttribute("stroke", "#222222");
    lineEl.setAttribute("stroke-width", "2.5");
    svg.appendChild(lineEl);

    const rectEl = document.createElementNS(svgNS, "rect");
    rectEl.setAttribute("x", String(cfg.rect.x));
    rectEl.setAttribute("y", String(cfg.rect.y));
    rectEl.setAttribute("width", String(cfg.rect.width));
    rectEl.setAttribute("height", String(cfg.rect.height));
    rectEl.setAttribute("rx", "2");
    rectEl.setAttribute("fill", colorInfo.fill);
    rectEl.setAttribute("stroke", "#222222");
    rectEl.setAttribute("stroke-width", "2");
    svg.appendChild(rectEl);

    if (colorInfo.label) {
      const labelEl = document.createElementNS(svgNS, "text");
      labelEl.setAttribute("x", String(cfg.text.x));
      labelEl.setAttribute("y", String(cfg.text.y));
      labelEl.setAttribute("fill", "#ffffff");
      labelEl.setAttribute("font-size", "9");
      labelEl.setAttribute("font-weight", "bold");
      labelEl.setAttribute("text-anchor", "middle");
      labelEl.textContent = colorInfo.label;
      svg.appendChild(labelEl);
    }
  }

  const hubCircle = document.createElementNS(svgNS, "circle");
  hubCircle.setAttribute("cx", String(center));
  hubCircle.setAttribute("cy", String(center));
  hubCircle.setAttribute("r", String(hubRadius));
  hubCircle.setAttribute("fill", "#ffffff");
  hubCircle.setAttribute("stroke", "#222222");
  hubCircle.setAttribute("stroke-width", "2.5");
  svg.appendChild(hubCircle);

  if (num > 0) {
    const numText = document.createElementNS(svgNS, "text");
    numText.setAttribute("x", String(center));
    numText.setAttribute("y", String(center + 5.5));
    numText.setAttribute("fill", "#111111");
    numText.setAttribute("font-size", "16");
    numText.setAttribute("font-weight", "bold");
    numText.setAttribute("text-anchor", "middle");
    numText.textContent = String(num);
    svg.appendChild(numText);
  }

  return svg;
}

function getBoardGridCoordsFromClient(clientX, clientY) {
  const rect = boardViewportEl.getBoundingClientRect();
  const localX = clientX - rect.left;
  const localY = clientY - rect.top;

  const step = (BASE_TILE_SIZE + BASE_TILE_GAP) * boardScale;
  const tileSize = BASE_TILE_SIZE * boardScale;
  const centerX = rect.width / 2 + boardPanX;
  const centerY = rect.height / 2 + boardPanY;

  const gx = Math.round((localX - tileSize / 2 - (centerX - tileSize / 2)) / step);
  const gy = Math.round((localY - tileSize / 2 - (centerY - tileSize / 2)) / step);
  return { gx, gy, inside: localX >= -12 && localX <= rect.width + 12 && localY >= -12 && localY <= rect.height + 12 };
}

function updateFloatingDragVisual() {
  if (!dragState || !dragState.isDragging) {
    floatingDragCardEl.style.display = "none";
    return;
  }
  const size = dragState.pointerType === "touch" ? 76 : 68;
  const liftY = dragState.pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
  floatingDragCardEl.style.display = "block";
  floatingDragCardEl.style.width = `${size}px`;
  floatingDragCardEl.style.height = `${size}px`;
  floatingDragCardEl.style.left = `${dragState.clientX - size / 2}px`;
  floatingDragCardEl.style.top = `${dragState.clientY - size / 2 - liftY}px`;
  floatingDragCardEl.innerHTML = "";
  floatingDragCardEl.appendChild(createCardSvgElement(dragState.card, dragState.card.rotation || 0));
}

function getTwoPointerInfo() {
  const pts = Array.from(activePointers.values());
  if (pts.length < 2) return null;
  const [a, b] = pts;
  return {
    dist: Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY)),
    centerX: (a.clientX + b.clientX) / 2,
    centerY: (a.clientY + b.clientY) / 2
  };
}

function handleBoardPointerDown(event) {
  if (!sessionState || isGameFinished) return;
  if (event.target.closest(".pending-popover") || event.target.closest(".ranking-overlay")) {
    return;
  }
  if (event.cancelable) {
    event.preventDefault();
  }

  activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });

  if (activePointers.size >= 2) {
    boardPanState = null;
    const pInfo = getTwoPointerInfo();
    if (pInfo) {
      pinchState = {
        initialDist: pInfo.dist,
        initialScale: boardScale,
        initialPanX: boardPanX,
        initialPanY: boardPanY
      };
    }
    return;
  }

  const cellInfo = getBoardGridCoordsFromClient(event.clientX, event.clientY);

  if (selectedHandCard && isMyTurn() && !pendingPlacement && resetPhase === "none") {
    if (!boardCells[cellKey(cellInfo.gx, cellInfo.gy)]) {
      placeSelectedCardToPending(cellInfo.gx, cellInfo.gy);
      return;
    }
  }

  boardPanState = {
    pointerId: event.pointerId,
    startClientX: event.clientX,
    startClientY: event.clientY,
    initialPanX: boardPanX,
    initialPanY: boardPanY
  };
}

function handleHandCardPointerDown(event, card) {
  if (!sessionState || isGameFinished) return;
  const viewerName = sessionState.playerName || getActivePlayerName();

  if (resetPhase === "selecting_card") {
    if (!resetTargetPlayer || viewerName === resetTargetPlayer) {
      selectedResetCardUid = selectedResetCardUid === card.uid ? null : card.uid;
      persistSharedGameState();
      requestDomRender();
    }
    return;
  }

  if (!isMyTurn() || resetPhase !== "none" || pendingPlacement) return;
  if (event.cancelable) {
    event.preventDefault();
  }

  const currentRot =
    selectedHandCard && selectedHandCard.uid === card.uid ? selectedHandCard.rotation || 0 : card.rotation || 0;

  dragState = {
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
  };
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
      boardScale = nextScale;
      requestDomRender();
    }
    return;
  }

  if (boardPanState && event.pointerId === boardPanState.pointerId) {
    if (event.cancelable) event.preventDefault();
    boardPanX = boardPanState.initialPanX + (event.clientX - boardPanState.startClientX);
    boardPanY = boardPanState.initialPanY + (event.clientY - boardPanState.startClientY);
    requestDomRender();
    return;
  }

  if (!dragState || event.pointerId !== dragState.pointerId) return;
  if (event.cancelable) event.preventDefault();

  dragState.clientX = event.clientX;
  dragState.clientY = event.clientY;

  const moved = Math.hypot(event.clientX - dragState.startClientX, event.clientY - dragState.startClientY);
  if (!dragState.isDragging && moved >= DRAG_THRESHOLD_PX) {
    dragState.isDragging = true;
    selectedHandCard = null;
  }

  if (dragState.isDragging) {
    const liftY = dragState.pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
    const gInfo = getBoardGridCoordsFromClient(event.clientX, event.clientY - liftY);
    if (gInfo.inside) {
      dragState.hoverCell = { gx: gInfo.gx, gy: gInfo.gy };
      dragState.hoverEval = evaluateConnection(
        gInfo.gx,
        gInfo.gy,
        dragState.card,
        dragState.card.rotation || 0
      );
    } else {
      dragState.hoverCell = null;
      dragState.hoverEval = null;
    }
    updateFloatingDragVisual();
    requestDomRender();
  }
}

function handleGlobalPointerUp(event) {
  if (typeof event.pointerId === "number") {
    activePointers.delete(event.pointerId);
  }
  if (activePointers.size < 2) {
    pinchState = null;
  }
  if (boardPanState && event.pointerId === boardPanState.pointerId) {
    boardPanState = null;
  }

  if (!dragState || event.pointerId !== dragState.pointerId) return;

  const finishedDrag = dragState;
  dragState = null;
  floatingDragCardEl.style.display = "none";

  if (!finishedDrag.isDragging) {
    if (selectedHandCard && selectedHandCard.uid === finishedDrag.card.uid) {
      selectedHandCard = null;
    } else {
      selectedHandCard = { ...finishedDrag.card, rotation: finishedDrag.card.rotation || 0 };
    }
    requestDomRender();
    return;
  }

  if (!finishedDrag.hoverCell) {
    requestDomRender();
    return;
  }

  const rot = finishedDrag.card.rotation || 0;
  const evalResult = evaluateConnection(finishedDrag.hoverCell.gx, finishedDrag.hoverCell.gy, finishedDrag.card, rot);
  pendingPlacement = {
    card: finishedDrag.card,
    gx: finishedDrag.hoverCell.gx,
    gy: finishedDrag.hoverCell.gy,
    rotation: rot,
    isValidConnection: evalResult.isValid,
    reason: evalResult.reason
  };
  requestDomRender();
}

function renderOtherPlayersDom(viewerName, maxPlayers, players) {
  const others = players.filter((name) => name !== viewerName).slice(0, Math.max(0, maxPlayers - 1));
  otherPlayersEl.innerHTML = "";

  others.forEach((name) => {
    const count = (handsByPlayer[name] || []).length;
    const rankIdx = finishedOrder.indexOf(name);
    const rankText = rankIdx >= 0 ? ` [${rankIdx + 1}位]` : "";

    const cardEl = document.createElement("div");
    cardEl.className = "other-player-card";

    const titleEl = document.createElement("div");
    titleEl.className = "other-player-title";
    titleEl.textContent = `${name}${rankText}（${count}枚）`;
    cardEl.appendChild(titleEl);

    const backsEl = document.createElement("div");
    backsEl.className = "other-player-backs";
    const visible = Math.min(count, 7);
    for (let i = 0; i < visible; i++) {
      const back = document.createElement("span");
      back.className = "mini-card-back";
      backsEl.appendChild(back);
    }
    if (count > 7) {
      const more = document.createElement("span");
      more.className = "mini-card-more";
      more.textContent = `+${count - 7}`;
      backsEl.appendChild(more);
    }
    cardEl.appendChild(backsEl);
    otherPlayersEl.appendChild(cardEl);
  });
}

function renderBoardAndOverlaysDom(activePlayerName, validSpotKeys) {
  const tileSize = BASE_TILE_SIZE * boardScale;
  const step = (BASE_TILE_SIZE + BASE_TILE_GAP) * boardScale;

  boardWorldEl.style.transform = `translate(${boardPanX}px, ${boardPanY}px)`;
  boardWorldEl.innerHTML = "";

  const minG = -6;
  const maxG = 6;
  for (let gx = minG; gx <= maxG; gx++) {
    for (let gy = minG; gy <= maxG; gy++) {
      const key = cellKey(gx, gy);
      const cellEl = document.createElement("div");
      cellEl.className = "board-cell";
      cellEl.style.width = `${tileSize}px`;
      cellEl.style.height = `${tileSize}px`;
      cellEl.style.left = `${gx * step - tileSize / 2}px`;
      cellEl.style.top = `${gy * step - tileSize / 2}px`;

      if (validSpotKeys.has(key)) {
        cellEl.classList.add("valid-spot");
      }
      if (dragState && dragState.isDragging && dragState.hoverCell && dragState.hoverCell.gx === gx && dragState.hoverCell.gy === gy) {
        cellEl.classList.add(dragState.hoverEval && dragState.hoverEval.isValid ? "drag-hover-ok" : "drag-hover-ng");
      }

      const placedEntry = boardCells[key];
      if (placedEntry && placedEntry.card) {
        const placedTile = document.createElement("div");
        placedTile.className = "game-card-tile";
        placedTile.style.width = "100%";
        placedTile.style.height = "100%";
        placedTile.appendChild(createCardSvgElement(placedEntry.card, placedEntry.card.rotation || 0));
        cellEl.appendChild(placedTile);
      }

      if (pendingPlacement && pendingPlacement.gx === gx && pendingPlacement.gy === gy) {
        const pTile = document.createElement("div");
        pTile.className = `game-card-tile pending-card ${pendingPlacement.isValidConnection ? "" : "invalid"}`;
        pTile.style.width = "100%";
        pTile.style.height = "100%";
        pTile.appendChild(createCardSvgElement(pendingPlacement.card, pendingPlacement.rotation || 0));
        cellEl.appendChild(pTile);
      }

      boardWorldEl.appendChild(cellEl);
    }
  }

  // 画面外配置インジケーター
  if (lastPlacedCell) {
    const vpRect = boardViewportEl.getBoundingClientRect();
    const cardLeft = vpRect.width / 2 + boardPanX + lastPlacedCell.gx * step - tileSize / 2;
    const cardTop = vpRect.height / 2 + boardPanY + lastPlacedCell.gy * step - tileSize / 2;
    const cardRight = cardLeft + tileSize;
    const cardBottom = cardTop + tileSize;

    const outLeft = cardRight < 0;
    const outRight = cardLeft > vpRect.width;
    const outTop = cardBottom < 0;
    const outBottom = cardTop > vpRect.height;

    if (outLeft || outRight || outTop || outBottom) {
      offscreenIndicatorEl.style.display = "block";
      offscreenIndicatorEl.style.left = outLeft ? "4px" : outRight ? `${vpRect.width - 14}px` : `${Math.max(12, Math.min(vpRect.width - 12, cardLeft + tileSize / 2))}px`;
      offscreenIndicatorEl.style.top = outTop ? "4px" : outBottom ? `${vpRect.height - 14}px` : `${Math.max(12, Math.min(vpRect.height - 12, cardTop + tileSize / 2))}px`;
    } else {
      offscreenIndicatorEl.style.display = "none";
    }
  } else {
    offscreenIndicatorEl.style.display = "none";
  }

  // 仮置き操作ポップオーバー
  if (pendingPlacement && !isGameFinished) {
    pendingPopoverEl.style.display = "flex";
    pendingPopoverEl.innerHTML = "";

    const grid = document.createElement("div");
    grid.className = "pending-btn-grid";

    const rotRightBtn = document.createElement("button");
    rotRightBtn.type = "button";
    rotRightBtn.textContent = "右回転";
    rotRightBtn.style.background = "#1e293b";
    rotRightBtn.style.borderColor = "#94a3b8";
    rotRightBtn.addEventListener("click", () => rotatePending(1));

    const rotLeftBtn = document.createElement("button");
    rotLeftBtn.type = "button";
    rotLeftBtn.textContent = "左回転";
    rotLeftBtn.style.background = "#1e293b";
    rotLeftBtn.style.borderColor = "#94a3b8";
    rotLeftBtn.addEventListener("click", () => rotatePending(-1));

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.textContent = "決定";
    confirmBtn.disabled = !pendingPlacement.isValidConnection;
    confirmBtn.style.background = pendingPlacement.isValidConnection ? "#15803d" : "#334155";
    confirmBtn.style.borderColor = pendingPlacement.isValidConnection ? "#4ade80" : "#475569";
    confirmBtn.addEventListener("click", confirmPending);

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "戻る";
    cancelBtn.style.background = "#7f1d1d";
    cancelBtn.style.borderColor = "#f87171";
    cancelBtn.addEventListener("click", cancelPending);

    grid.appendChild(rotRightBtn);
    grid.appendChild(rotLeftBtn);
    grid.appendChild(confirmBtn);
    grid.appendChild(cancelBtn);
    pendingPopoverEl.appendChild(grid);

    const reasonEl = document.createElement("div");
    reasonEl.className = `pending-reason ${pendingPlacement.isValidConnection ? "ok" : "ng"}`;
    reasonEl.textContent = pendingPlacement.reason || "";
    pendingPopoverEl.appendChild(reasonEl);
  } else {
    pendingPopoverEl.style.display = "none";
    pendingPopoverEl.innerHTML = "";
  }

  // 順位オーバーレイ
  if (isGameFinished) {
    rankingOverlayEl.style.display = "flex";
    rankingOverlayEl.innerHTML = "";

    const title = document.createElement("div");
    title.className = "ranking-title";
    title.textContent = "順位確定";
    rankingOverlayEl.appendChild(title);

    if (finishReason) {
      const rEl = document.createElement("div");
      rEl.className = "ranking-reason";
      rEl.textContent = finishReason;
      rankingOverlayEl.appendChild(rEl);
    }

    rankings.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = `ranking-row ${idx === 0 ? "first" : ""}`;
      row.textContent = `${item.rank}位: ${item.name}（残り手札 ${item.cardCount}枚）`;
      rankingOverlayEl.appendChild(row);
    });
  } else {
    rankingOverlayEl.style.display = "none";
    rankingOverlayEl.innerHTML = "";
  }
}

function renderSideActionsDom(viewerName, canAct) {
  sideActionPanelEl.innerHTML = "";
  if (isGameFinished) return;

  if (resetPhase === "selecting_card") {
    const isTarget = !resetTargetPlayer || viewerName === resetTargetPlayer;
    const hint = document.createElement("div");
    hint.className = "side-sub-hint";
    hint.style.color = "#fde68a";
    hint.textContent = isTarget ? "手札を1枚選択" : `${resetTargetPlayer}が選択中`;
    sideActionPanelEl.appendChild(hint);

    if (!isTarget) return;

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.textContent = "決定（自動配置）";
    confirmBtn.disabled = !selectedResetCardUid;
    confirmBtn.style.background = selectedResetCardUid ? "#15803d" : "#334155";
    confirmBtn.style.borderColor = selectedResetCardUid ? "#4ade80" : "#475569";
    confirmBtn.addEventListener("click", confirmAutoPlacedResetCard);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.textContent = "選択解除";
    clearBtn.disabled = !selectedResetCardUid;
    clearBtn.style.background = "#1e293b";
    clearBtn.style.borderColor = "#64748b";
    clearBtn.addEventListener("click", () => {
      selectedResetCardUid = null;
      persistSharedGameState();
      requestDomRender();
    });

    sideActionPanelEl.appendChild(confirmBtn);
    sideActionPanelEl.appendChild(clearBtn);
    return;
  }

  if (!canAct) return;

  if (selectedHandCard && !pendingPlacement) {
    const rotRow = document.createElement("div");
    rotRow.className = "side-rot-row";

    const leftBtn = document.createElement("button");
    leftBtn.type = "button";
    leftBtn.textContent = "左回転";
    leftBtn.style.background = "#1e293b";
    leftBtn.style.borderColor = "#94a3b8";
    leftBtn.addEventListener("click", () => rotateSelectedCard(-1));

    const rightBtn = document.createElement("button");
    rightBtn.type = "button";
    rightBtn.textContent = "右回転";
    rightBtn.style.background = "#1e293b";
    rightBtn.style.borderColor = "#94a3b8";
    rightBtn.addEventListener("click", () => rotateSelectedCard(1));

    rotRow.appendChild(leftBtn);
    rotRow.appendChild(rightBtn);
    sideActionPanelEl.appendChild(rotRow);

    const placeBtn = document.createElement("button");
    placeBtn.type = "button";
    placeBtn.textContent = "配置";
    placeBtn.style.background = "#059669";
    placeBtn.style.borderColor = "#34d399";
    placeBtn.addEventListener("click", () => placeSelectedCardToPending());
    sideActionPanelEl.appendChild(placeBtn);

    const unselectBtn = document.createElement("button");
    unselectBtn.type = "button";
    unselectBtn.textContent = "選択解除";
    unselectBtn.style.background = "#334155";
    unselectBtn.style.borderColor = "#64748b";
    unselectBtn.addEventListener("click", () => {
      selectedHandCard = null;
      requestDomRender();
    });
    sideActionPanelEl.appendChild(unselectBtn);
  }

  const mainBtn = document.createElement("button");
  mainBtn.type = "button";
  if (pendingPenaltyCount > 0) {
    mainBtn.textContent = `ペナルティドロー (${pendingPenaltyCount})`;
    mainBtn.disabled = sharedDeck.length <= 0 || Boolean(pendingPlacement);
    mainBtn.style.background = sharedDeck.length > 0 && !pendingPlacement ? "#be123c" : "#334155";
    mainBtn.style.borderColor = sharedDeck.length > 0 && !pendingPlacement ? "#fb7185" : "#475569";
    mainBtn.addEventListener("click", executePenaltyDraw);
    sideActionPanelEl.appendChild(mainBtn);

    const pHint = document.createElement("div");
    pHint.className = "side-sub-hint";
    pHint.textContent = "数字カードを出すか受取る";
    sideActionPanelEl.appendChild(pHint);
  } else if (!hasDrawnThisTurn) {
    mainBtn.textContent = `ドロー (${sharedDeck.length})`;
    mainBtn.disabled = sharedDeck.length <= 0 || Boolean(pendingPlacement);
    mainBtn.style.background = sharedDeck.length > 0 && !pendingPlacement ? "#0284c7" : "#334155";
    mainBtn.style.borderColor = sharedDeck.length > 0 && !pendingPlacement ? "#38bdf8" : "#475569";
    mainBtn.addEventListener("click", drawOneFromSharedDeck);
    sideActionPanelEl.appendChild(mainBtn);
  } else {
    mainBtn.textContent = "パス";
    mainBtn.disabled = Boolean(pendingPlacement);
    mainBtn.style.background = !pendingPlacement ? "#d97706" : "#334155";
    mainBtn.style.borderColor = !pendingPlacement ? "#fbbf24" : "#475569";
    mainBtn.addEventListener("click", passCurrentTurn);
    sideActionPanelEl.appendChild(mainBtn);
  }
}

function renderHandDom(viewerName, activePlayerName, canAct, myHand) {
  handLabelEl.textContent = canAct
    ? `${viewerName}（あなたの番・手札 ${myHand.length}枚 / タップまたはドラッグ）`
    : `${viewerName}（手札 ${myHand.length}枚 / 現在の手番: ${activePlayerName}）`;

  handViewportEl.innerHTML = "";
  const dragUid = dragState && dragState.isDragging ? dragState.card.uid : null;
  const pendingUid = pendingPlacement ? pendingPlacement.card.uid : null;
  const selectedUid =
    resetPhase === "selecting_card"
      ? selectedResetCardUid
      : selectedHandCard
        ? selectedHandCard.uid
        : null;

  myHand.forEach((card) => {
    const tile = document.createElement("div");
    tile.className = "game-card-tile hand-card";

    if (selectedUid && card.uid === selectedUid) {
      tile.classList.add("selected-card");
    }
    if (card.uid === dragUid || card.uid === pendingUid) {
      tile.classList.add("hidden-in-hand");
    }

    const rot =
      selectedHandCard && selectedHandCard.uid === card.uid ? selectedHandCard.rotation || 0 : card.rotation || 0;
    tile.appendChild(createCardSvgElement(card, rot));
    tile.addEventListener("pointerdown", (e) => handleHandCardPointerDown(e, card), { passive: false });
    handViewportEl.appendChild(tile);
  });
}

function renderGameDom() {
  if (!sessionState) return;
  const { roomCode, playerName, maxPlayers, players } = sessionState;
  const viewerName = playerName || getActivePlayerName();
  const activePlayerName = getActivePlayerName();
  const canAct = isMyTurn() && resetPhase === "none" && !isGameFinished;
  const myHand = getViewerHand();

  if (selectedHandCard && !myHand.some((c) => c.uid === selectedHandCard.uid)) {
    selectedHandCard = null;
  }

  const validSpotKeys =
    selectedHandCard && isMyTurn() && !pendingPlacement
      ? computeValidSpotKeysForCard(selectedHandCard, selectedHandCard.rotation || 0)
      : new Set();

  if (boardResetNotice) {
    statusBannerEl.textContent = boardResetNotice;
    statusBannerEl.className = "status-banner notice";
  } else {
    const penaltyInfo = pendingPenaltyCount > 0 ? ` / 累積ペナルティ: ${pendingPenaltyCount}枚` : "";
    const zoomInfo = ` / ズーム: ${Math.round(boardScale * 100)}%`;
    statusBannerEl.textContent = isGameFinished
      ? `Room: ${roomCode}（${maxPlayers}人制） / ゲーム終了`
      : `Room: ${roomCode}（${maxPlayers}人制） / 山札残り: ${sharedDeck.length}枚 / 手番: ${activePlayerName}${penaltyInfo}${zoomInfo}`;
    statusBannerEl.className = "status-banner";
  }

  renderOtherPlayersDom(viewerName, maxPlayers, players);
  renderBoardAndOverlaysDom(activePlayerName, validSpotKeys);
  renderSideActionsDom(viewerName, canAct);
  renderHandDom(viewerName, activePlayerName, canAct, myHand);
}

function renderLoop() {
  if (!sessionState) return;
  if (needsRender) {
    needsRender = false;
    renderGameDom();
  }
  renderFrameId = requestAnimationFrame(renderLoop);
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

  boardPanX = 0;
  boardPanY = 0;
  boardScale = 1;
  boardPanState = null;
  activePointers.clear();
  pinchState = null;
  dragState = null;
  pendingPlacement = null;
  selectedHandCard = null;
  floatingDragCardEl.style.display = "none";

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

  needsRender = true;
  if (renderFrameId) {
    cancelAnimationFrame(renderFrameId);
  }
  renderFrameId = requestAnimationFrame(renderLoop);
}

boardViewportEl.addEventListener("pointerdown", handleBoardPointerDown, { passive: false });
window.addEventListener("pointermove", handleGlobalPointerMove, { passive: false });
window.addEventListener("pointerup", handleGlobalPointerUp);
window.addEventListener("pointercancel", handleGlobalPointerUp);

handLeftBtn.addEventListener("click", () => {
  handViewportEl.scrollBy({ left: -160, behavior: "smooth" });
});

handRightBtn.addEventListener("click", () => {
  handViewportEl.scrollBy({ left: 160, behavior: "smooth" });
});

boardViewportEl.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    boardScale = Math.min(2.2, Math.max(0.5, Number((boardScale * factor).toFixed(2))));
    requestDomRender();
  },
  { passive: false }
);

returnLobbyBtn.addEventListener("click", () => {
  clearResetTimer();
  detachGameListener();
  if (renderFrameId) {
    cancelAnimationFrame(renderFrameId);
    renderFrameId = null;
  }
  dragState = null;
  pendingPlacement = null;
  selectedHandCard = null;
  boardPanState = null;
  activePointers.clear();
  pinchState = null;
  floatingDragCardEl.style.display = "none";
  if (typeof exitCallback === "function") {
    exitCallback();
  }
});