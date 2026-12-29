import { ref, get, update, onValue } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

export function serializeCard(card) {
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

export function deserializeCard(card) {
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

export function createGameSyncController(ctx) {
  let dbInstance = null;
  let roomCode = "";
  let unsubscribeGameState = null;
  let unsubscribeController = null;
  let latestRemoteUpdatedAt = 0;

  function persist(state) {
    if (!dbInstance || !roomCode) return;
    if (typeof ctx.canWriteController === "function" && !ctx.canWriteController()) return;

    const players = ctx.getAllPlayers();
    const serializedHands = {};
    for (const name of players) {
      serializedHands[name] = (state.handsByPlayer[name] || []).map(serializeCard);
    }
    const serializedBoard = {};
    for (const [k, entry] of Object.entries(state.boardCells)) {
      if (entry) serializedBoard[k] = { gx: entry.gx, gy: entry.gy, card: serializeCard(entry.card) };
    }

    const now = Date.now();
    const nextUpdatedAt = Math.max(now, latestRemoteUpdatedAt + 1);
    latestRemoteUpdatedAt = nextUpdatedAt;

    const basePath = `rooms/${roomCode}/gameState`;
    const updates = {
      [`${basePath}/updatedAt`]: nextUpdatedAt,
      [`${basePath}/turnOrder`]: Array.isArray(state.turnOrder) && state.turnOrder.length > 0 ? state.turnOrder : players,
      [`${basePath}/sharedDeck`]: state.sharedDeck.map(serializeCard),
      [`${basePath}/handsByPlayer`]: serializedHands,
      [`${basePath}/boardCells`]: serializedBoard,
      [`${basePath}/currentTurnIndex`]: state.currentTurnIndex,
      [`${basePath}/hasDrawnThisTurn`]: state.hasDrawnThisTurn,
      [`${basePath}/pendingPenaltyCount`]: state.pendingPenaltyCount,
      [`${basePath}/lastConnectorName`]: state.lastConnectorName || "",
      [`${basePath}/lastPlacedCell`]: state.lastPlacedCell ? { gx: state.lastPlacedCell.gx, gy: state.lastPlacedCell.gy } : null,
      [`${basePath}/boardResetNotice`]: state.boardResetNotice || "",
      [`${basePath}/consecutivePassCount`]: state.consecutivePassCount,
      [`${basePath}/firstPassPlayerName`]: state.firstPassPlayerName || "",
      [`${basePath}/finishedOrder`]: state.finishedOrder,
      [`${basePath}/rankings`]: state.rankings,
      [`${basePath}/isGameFinished`]: state.isGameFinished,
      [`${basePath}/finishReason`]: state.finishReason || "",
      [`${basePath}/resetPhase`]: state.resetPhase,
      [`${basePath}/resetTargetPlayer`]: state.resetTargetPlayer || "",
      [`${basePath}/selectedResetCardUid`]: state.selectedResetCardUid || "",
      [`${basePath}/lastPassedPlayerName`]: state.lastPassedPlayerName || "",
      [`${basePath}/lastPassAt`]: Number(state.lastPassAt) || 0,
      [`${basePath}/passBadges`]: state.passBadges && typeof state.passBadges === "object" ? state.passBadges : {}
    };

    if (state.disconnectedPlayers && typeof state.disconnectedPlayers === "object") {
      updates[`${basePath}/disconnectedPlayers`] = state.disconnectedPlayers;
    }

    const sid = ctx.sessionId || ctx.tabId;
    if (ctx.playerUid && sid) {
      updates[`rooms/${roomCode}/controller`] = {
        uid: ctx.playerUid,
        sessionId: sid,
        lastActionAt: now
      };
    }

    update(ref(dbInstance), updates).catch((err) => console.error("Firebase sync error:", err));
  }

  function releaseDisconnect() {}

  function detach() {
    if (typeof unsubscribeGameState === "function") {
      unsubscribeGameState();
      unsubscribeGameState = null;
    }
    if (typeof unsubscribeController === "function") {
      unsubscribeController();
      unsubscribeController = null;
    }
    latestRemoteUpdatedAt = 0;
  }

  async function connect(config, onInitialMissing) {
    detach();
    dbInstance = config.db || null;
    roomCode = config.roomCode || "";
    if (!dbInstance || !roomCode) return;

    const ctrlRef = ref(dbInstance, `rooms/${roomCode}/controller`);
    const ctrlSnap = await get(ctrlRef);
    if (ctrlSnap.exists() && typeof ctx.onControllerChange === "function") {
      ctx.onControllerChange(ctrlSnap.val());
    }
    unsubscribeController = onValue(ctrlRef, (s) => {
      if (ctx.isSessionActive() && typeof ctx.onControllerChange === "function") {
        ctx.onControllerChange(s.exists() ? s.val() : null);
      }
    });

    const targetRef = ref(dbInstance, `rooms/${roomCode}/gameState`);
    const snap = await get(targetRef);
    if (snap.exists()) {
      const val = snap.val();
      const ts = Number(val?.updatedAt) || 0;
      if (ts > latestRemoteUpdatedAt) latestRemoteUpdatedAt = ts;
      ctx.onSnapshot(val);
    } else if (typeof onInitialMissing === "function") {
      onInitialMissing();
    }

    unsubscribeGameState = onValue(targetRef, (s) => {
      if (!ctx.isSessionActive() || !s.exists()) return;
      const val = s.val();
      const ts = Number(val?.updatedAt) || 0;
      if (ts > 0 && ts < latestRemoteUpdatedAt) return;
      if (ts > latestRemoteUpdatedAt) latestRemoteUpdatedAt = ts;
      ctx.onSnapshot(val);
    });
  }

  return { connect, persist, releaseDisconnect, detach };
}
