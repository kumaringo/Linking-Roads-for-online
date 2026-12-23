import { ref, get, update, onValue, onDisconnect } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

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
  let playerName = "";
  let unsubscribeGameState = null;
  let unsubscribeController = null;
  let disconnectRef = null;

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
    const updates = {
      [`rooms/${roomCode}/gameState`]: {
        turnOrder: Array.isArray(state.turnOrder) && state.turnOrder.length > 0 ? state.turnOrder : players,
        sharedDeck: state.sharedDeck.map(serializeCard),
        handsByPlayer: serializedHands,
        boardCells: serializedBoard,
        currentTurnIndex: state.currentTurnIndex,
        hasDrawnThisTurn: state.hasDrawnThisTurn,
        pendingPenaltyCount: state.pendingPenaltyCount,
        lastConnectorName: state.lastConnectorName || "",
        lastPlacedCell: state.lastPlacedCell ? { gx: state.lastPlacedCell.gx, gy: state.lastPlacedCell.gy } : null,
        boardResetNotice: state.boardResetNotice || "",
        consecutivePassCount: state.consecutivePassCount,
        firstPassPlayerName: state.firstPassPlayerName || "",
        finishedOrder: state.finishedOrder,
        rankings: state.rankings,
        isGameFinished: state.isGameFinished,
        finishReason: state.finishReason || "",
        resetPhase: state.resetPhase,
        resetTargetPlayer: state.resetTargetPlayer || "",
        selectedResetCardUid: state.selectedResetCardUid || "",
        disconnectedPlayers: state.disconnectedPlayers
      }
    };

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

  function releaseDisconnect() {
    if (disconnectRef) {
      onDisconnect(disconnectRef).cancel().catch(() => {});
      disconnectRef = null;
    }
  }

  function detach() {
    releaseDisconnect();
    if (typeof unsubscribeGameState === "function") {
      unsubscribeGameState();
      unsubscribeGameState = null;
    }
    if (typeof unsubscribeController === "function") {
      unsubscribeController();
      unsubscribeController = null;
    }
  }

  async function connect(config, onInitialMissing) {
    detach();
    dbInstance = config.db || null;
    roomCode = config.roomCode || "";
    playerName = config.playerName || "";
    if (!dbInstance || !roomCode) return;

    // 最後の1人切断時にフラグ削除は行わず、disconnectedPlayers の参照は維持
    disconnectRef = ref(dbInstance, `rooms/${roomCode}/gameState/disconnectedPlayers/${playerName}`);
    onDisconnect(disconnectRef).set(true).catch((err) => console.error("onDisconnect error:", err));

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
      ctx.onSnapshot(snap.val());
    } else if (typeof onInitialMissing === "function") {
      onInitialMissing();
    }

    unsubscribeGameState = onValue(targetRef, (s) => {
      if (ctx.isSessionActive() && s.exists()) ctx.onSnapshot(s.val());
    });
  }

  return { connect, persist, releaseDisconnect, detach };
}
