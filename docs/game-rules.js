import { getCardCodes, parseCardCode, rotateCardCode } from "./card.js";

export const INITIAL_HAND_SIZE = 3;
export const BLACK_EDGE_CODE = 5;

export function cellKey(gx, gy) {
  return `${gx},${gy}`;
}

export function hasBlackEdge(card) {
  if (!card || !Array.isArray(card.raw)) return false;
  return card.raw.slice(1, 5).includes(BLACK_EDGE_CODE);
}

export function shuffleCards(cards) {
  const copy = [...cards];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function createDeck(shouldShuffle = true, options = {}) {
  const codes = getCardCodes(options);
  const deck = codes.map((code, idx) => ({
    uid: `card_${idx + 1}_${Math.random().toString(36).slice(2, 7)}`,
    ...parseCardCode(code, idx),
    rotation: 0
  }));
  return shouldShuffle ? shuffleCards(deck) : deck;
}

export function dealHandsToPlayers(deck, playerNames, handSize = INITIAL_HAND_SIZE) {
  const nextDeck = [...deck];
  const nextHands = {};
  for (const name of playerNames) {
    nextHands[name] = [];
  }

  for (let round = 0; round < handSize; round++) {
    for (const name of playerNames) {
      if (nextDeck.length === 0) break;
      nextHands[name].push(nextDeck.shift());
    }
  }

  return { remainingDeck: nextDeck, hands: nextHands };
}

export function getRotatedEdges(card, rotation) {
  const [, top, right, bottom, left] = rotateCardCode(card.raw, rotation);
  return { top, right, bottom, left };
}

/**
 * 辺同士の接続可否判定。
 * - 0（道なし）同士や片側のみ0は接続不可。
 * - 5（黒／スペシャル）は0以外の任意の辺（通常色・黒含む）と接続可能（ワイルド辺仕様）。
 *   ※FFS追加カード（黒T字・90度2本線）でも同様のワイルド接続仕様で統一。
 */
export function edgesMatch(edgeA, edgeB) {
  if (edgeA === 0 || edgeB === 0) return false;
  if (edgeA === BLACK_EDGE_CODE || edgeB === BLACK_EDGE_CODE) return true;
  return edgeA === edgeB;
}

export function evaluateConnectionAt(cellsMap, gx, gy, card, rotation, penaltyCount = 0, currentHandCount = null) {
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

export function getCandidateNeighborCells(boardCells) {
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

export function computeValidSpotKeysForCard(boardCells, card, rotation, pendingPenaltyCount, handCount) {
  const set = new Set();
  if (!card) return set;
  const candidates = getCandidateNeighborCells(boardCells);
  for (const pos of candidates) {
    const res = evaluateConnectionAt(boardCells, pos.gx, pos.gy, card, rotation, pendingPenaltyCount, handCount);
    if (res.isValid) {
      set.add(cellKey(pos.gx, pos.gy));
    }
  }
  return set;
}

export function findBestPlacementForSelectedCard(boardCells, card, rotation, pendingPenaltyCount, handCount) {
  if (!card) return null;
  const candidates = getCandidateNeighborCells(boardCells);
  for (const pos of candidates) {
    const res = evaluateConnectionAt(boardCells, pos.gx, pos.gy, card, rotation, pendingPenaltyCount, handCount);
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
      evalResult: evaluateConnectionAt(boardCells, first.gx, first.gy, card, rotation, pendingPenaltyCount, handCount)
    };
  }
  return null;
}

/**
 * 盤面上に「物理的にいずれかのカード（山札・各プレイヤー手札）が配置可能な空きマス」が
 * 1つでも存在するかを判定する（閉じ切り判定）。
 * ペナルティ有無や上がり制限（handCount=1）は除外し、純粋に辺の接続可否で判定する。
 */
export function hasAnyPhysicalConnectionSpot(boardCells, sharedDeck, handsByPlayer) {
  const entries = Object.values(boardCells || {});
  if (entries.length === 0) return true;

  const candidateCards = [];
  if (Array.isArray(sharedDeck)) candidateCards.push(...sharedDeck);
  if (handsByPlayer && typeof handsByPlayer === "object") {
    for (const hand of Object.values(handsByPlayer)) {
      if (Array.isArray(hand)) candidateCards.push(...hand);
    }
  }
  if (candidateCards.length === 0) return false;

  const candidateCells = getCandidateNeighborCells(boardCells);
  if (candidateCells.length === 0) return false;

  const uniqueByRaw = new Map();
  for (const c of candidateCards) {
    const rawKey = Array.isArray(c.raw) ? c.raw.join(",") : String(c.uid);
    if (!uniqueByRaw.has(rawKey)) {
      uniqueByRaw.set(rawKey, c);
    }
  }

  for (const pos of candidateCells) {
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
