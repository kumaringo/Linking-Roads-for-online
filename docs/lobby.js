import { ref, set, get, update, remove, onValue, runTransaction } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import {
  db,
  getGoogleDefaultName,
  loadOrSyncUserProfile,
  signInWithGoogle,
  signOutGoogle,
  subscribeAuthState
} from "./auth.js";
import { mountGameScreen } from "./game.js";

const els = {
  authScreen: document.getElementById("auth-screen"),
  lobbyScreen: document.getElementById("lobby-screen"),
  gameScreen: document.getElementById("game-screen"),
  authStatusText: document.getElementById("auth-status-text"),
  authError: document.getElementById("auth-error"),
  stepLogin: document.getElementById("step-login"),
  stepJoin: document.getElementById("step-join-room"),
  stepSettings: document.getElementById("step-room-settings"),
  stepWaiting: document.getElementById("step-waiting-room"),
  googleLoginBtn: document.getElementById("google-login-btn"),
  googleLogoutBtn: document.getElementById("google-logout-btn"),
  accountUidInfo: document.getElementById("account-uid-info"),
  accountDisplayNameInput: document.getElementById("account-display-name-input"),
  saveAccountNameBtn: document.getElementById("save-account-name-btn"),
  accountSaveStatus: document.getElementById("account-save-status"),
  lobbyError: document.getElementById("lobby-error"),
  createRoomBtn: document.getElementById("create-room-btn"),
  joinRoomBtn: document.getElementById("join-room-btn"),
  joinCodeInput: document.getElementById("join-code-input"),
  confirmJoinBtn: document.getElementById("confirm-join-btn"),
  backFromJoinBtn: document.getElementById("back-to-login-from-join-btn"),
  joinError: document.getElementById("join-error"),
  nextToWaitingBtn: document.getElementById("next-to-waiting-btn"),
  backFromSettingsBtn: document.getElementById("back-to-login-from-settings-btn"),
  waitingCode: document.getElementById("waiting-room-code"),
  waitingCapacity: document.getElementById("waiting-capacity-info"),
  waitingReadyStatus: document.getElementById("waiting-ready-status"),
  waitingPlayerList: document.getElementById("waiting-player-list"),
  toggleReadyBtn: document.getElementById("toggle-ready-btn"),
  exitWaitingBtn: document.getElementById("exit-waiting-btn")
};

let currentUser = null, savedAccountName = "", currentRoomCode = null, activePlayerName = null;
let isInGame = false, startingRoomCode = null, gameStartTimerId = null, unsubscribeRoom = null, authInitialized = false;

const roomRef = (code) => ref(db, `rooms/${code}`);
const detachRoomListener = () => { if (unsubscribeRoom) { unsubscribeRoom(); unsubscribeRoom = null; } };
const hasRequiredPlayerCount = (room) => Boolean(room && Array.isArray(room.players) && room.maxPlayers > 0 && room.players.length === room.maxPlayers);
const areAllPlayersReady = (room) => hasRequiredPlayerCount(room) && room.players.every((p) => Boolean(p.ready));

function shuffleNames(names) {
  const copy = [...names];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function isSameNameSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return false;
  const setA = new Set(a);
  if (setA.size !== a.length) return false;
  return b.every((n) => setA.has(n));
}

function toStringArray(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : Object.values(raw);
  return arr.filter((n) => typeof n === "string" && n.length > 0);
}

function setScreen(screenName) {
  els.authScreen?.classList.toggle("active", screenName === "auth");
  els.lobbyScreen?.classList.toggle("active", screenName === "lobby");
  els.gameScreen?.classList.toggle("active", screenName === "game");
  document.body.classList.toggle("in-game", screenName === "game");
}

function showLobbyStep(stepName) {
  isInGame = false;
  startingRoomCode = null;
  if (!currentUser) {
    setScreen("auth");
    return;
  }
  setScreen("lobby");
  if (els.stepLogin) els.stepLogin.style.display = stepName === "login" ? "block" : "none";
  if (els.stepJoin) els.stepJoin.style.display = stepName === "join" ? "block" : "none";
  if (els.stepSettings) els.stepSettings.style.display = stepName === "settings" ? "block" : "none";
  if (els.stepWaiting) els.stepWaiting.style.display = stepName === "waiting" ? "block" : "none";
}

function normalizePlayersList(rawPlayers) {
  if (!rawPlayers) return [];
  const arr = Array.isArray(rawPlayers) ? rawPlayers : Object.values(rawPlayers);
  return arr
    .filter((p) => p && typeof p.name === "string")
    .map((p) => ({ uid: typeof p.uid === "string" ? p.uid : "", name: p.name, ready: Boolean(p.ready) }));
}

function getDisconnectedNames(rawGameState) {
  const disc = rawGameState?.disconnectedPlayers;
  if (!disc || typeof disc !== "object") return new Set();
  return new Set(Object.entries(disc).filter(([, flag]) => Boolean(flag)).map(([name]) => name));
}

function normalizeRoom(rawRoom, fallbackCode = "") {
  if (!rawRoom || typeof rawRoom !== "object") return null;
  const disconnectedSet = getDisconnectedNames(rawRoom.gameState);
  const rawPlayers = normalizePlayersList(rawRoom.players);
  const players = rawPlayers.filter((p) => !disconnectedSet.has(p.name));
  const activeGamePlayers = toStringArray(rawRoom.activeGamePlayers).filter((n) => !disconnectedSet.has(n));
  const rawTurnOrder = rawRoom.gameState?.turnOrder ?? rawRoom.turnOrder;
  const turnOrder = toStringArray(rawTurnOrder).filter((n) => !disconnectedSet.has(n));
  return {
    code: rawRoom.code || fallbackCode,
    maxPlayers: Number(rawRoom.maxPlayers) || 0,
    started: Boolean(rawRoom.started),
    gameState: rawRoom.gameState || null,
    turnOrder,
    activeGamePlayers,
    players,
    rawPlayersCount: rawPlayers.length,
    disconnectedSet,
    createdAt: Number(rawRoom.createdAt) || Date.now()
  };
}

function generateFourDigitCode(existingRoomsObj = {}) {
  let code = "", guard = 0;
  do { code = String(Math.floor(Math.random() * 10000)).padStart(4, "0"); guard += 1; } while (existingRoomsObj?.[code] && guard < 100);
  return code;
}

function requireSignedInUser() {
  if (!currentUser) {
    setScreen("auth");
    if (els.authError) els.authError.textContent = "先にGoogleアカウントでログインしてください。";
    return null;
  }
  if (els.authError) els.authError.textContent = "";
  if (els.lobbyError) els.lobbyError.textContent = "";
  return currentUser;
}

function getAccountPlayerName() {
  const user = requireSignedInUser();
  if (!user) return "";
  return (els.accountDisplayNameInput?.value.trim() || "") || savedAccountName || getGoogleDefaultName(user);
}

function syncAccountUi(user, displayName = "") {
  if (!user) {
    savedAccountName = "";
    if (els.accountUidInfo) els.accountUidInfo.textContent = "未ログイン";
    if (els.accountDisplayNameInput) els.accountDisplayNameInput.value = "";
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "";
    if (els.authStatusText) els.authStatusText.textContent = authInitialized ? "未ログイン" : "認証状態を確認中...";
    return;
  }
  const googleName = getGoogleDefaultName(user);
  const activeName = (displayName || savedAccountName || googleName).trim();
  savedAccountName = activeName;
  if (els.accountUidInfo) els.accountUidInfo.textContent = `Google名: ${googleName} / UID: ${user.uid.slice(0, 8)}...`;
  if (els.accountDisplayNameInput) els.accountDisplayNameInput.value = activeName;
  if (els.authStatusText) els.authStatusText.textContent = `ログイン中: ${activeName}`;
  if (els.authError) els.authError.textContent = "";
  if (els.lobbyError) els.lobbyError.textContent = "";
}

async function pruneDisconnectedPlayersFromRoom(roomCode, room) {
  if (!roomCode || !room || room.disconnectedSet.size === 0 || room.players.length === room.rawPlayersCount) return;
  try {
    if (room.players.length === 0) { await remove(roomRef(roomCode)); return; }
    const nextActive = room.activeGamePlayers.filter((n) => !room.disconnectedSet.has(n));
    const nextTurnOrder = room.turnOrder.filter((n) => !room.disconnectedSet.has(n));
    const updates = { players: room.players.map((p) => ({ ...p, ready: false })), activeGamePlayers: nextActive, turnOrder: nextTurnOrder };
    if (nextActive.length === 0) { updates.started = false; updates.gameState = null; updates.turnOrder = []; }
    await update(roomRef(roomCode), updates);
  } catch (err) { console.error("Failed to prune disconnected players:", err); }
}

function attachRoomListener(roomCode) {
  detachRoomListener();
  unsubscribeRoom = onValue(
    roomRef(roomCode),
    async (snapshot) => {
      if (!currentRoomCode || currentRoomCode !== roomCode) return;
      if (!snapshot.exists()) {
        clearTimeout(gameStartTimerId);
        gameStartTimerId = null;
        currentRoomCode = null;
        isInGame = false;
        startingRoomCode = null;
        showLobbyStep("login");
        return;
      }
      const room = normalizeRoom(snapshot.val(), roomCode);
      if (!room) return;
      if (room.disconnectedSet.size > 0 && room.players.length !== room.rawPlayersCount) {
        await pruneDisconnectedPlayersFromRoom(roomCode, room);
        return;
      }
      if (!isInGame) renderWaitingRoom(room);
    },
    (err) => console.error("Room listener error:", err)
  );
}

async function enterGameForEveryone(roomCode, room, playerName, turnOrder) {
  if (isInGame || !currentUser) return;
  isInGame = true;
  startingRoomCode = roomCode;
  setScreen("game");
  const lobbyNames = room.players.map((p) => p.name);
  const resolvedOrder = isSameNameSet(turnOrder, lobbyNames) ? turnOrder : lobbyNames;

  mountGameScreen({
    db,
    roomCode,
    playerUid: currentUser.uid,
    playerName,
    maxPlayers: room.maxPlayers,
    players: resolvedOrder,
    turnOrder: resolvedOrder,
    onExitToLobby: async () => {
      if (!currentUser) { setScreen("auth"); return; }
      let shouldShowWaiting = false;
      try {
        const snap = await get(roomRef(roomCode));
        if (snap.exists()) {
          const latest = normalizeRoom(snap.val(), roomCode);
          const remainingGame = (latest ? latest.activeGamePlayers : lobbyNames).filter((n) => n !== playerName && !latest?.disconnectedSet?.has(n));
          const remainingLobby = (latest ? latest.players : room.players).map((p) => ({ ...p, ready: false }));
          const remainingTurnOrder = (latest?.turnOrder || resolvedOrder).filter((n) => remainingLobby.some((p) => p.name === n));
          if (remainingLobby.length === 0) await remove(roomRef(roomCode));
          else if (remainingGame.length === 0) {
            await update(roomRef(roomCode), { started: false, gameState: null, turnOrder: [], activeGamePlayers: [], players: remainingLobby });
            shouldShowWaiting = true;
          } else {
            await update(roomRef(roomCode), { started: true, turnOrder: remainingTurnOrder, activeGamePlayers: remainingGame, players: remainingLobby });
            shouldShowWaiting = true;
          }
        }
      } catch (err) { console.error(err); }
      isInGame = false;
      startingRoomCode = null;
      if (!shouldShowWaiting) { currentRoomCode = null; showLobbyStep("login"); return; }
      const snapAfter = await get(roomRef(roomCode));
      if (snapAfter.exists()) { renderWaitingRoom(normalizeRoom(snapAfter.val(), roomCode)); showLobbyStep("waiting"); }
      else { currentRoomCode = null; showLobbyStep("login"); }
    }
  });
}

function isRoomHost(room) {
  if (!room || !Array.isArray(room.players) || room.players.length === 0) return false;
  const host = room.players[0];
  return Boolean((currentUser && host.uid && host.uid === currentUser.uid) || host.name === activePlayerName);
}

async function tryStartRoomGame(roomCode, room) {
  if (!room || isInGame || startingRoomCode === roomCode || !currentUser) return;
  if (!areAllPlayersReady(room) && !room.started) return;

  startingRoomCode = roomCode;
  try {
    let finalizedRoom = room;
    const host = isRoomHost(room);

    if (host) {
      const txResult = await runTransaction(roomRef(roomCode), (raw) => {
        if (!raw || typeof raw !== "object") return raw;
        const players = normalizePlayersList(raw.players);
        const maxPlayers = Number(raw.maxPlayers) || 0;
        const allReady = maxPlayers > 0 && players.length === maxPlayers && players.every((p) => Boolean(p.ready));
        if (!allReady && !raw.started) return raw;

        const names = players.map((p) => p.name);
        const existingOrder = toStringArray(raw.gameState?.turnOrder ?? raw.turnOrder);
        let nextOrder = isSameNameSet(existingOrder, names) ? existingOrder : shuffleNames(names);

        // 2人以上なら偶然の完全一致を避けるため1回再シャッフルを試みる
        if (!isSameNameSet(existingOrder, names) && names.length >= 2 && nextOrder.every((n, i) => n === names[i])) {
          nextOrder = shuffleNames(names);
        }

        const nextActive = toStringArray(raw.activeGamePlayers);
        raw.started = true;
        raw.turnOrder = nextOrder;
        raw.activeGamePlayers = nextActive.length > 0 ? nextActive : names;
        if (raw.gameState && typeof raw.gameState === "object") {
          raw.gameState.turnOrder = nextOrder;
        }
        return raw;
      });

      if (!txResult.committed) {
        const snap = await get(roomRef(roomCode));
        if (snap.exists()) {
          const latest = normalizeRoom(snap.val(), roomCode);
          if (latest && !isSameNameSet(latest.turnOrder, latest.players.map((p) => p.name))) {
            const shuffled = shuffleNames(latest.players.map((p) => p.name));
            await update(roomRef(roomCode), {
              started: true,
              turnOrder: shuffled,
              activeGamePlayers: latest.activeGamePlayers.length > 0 ? latest.activeGamePlayers : latest.players.map((p) => p.name)
            });
          }
        }
      }
    }

    const snap = await get(roomRef(roomCode));
    if (!snap.exists()) return;
    finalizedRoom = normalizeRoom(snap.val(), roomCode);
    if (!finalizedRoom) return;

    const lobbyNames = finalizedRoom.players.map((p) => p.name);
    const finalizedOrder = isSameNameSet(finalizedRoom.turnOrder, lobbyNames)
      ? finalizedRoom.turnOrder
      : lobbyNames;

    const currentName = activePlayerName || savedAccountName || getGoogleDefaultName(currentUser) || "Player";
    await enterGameForEveryone(roomCode, finalizedRoom, currentName, finalizedOrder);
  } catch (err) {
    console.error("Failed to start game:", err);
  } finally {
    if (!isInGame) startingRoomCode = null;
  }
}

function renderWaitingRoom(room) {
  if (!room) { showLobbyStep("login"); return; }
  const roomCode = room.code, maxPlayers = Number(room.maxPlayers) || 0, isFull = hasRequiredPlayerCount(room);
  if (els.waitingCode) els.waitingCode.textContent = roomCode;
  if (els.waitingCapacity) els.waitingCapacity.textContent = `定員: ${maxPlayers}人（現在 ${room.players.length} / ${maxPlayers} 人）`;
  if (els.waitingPlayerList) els.waitingPlayerList.innerHTML = "";

  const me = room.players.find((p) => (currentUser && p.uid === currentUser.uid) || p.name === activePlayerName);
  const myReady = Boolean(me && me.ready);
  if (els.toggleReadyBtn) {
    els.toggleReadyBtn.disabled = false;
    els.toggleReadyBtn.textContent = myReady ? "準備完了（解除する）" : "準備完了";
    els.toggleReadyBtn.classList.toggle("ready-active", myReady);
  }

  let readyCount = 0;
  room.players.forEach((player, idx) => {
    if (player.ready) readyCount += 1;
    const li = document.createElement("li");
    const nameSpan = document.createElement("span");
    nameSpan.textContent = `${idx + 1}. ${player.name}${idx === 0 ? "（ホスト）" : ""}`;
    const badge = document.createElement("span");
    badge.className = `ready-badge ${player.ready ? "ok" : "waiting"}`;
    badge.textContent = player.ready ? "準備OK" : "準備中";
    li.append(nameSpan, badge);
    els.waitingPlayerList?.appendChild(li);
  });

  const allReady = areAllPlayersReady(room);
  if (els.waitingReadyStatus) {
    if (room.started || room.activeGamePlayers.length > 0) els.waitingReadyStatus.textContent = `ゲーム進行中（他プレイヤーの帰還待ち: ${room.activeGamePlayers.length}人）`;
    else if (!isFull) els.waitingReadyStatus.textContent = `現在 ${room.players.length}/${maxPlayers}人（準備完了: ${readyCount}人 / 定員が集まり全員準備完了で自動開始）`;
    else if (allReady) els.waitingReadyStatus.textContent = `全員の準備が完了しました（${readyCount}/${maxPlayers}人）。ゲームを開始します...`;
    else els.waitingReadyStatus.textContent = `定員達成（${room.players.length}/${maxPlayers}人）/ 準備完了: ${readyCount}/${maxPlayers}人（全員が押すと自動開始）`;
  }

  if ((allReady || room.started) && !isInGame && startingRoomCode !== roomCode) {
    clearTimeout(gameStartTimerId);
    const delayMs = isRoomHost(room) ? 150 : 600;
    gameStartTimerId = setTimeout(() => {
      tryStartRoomGame(roomCode, room);
    }, delayMs);
  }
}

async function leaveCurrentRoom() {
  clearTimeout(gameStartTimerId);
  gameStartTimerId = null;
  const targetCode = currentRoomCode, targetName = activePlayerName, targetUid = currentUser?.uid || "";
  currentRoomCode = null;
  activePlayerName = null;
  isInGame = false;
  startingRoomCode = null;
  detachRoomListener();
  if (targetCode && (targetUid || targetName)) {
    try {
      const snap = await get(roomRef(targetCode));
      if (snap.exists()) {
        const room = normalizeRoom(snap.val(), targetCode);
        if (room) {
          const nextPlayers = room.players.filter((p) => (targetUid ? p.uid !== targetUid : true) && p.name !== targetName).map((p) => ({ ...p, ready: false }));
          const nextActive = room.activeGamePlayers.filter((n) => n !== targetName);
          const nextTurnOrder = room.turnOrder.filter((n) => n !== targetName);
          if (nextPlayers.length === 0) await remove(roomRef(targetCode));
          else {
            const updates = { players: nextPlayers, activeGamePlayers: nextActive, turnOrder: nextTurnOrder };
            if (nextActive.length === 0) { updates.started = false; updates.gameState = null; updates.turnOrder = []; }
            await update(roomRef(targetCode), updates);
          }
        }
      }
    } catch (err) { console.error(err); }
  }
}

els.saveAccountNameBtn?.addEventListener("click", async () => {
  const user = requireSignedInUser();
  const nextName = els.accountDisplayNameInput?.value.trim() || "";
  if (!user || !nextName) { if (els.accountSaveStatus) els.accountSaveStatus.textContent = "表示名を入力してください。"; return; }
  try {
    els.saveAccountNameBtn.disabled = true;
    const saved = await loadOrSyncUserProfile(user, nextName);
    activePlayerName = saved;
    syncAccountUi(user, saved);
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = `保存しました: ${saved}`;
  } catch (err) { console.error(err); if (els.accountSaveStatus) els.accountSaveStatus.textContent = "名前の保存に失敗しました。"; }
  finally { els.saveAccountNameBtn.disabled = false; }
});

els.googleLoginBtn?.addEventListener("click", async () => {
  try {
    if (els.authError) els.authError.textContent = "";
    els.googleLoginBtn.disabled = true;
    const { user, displayName } = await signInWithGoogle();
    currentUser = user;
    syncAccountUi(user, displayName);
    showLobbyStep("login");
  } catch (err) {
    console.error(err);
    if (els.authError) els.authError.textContent = `Googleログインに失敗しました（${err?.code || "unknown"}）。`;
  } finally {
    els.googleLoginBtn.disabled = false;
  }
});

els.googleLogoutBtn?.addEventListener("click", async () => {
  try {
    els.googleLogoutBtn.disabled = true;
    await leaveCurrentRoom();
    await signOutGoogle();
    currentUser = null;
    syncAccountUi(null);
    setScreen("auth");
  } catch (err) {
    console.error(err);
    if (els.lobbyError) els.lobbyError.textContent = "ログアウトに失敗しました。";
  } finally {
    els.googleLogoutBtn.disabled = false;
  }
});

els.createRoomBtn?.addEventListener("click", async () => {
  const name = getAccountPlayerName();
  if (!name || !currentUser) return;
  activePlayerName = name;
  await loadOrSyncUserProfile(currentUser, name);
  showLobbyStep("settings");
});

els.joinRoomBtn?.addEventListener("click", async () => {
  const name = getAccountPlayerName();
  if (!name || !currentUser) return;
  activePlayerName = name;
  await loadOrSyncUserProfile(currentUser, name);
  if (els.joinError) els.joinError.textContent = "";
  if (els.joinCodeInput) els.joinCodeInput.value = "";
  showLobbyStep("join");
  els.joinCodeInput?.focus();
});

els.backFromJoinBtn?.addEventListener("click", () => {
  if (els.joinError) els.joinError.textContent = "";
  showLobbyStep("login");
});

els.backFromSettingsBtn?.addEventListener("click", () => showLobbyStep("login"));
els.exitWaitingBtn?.addEventListener("click", async () => { await leaveCurrentRoom(); showLobbyStep("login"); });

els.confirmJoinBtn?.addEventListener("click", async () => {
  const playerName = activePlayerName || getAccountPlayerName();
  const code = els.joinCodeInput?.value.trim() || "";
  if (!playerName || !currentUser) return;
  if (!/^\d{4}$/.test(code)) {
    if (els.joinError) els.joinError.textContent = "4桁の数字を入力してください。";
    els.joinCodeInput?.focus();
    return;
  }
  try {
    const snap = await get(roomRef(code));
    const targetRoom = snap.exists() ? normalizeRoom(snap.val(), code) : null;
    if (!targetRoom) { if (els.joinError) els.joinError.textContent = `ルーム番号「${code}」が見つかりません。`; return; }
    if (targetRoom.started || targetRoom.gameState || targetRoom.activeGamePlayers.length > 0) {
      if (els.joinError) els.joinError.textContent = "このルームはゲーム中のため参加できません。";
      return;
    }
    let nextPlayers = targetRoom.players;
    if (!targetRoom.players.some((p) => (p.uid && p.uid === currentUser.uid) || p.name === playerName)) {
      if (targetRoom.players.length >= targetRoom.maxPlayers) {
        if (els.joinError) els.joinError.textContent = `このルームは満員（${targetRoom.maxPlayers}人）です。`;
        return;
      }
      nextPlayers = [...targetRoom.players, { uid: currentUser.uid, name: playerName, ready: false }];
      await update(roomRef(code), { players: nextPlayers, started: false });
    }
    activePlayerName = playerName;
    currentRoomCode = code;
    if (els.joinError) els.joinError.textContent = "";
    attachRoomListener(code);
    renderWaitingRoom({ ...targetRoom, players: nextPlayers, started: false });
    showLobbyStep("waiting");
  } catch (err) {
    console.error(err);
    if (els.joinError) els.joinError.textContent = "通信エラーが発生しました。時間をおいて再度お試しください。";
  }
});

els.nextToWaitingBtn?.addEventListener("click", async () => {
  const playerName = getAccountPlayerName() || activePlayerName;
  if (!playerName || !currentUser) return;
  const maxPlayers = Number(document.querySelector('input[name="player-count"]:checked')?.value) || 3;
  try {
    const syncedName = await loadOrSyncUserProfile(currentUser, playerName);
    const allRoomsSnap = await get(ref(db, "rooms"));
    const code = generateFourDigitCode(allRoomsSnap.exists() ? allRoomsSnap.val() : {});
    const newRoom = {
      code,
      maxPlayers,
      started: false,
      gameState: null,
      turnOrder: [],
      activeGamePlayers: [],
      players: [{ uid: currentUser.uid, name: syncedName, ready: false }],
      createdAt: Date.now()
    };
    await set(roomRef(code), newRoom);
    activePlayerName = syncedName;
    currentRoomCode = code;
    attachRoomListener(code);
    renderWaitingRoom(newRoom);
    showLobbyStep("waiting");
  } catch (err) {
    console.error(err);
    if (els.lobbyError) els.lobbyError.textContent = "ルーム作成に失敗しました。通信環境を確認してください。";
  }
});

els.toggleReadyBtn?.addEventListener("click", async () => {
  if (!currentRoomCode || !activePlayerName || !currentUser) return;
  try {
    const snap = await get(roomRef(currentRoomCode));
    const room = snap.exists() ? normalizeRoom(snap.val(), currentRoomCode) : null;
    if (!room || room.started || room.gameState || room.activeGamePlayers.length > 0) return;

    const nextPlayers = room.players.map((p) =>
      (p.uid && p.uid === currentUser.uid) || p.name === activePlayerName
        ? { ...p, uid: currentUser.uid, ready: !p.ready }
        : p
    );
    const nextRoom = { ...room, players: nextPlayers };
    const allReady = areAllPlayersReady(nextRoom);

    await update(roomRef(currentRoomCode), {
      players: nextPlayers,
      started: allReady
    });

    const updatedRoom = { ...nextRoom, started: allReady };
    renderWaitingRoom(updatedRoom);
    if (allReady) {
      await tryStartRoomGame(currentRoomCode, updatedRoom);
    }
  } catch (err) { console.error(err); }
});

subscribeAuthState(async (user) => {
  authInitialized = true;
  currentUser = user || null;
  if (!currentUser) {
    if (currentRoomCode) await leaveCurrentRoom();
    syncAccountUi(null);
    setScreen("auth");
    return;
  }
  try {
    const syncedName = await loadOrSyncUserProfile(currentUser);
    syncAccountUi(currentUser, syncedName);
  } catch (err) {
    console.error(err);
    syncAccountUi(currentUser);
  }
  if (!isInGame) showLobbyStep("login");
});

setScreen("auth");

