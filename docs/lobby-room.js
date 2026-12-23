import { ref, get, update, remove, runTransaction } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import { db, getGoogleDefaultName } from "./auth.js";
import { mountGameScreen } from "./game.js";
import { CONTROLLER_IDLE_MS, isControllerStale } from "./session-lock.js";

export const roomRef = (code) => ref(db, `rooms/${code}`);
export const controllerRef = (code) => ref(db, `rooms/${code}/controller`);

export const hasRequiredPlayerCount = (room) =>
  Boolean(room && Array.isArray(room.players) && room.maxPlayers > 0 && room.players.length === room.maxPlayers);

export const areAllPlayersReady = (room) =>
  hasRequiredPlayerCount(room) && room.players.every((p) => Boolean(p.ready));

export function hasUidInRoom(room, uid) {
  if (!room || !uid) return false;
  const inPlayers = Array.isArray(room.players) && room.players.some((p) => p && p.uid === uid);
  if (inPlayers) return true;
  const gsPlayers = room.gameState?.players;
  if (Array.isArray(gsPlayers)) {
    return gsPlayers.some((p) => p && p.uid === uid);
  }
  return false;
}

export function shuffleNames(names) {
  const copy = [...names];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function isSameNameSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return false;
  const setA = new Set(a);
  if (setA.size !== a.length) return false;
  return b.every((n) => setA.has(n));
}

export function toStringArray(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : Object.values(raw);
  return arr.filter((n) => typeof n === "string" && n.length > 0);
}

export function normalizePlayersList(rawPlayers) {
  if (!rawPlayers) return [];
  const arr = Array.isArray(rawPlayers) ? rawPlayers : Object.values(rawPlayers);
  return arr
    .filter((p) => p && typeof p.name === "string")
    .map((p) => ({ uid: typeof p.uid === "string" ? p.uid : "", name: p.name, ready: Boolean(p.ready) }));
}

export function getDisconnectedNames(rawGameState) {
  const disc = rawGameState?.disconnectedPlayers;
  if (!disc || typeof disc !== "object") return new Set();
  return new Set(Object.entries(disc).filter(([, flag]) => Boolean(flag)).map(([name]) => name));
}

export function normalizeRoom(rawRoom, fallbackCode = "") {
  if (!rawRoom || typeof rawRoom !== "object") return null;
  const disconnectedSet = getDisconnectedNames(rawRoom.gameState);
  const rawPlayers = normalizePlayersList(rawRoom.players);
  const players = rawPlayers.filter((p) => !disconnectedSet.has(p.name));
  const activeGamePlayers = toStringArray(rawRoom.activeGamePlayers).filter((n) => !disconnectedSet.has(n));
  const rawTurnOrder = rawRoom.gameState?.turnOrder ?? rawRoom.turnOrder;
  const turnOrder = toStringArray(rawTurnOrder).filter((n) => !disconnectedSet.has(n));
  const ffsEnabled = Boolean(rawRoom.ffsEnabled ?? rawRoom.gameState?.ffsEnabled);
  const rawHandSize = Number(rawRoom.initialHandSize ?? rawRoom.gameState?.initialHandSize);
  const initialHandSize = rawHandSize === 3 ? 3 : 7;
  return {
    code: rawRoom.code || fallbackCode,
    maxPlayers: Number(rawRoom.maxPlayers) || 0,
    ffsEnabled,
    initialHandSize,
    started: Boolean(rawRoom.started),
    gameState: rawRoom.gameState || null,
    controller: rawRoom.controller && typeof rawRoom.controller === "object" ? rawRoom.controller : null,
    turnOrder,
    activeGamePlayers,
    players,
    rawPlayersCount: rawPlayers.length,
    disconnectedSet,
    createdAt: Number(rawRoom.createdAt) || Date.now()
  };
}

export async function claimRoomController(roomCode, uid, sessionId, { forceTakeover = false } = {}) {
  if (!roomCode || !uid || !sessionId) return { ok: false, reason: "INVALID_ARGS" };
  const now = Date.now();
  const tx = await runTransaction(controllerRef(roomCode), (curr) => {
    const stale = isControllerStale(curr, now, CONTROLLER_IDLE_MS);
    const sameOwner = curr && curr.uid === uid && (curr.sessionId || curr.tabId) === sessionId;
    if (!curr || sameOwner || stale || forceTakeover) {
      return {
        uid,
        sessionId,
        lastActionAt: now
      };
    }
    return curr;
  });
  const finalCtrl = tx.snapshot?.val() || null;
  const ownerId = finalCtrl?.sessionId || finalCtrl?.tabId;
  const acquired = Boolean(tx.committed && finalCtrl && finalCtrl.uid === uid && ownerId === sessionId);
  return { ok: acquired, controller: finalCtrl };
}

export async function touchRoomController(roomCode, uid, sessionId) {
  if (!roomCode || !uid || !sessionId) return false;
  const snap = await get(controllerRef(roomCode));
  const curr = snap.val();
  const ownerId = curr?.sessionId || curr?.tabId;
  if (!curr || curr.uid !== uid || ownerId !== sessionId) return false;
  await update(controllerRef(roomCode), { lastActionAt: Date.now() });
  return true;
}

export async function releaseRoomControllerIfOwner(roomCode, sessionId) {
  if (!roomCode || !sessionId) return;
  await runTransaction(controllerRef(roomCode), (curr) => {
    const ownerId = curr?.sessionId || curr?.tabId;
    if (curr && ownerId === sessionId) return null;
    return curr;
  }).catch(() => {});
}

export function generateFourDigitCode(existingRoomsObj = {}) {
  let code = "";
  let guard = 0;
  do {
    code = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    guard += 1;
  } while (existingRoomsObj?.[code] && guard < 100);
  return code;
}

export function isRoomHost(room, currentUser, activePlayerName) {
  if (!room || !Array.isArray(room.players) || room.players.length === 0) return false;
  const host = room.players[0];
  return Boolean((currentUser && host.uid && host.uid === currentUser.uid) || host.name === activePlayerName);
}

export async function pruneDisconnectedPlayersFromRoom(roomCode, room) {
  if (!roomCode || !room || room.disconnectedSet.size === 0 || room.players.length === room.rawPlayersCount) return;
  try {
    if (room.players.length === 0) {
      await remove(roomRef(roomCode));
      return;
    }
    const nextActive = room.activeGamePlayers.filter((n) => !room.disconnectedSet.has(n));
    const nextTurnOrder = room.turnOrder.filter((n) => !room.disconnectedSet.has(n));
    const updates = {
      players: room.players.map((p) => ({ ...p, ready: false })),
      activeGamePlayers: nextActive,
      turnOrder: nextTurnOrder
    };
    if (nextActive.length === 0) {
      updates.started = false;
      updates.gameState = null;
      updates.turnOrder = [];
      updates.controller = null;
    }
    await update(roomRef(roomCode), updates);
  } catch (err) {
    console.error("Failed to prune disconnected players:", err);
  }
}

export async function enterGameSession(ctx, roomCode, room, playerName, turnOrder) {
  const currentUser = ctx.getCurrentUser();
  if (!currentUser) return;
  const sessionId = ctx.getSessionId ? ctx.getSessionId() : ctx.getTabId();
  await claimRoomController(roomCode, currentUser.uid, sessionId, { forceTakeover: false });

  ctx.clearGameStartTimer?.();
  ctx.setGameSessionState({ isInGame: true, startingRoomCode: roomCode });
  ctx.setScreen("game");

  const lobbyNames = room.players.map((p) => p.name);
  const resolvedOrder = isSameNameSet(turnOrder, lobbyNames) ? turnOrder : lobbyNames;

  mountGameScreen({
    db,
    roomCode,
    playerUid: currentUser.uid,
    sessionId,
    tabId: sessionId,
    playerName,
    maxPlayers: room.maxPlayers,
    ffsEnabled: Boolean(room.ffsEnabled),
    initialHandSize: room.initialHandSize === 3 ? 3 : 7,
    players: resolvedOrder,
    turnOrder: resolvedOrder,
    onExitToLobby: async () => {
      const user = ctx.getCurrentUser();
      if (!user) {
        ctx.clearGameStartTimer?.();
        ctx.setGameSessionState({ isInGame: false, startingRoomCode: null });
        ctx.setScreen("auth");
        return;
      }

      ctx.clearGameStartTimer?.();
      ctx.setGameSessionState({ isInGame: false, startingRoomCode: null });

      let shouldShowWaiting = false;
      let latestAfter = null;

      try {
        const snap = await get(roomRef(roomCode));
        if (snap.exists()) {
          const latest = normalizeRoom(snap.val(), roomCode);
          const basePlayers = latest ? latest.players : room.players;
          const resetLobbyPlayers = basePlayers.map((p) => ({ ...p, ready: false }));
          const remainingGame = (latest ? latest.activeGamePlayers : lobbyNames).filter(
            (n) => n !== playerName && !latest?.disconnectedSet?.has(n)
          );
          const remainingTurnOrder = (latest?.turnOrder || resolvedOrder).filter((n) =>
            resetLobbyPlayers.some((p) => p.name === n)
          );

          if (resetLobbyPlayers.length === 0) {
            await remove(roomRef(roomCode));
          } else if (remainingGame.length === 0) {
            await update(roomRef(roomCode), {
              started: false,
              gameState: null,
              controller: null,
              turnOrder: [],
              activeGamePlayers: [],
              players: resetLobbyPlayers
            });
            shouldShowWaiting = true;
          } else {
            await update(roomRef(roomCode), {
              started: true,
              turnOrder: remainingTurnOrder,
              activeGamePlayers: remainingGame,
              players: resetLobbyPlayers
            });
            shouldShowWaiting = true;
          }

          if (shouldShowWaiting) {
            const snapAfter = await get(roomRef(roomCode));
            if (snapAfter.exists()) {
              latestAfter = normalizeRoom(snapAfter.val(), roomCode);
            }
          }
        }
      } catch (err) {
        console.error(err);
      }

      ctx.clearGameStartTimer?.();
      if (!shouldShowWaiting || !latestAfter) {
        ctx.clearCurrentRoom();
        ctx.showLobbyStep("login");
        return;
      }
      ctx.renderWaitingRoom(latestAfter);
      ctx.showLobbyStep("waiting");
    }
  });
}

export async function tryStartRoomGame(ctx, roomCode, room) {
  const currentUser = ctx.getCurrentUser();
  if (!room || ctx.isInGame() || ctx.getStartingRoomCode() === roomCode || !currentUser) return;
  if (!areAllPlayersReady(room) && !room.started) return;

  ctx.clearGameStartTimer?.();
  ctx.setGameSessionState({ isInGame: false, startingRoomCode: roomCode });
  try {
    const host = isRoomHost(room, currentUser, ctx.getActivePlayerName());
    if (host) {
      await runTransaction(roomRef(roomCode), (raw) => {
        if (!raw || typeof raw !== "object") return raw;
        const players = normalizePlayersList(raw.players);
        const maxPlayers = Number(raw.maxPlayers) || 0;
        const allReady = maxPlayers > 0 && players.length === maxPlayers && players.every((p) => Boolean(p.ready));
        if (!allReady && !raw.started) return raw;

        const names = players.map((p) => p.name);
        const existingOrder = toStringArray(raw.gameState?.turnOrder ?? raw.turnOrder);
        const nextOrder = isSameNameSet(existingOrder, names) ? existingOrder : shuffleNames(names);

        const nextActive = toStringArray(raw.activeGamePlayers);
        const ffsFlag = Boolean(raw.ffsEnabled ?? raw.gameState?.ffsEnabled);
        const handSize = Number(raw.initialHandSize ?? raw.gameState?.initialHandSize) === 3 ? 3 : 7;
        raw.ffsEnabled = ffsFlag;
        raw.initialHandSize = handSize;
        raw.started = true;
        raw.turnOrder = nextOrder;
        raw.activeGamePlayers = nextActive.length > 0 ? nextActive : names;
        const sessionId = ctx.getSessionId ? ctx.getSessionId() : ctx.getTabId();
        if (!raw.controller) {
          raw.controller = { uid: currentUser.uid, sessionId, lastActionAt: Date.now() };
        }
        if (raw.gameState && typeof raw.gameState === "object") {
          raw.gameState.turnOrder = nextOrder;
          raw.gameState.ffsEnabled = ffsFlag;
          raw.gameState.initialHandSize = handSize;
        }
        return raw;
      });
    }

    const snap = await get(roomRef(roomCode));
    if (!snap.exists()) return;
    const finalizedRoom = normalizeRoom(snap.val(), roomCode);
    if (!finalizedRoom || !finalizedRoom.started) return;

    const lobbyNames = finalizedRoom.players.map((p) => p.name);
    const finalizedOrder = isSameNameSet(finalizedRoom.turnOrder, lobbyNames) ? finalizedRoom.turnOrder : lobbyNames;
    const currentName = ctx.getActivePlayerName() || ctx.getSavedAccountName() || getGoogleDefaultName(currentUser) || "Player";
    await enterGameSession(ctx, roomCode, finalizedRoom, currentName, finalizedOrder);
  } catch (err) {
    console.error("Failed to start game:", err);
  } finally {
    if (!ctx.isInGame()) ctx.setGameSessionState({ startingRoomCode: null });
  }
}
