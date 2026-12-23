import { ref, set, get, update, remove, onValue } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import {
  db,
  getGoogleDefaultName,
  loadOrSyncUserProfile,
  signInWithGoogle,
  signOutGoogle,
  subscribeAuthState
} from "./auth.js";
import {
  areAllPlayersReady,
  generateFourDigitCode,
  hasRequiredPlayerCount,
  isRoomHost,
  normalizeRoom,
  pruneDisconnectedPlayersFromRoom,
  releaseRoomControllerIfOwner,
  roomRef,
  tryStartRoomGame
} from "./lobby-room.js";
import {
  claimRoomController,
  createSessionId,
  createSessionManager
} from "./session-lock.js";

const currentSessionId = createSessionId();

const els = {
  authScreen: document.getElementById("auth-screen"),
  lobbyScreen: document.getElementById("lobby-screen"),
  gameScreen: document.getElementById("game-screen"),
  authStatusText: document.getElementById("auth-status-text"),
  authError: document.getElementById("auth-error"),
  authTabLockMsg: document.getElementById("auth-tab-lock-msg"),
  stepLogin: document.getElementById("step-login"),
  stepAccountRecord: document.getElementById("step-account-record"),
  stepJoin: document.getElementById("step-join-room"),
  stepSettings: document.getElementById("step-room-settings"),
  stepWaiting: document.getElementById("step-waiting-room"),
  googleLoginBtn: document.getElementById("google-login-btn"),
  googleLogoutBtn: document.getElementById("google-logout-btn"),
  accountUidInfo: document.getElementById("account-uid-info"),
  openAccountRecordBtn: document.getElementById("open-account-record-btn"),
  backFromAccountBtn: document.getElementById("back-to-login-from-account-btn"),
  accountDisplayNameInput: document.getElementById("account-display-name-input"),
  saveAccountNameBtn: document.getElementById("save-account-name-btn"),
  accountSaveStatus: document.getElementById("account-save-status"),
  recordCompletedMatches: document.getElementById("record-completed-matches"),
  recordWins: document.getElementById("record-wins"),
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

let currentUser = null;
let savedAccountName = "";
let currentRoomCode = null;
let activePlayerName = null;
let isInGame = false;
let startingRoomCode = null;
let gameStartTimerId = null;
let unsubscribeRoom = null;
let authInitialized = false;
let loginInProgress = false;
let sessionLocked = false;
let sessionLockReason = "";

const sessionManager = createSessionManager({
  db,
  sessionId: currentSessionId,
  onLock: (reason) => {
    sessionLocked = true;
    sessionLockReason =
      reason === "locked_in_match"
        ? "別タブで対局中/待機中のためログインできません（45秒タイムアウト後に復帰可能）。"
        : reason === "heartbeat_timeout"
          ? "ハートビートが45秒途絶えたため操作をロックしました。"
          : "別タブに操作権が移行したため、このタブはロックされました。";
    applySessionLockUi();
  },
  onUnlock: () => {
    sessionLocked = false;
    sessionLockReason = "";
    applySessionLockUi();
  },
  onStateChange: () => {
    applySessionLockUi();
  }
});

function applySessionLockUi() {
  const roots = [els.lobbyScreen, els.gameScreen];
  roots.forEach((root) => {
    if (!root) return;
    root.querySelectorAll("button, input").forEach((el) => {
      if (el === els.googleLogoutBtn) return;
      el.disabled = sessionLocked;
      el.style.pointerEvents = sessionLocked ? "none" : "";
      el.style.opacity = sessionLocked ? "0.5" : "";
    });
  });
  if (els.authTabLockMsg) {
    els.authTabLockMsg.textContent = sessionLocked ? sessionLockReason : "";
  }
  if (els.lobbyError && sessionLocked) {
    els.lobbyError.textContent = sessionLockReason;
  }
}

const detachRoomListener = () => {
  if (unsubscribeRoom) {
    unsubscribeRoom();
    unsubscribeRoom = null;
  }
};

function clearGameStartTimer() {
  if (gameStartTimerId) {
    clearTimeout(gameStartTimerId);
    gameStartTimerId = null;
  }
}

function setScreen(screenName) {
  els.authScreen?.classList.toggle("active", screenName === "auth");
  els.lobbyScreen?.classList.toggle("active", screenName === "lobby");
  els.gameScreen?.classList.toggle("active", screenName === "game");
  document.body.classList.toggle("in-game", screenName === "game");
  applySessionLockUi();
}

function showLobbyStep(stepName) {
  clearGameStartTimer();
  isInGame = false;
  startingRoomCode = null;
  if (!currentUser) {
    setScreen("auth");
    return;
  }
  if (els.stepLogin) els.stepLogin.style.display = stepName === "login" ? "block" : "none";
  if (els.stepAccountRecord) els.stepAccountRecord.style.display = stepName === "account" ? "block" : "none";
  if (els.stepJoin) els.stepJoin.style.display = stepName === "join" ? "block" : "none";
  if (els.stepSettings) els.stepSettings.style.display = stepName === "settings" ? "block" : "none";
  if (els.stepWaiting) els.stepWaiting.style.display = stepName === "waiting" ? "block" : "none";
  setScreen("lobby");
}

function requireSignedInUser() {
  if (!currentUser) {
    setScreen("auth");
    if (els.authError) els.authError.textContent = "先にGoogleアカウントでログインしてください。";
    return null;
  }
  return currentUser;
}

function getAccountPlayerName() {
  const user = requireSignedInUser();
  if (!user) return "";
  return (els.accountDisplayNameInput?.value.trim() || "") || savedAccountName || getGoogleDefaultName(user);
}

async function reconcilePreviousRoomOnTakeover(prevRoomId, prevState) {
  if (!prevRoomId || !currentUser) return null;
  const snap = await get(roomRef(prevRoomId));
  if (!snap.exists()) {
    await sessionManager.setState("lobby", null);
    return null;
  }
  const room = normalizeRoom(snap.val(), prevRoomId);
  if (!room || prevState === "result") {
    // 結果画面や無効な部屋は離脱処理してロビーへ戻す
    if (room) {
      const nextPlayers = room.players.filter((p) => p.uid !== currentUser.uid);
      if (nextPlayers.length === 0) await remove(roomRef(prevRoomId));
      else await update(roomRef(prevRoomId), { players: nextPlayers });
    }
    await sessionManager.setState("lobby", null);
    return null;
  }
  // 待機中・対局中は元部屋への復帰を優先し、controller を新タブへ付け替え
  await claimRoomController(db, prevRoomId, currentUser.uid, currentSessionId, { forceTakeover: true });
  return { roomCode: prevRoomId, room };
}

async function joinGameRoomFromSession(roomCode, roomData = null) {
  if (!currentUser) return;
  const snap = roomData ? null : await get(roomRef(roomCode));
  const room = roomData || (snap?.exists() ? normalizeRoom(snap.val(), roomCode) : null);
  if (!room) {
    await sessionManager.setState("lobby", null);
    showLobbyStep("login");
    return;
  }
  currentRoomCode = roomCode;
  activePlayerName = activePlayerName || savedAccountName || getGoogleDefaultName(currentUser);
  isInGame = true;
  startingRoomCode = null;
  attachRoomListener(roomCode);
  setScreen("game");
  const { mountGameScreen } = await import("./game.js");
  await mountGameScreen({
    roomCode,
    playerName: activePlayerName,
    playerUid: currentUser.uid,
    sessionId: currentSessionId,
    sessionManager,
    maxPlayers: room.maxPlayers,
    ffsEnabled: room.ffsEnabled,
    players: room.players.map((p) => p.name),
    turnOrder: room.turnOrder,
    onExitToLobby: () => {
      void leaveCurrentRoom().then(() => showLobbyStep("login"));
    }
  });
  await sessionManager.setState("playing", roomCode);
}

function attachRoomListener(roomCode) {
  detachRoomListener();
  unsubscribeRoom = onValue(roomRef(roomCode), async (snapshot) => {
    if (!currentRoomCode || currentRoomCode !== roomCode) return;
    if (!snapshot.exists()) {
      clearGameStartTimer();
      currentRoomCode = null;
      isInGame = false;
      startingRoomCode = null;
      if (sessionManager.canWrite()) await sessionManager.setState("lobby", null);
      showLobbyStep("login");
      return;
    }
    const room = normalizeRoom(snapshot.val(), roomCode);
    if (!room) return;
    if (sessionManager.canWrite() && room.disconnectedSet.size > 0 && room.players.length !== room.rawPlayersCount) {
      await pruneDisconnectedPlayersFromRoom(roomCode, room);
      return;
    }
    if (!isInGame) renderWaitingRoom(room);
  });
}

function renderWaitingRoom(room) {
  if (!room) {
    showLobbyStep("login");
    return;
  }
  const roomCode = room.code;
  const maxPlayers = Number(room.maxPlayers) || 0;
  const isFull = hasRequiredPlayerCount(room);
  if (els.waitingCode) els.waitingCode.textContent = roomCode;
  if (els.waitingCapacity) {
    els.waitingCapacity.textContent = `定員: ${maxPlayers}人（現在 ${room.players.length} / ${maxPlayers} 人）`;
  }
  if (els.waitingPlayerList) els.waitingPlayerList.innerHTML = "";
  const me = room.players.find((p) => (currentUser && p.uid === currentUser.uid) || p.name === activePlayerName);
  const myReady = Boolean(me && me.ready);
  if (els.toggleReadyBtn) {
    els.toggleReadyBtn.disabled = room.started || sessionLocked;
    els.toggleReadyBtn.textContent = myReady ? "準備完了（解除する）" : "準備完了";
  }
  room.players.forEach((player, idx) => {
    const li = document.createElement("li");
    li.textContent = `${idx + 1}. ${player.name}${idx === 0 ? "（ホスト）" : ""} - ${player.ready ? "準備OK" : "準備中"}`;
    els.waitingPlayerList?.appendChild(li);
  });
  const allReady = areAllPlayersReady(room);
  if ((allReady || room.started) && !isInGame && startingRoomCode !== roomCode && !gameStartTimerId && !sessionLocked) {
    const delayMs = isRoomHost(room, currentUser, activePlayerName) ? 100 : 350;
    gameStartTimerId = setTimeout(async () => {
      gameStartTimerId = null;
      if (!sessionManager.canWrite()) return;
      await tryStartRoomGame(
        {
          getTabId: () => currentSessionId,
          getCurrentUser: () => currentUser,
          getSavedAccountName: () => savedAccountName,
          getActivePlayerName: () => activePlayerName,
          isInGame: () => isInGame,
          getStartingRoomCode: () => startingRoomCode,
          clearGameStartTimer,
          setGameSessionState: (patch) => {
            if ("isInGame" in patch) isInGame = Boolean(patch.isInGame);
            if ("startingRoomCode" in patch) startingRoomCode = patch.startingRoomCode;
          },
          clearCurrentRoom: () => {
            currentRoomCode = null;
          },
          setScreen,
          showLobbyStep,
          renderWaitingRoom
        },
        roomCode,
        room
      );
      await sessionManager.setState("playing", roomCode);
    }, delayMs);
  }
}

async function leaveCurrentRoom() {
  clearGameStartTimer();
  const targetCode = currentRoomCode;
  const targetName = activePlayerName;
  const targetUid = currentUser?.uid || "";
  currentRoomCode = null;
  activePlayerName = null;
  isInGame = false;
  startingRoomCode = null;
  detachRoomListener();

  if (sessionManager.canWrite()) {
    if (targetCode) await releaseRoomControllerIfOwner(targetCode, currentSessionId);
    if (targetCode && (targetUid || targetName)) {
      const snap = await get(roomRef(targetCode));
      if (snap.exists()) {
        const room = normalizeRoom(snap.val(), targetCode);
        if (room) {
          const nextPlayers = room.players.filter(
            (p) => (targetUid ? p.uid !== targetUid : true) && p.name !== targetName
          );
          if (nextPlayers.length === 0) await remove(roomRef(targetCode));
          else await update(roomRef(targetCode), { players: nextPlayers });
        }
      }
    }
    // 退室・解散時は明示的に lobby へ戻し roomId をクリア
    await sessionManager.setState("lobby", null);
  }
}

function syncAccountUi(user, displayName = "") {
  if (!user) {
    savedAccountName = "";
    if (els.authStatusText) els.authStatusText.textContent = authInitialized ? "未ログイン" : "認証状態を確認中...";
    return;
  }
  const activeName = (displayName || savedAccountName || getGoogleDefaultName(user)).trim();
  savedAccountName = activeName;
  if (els.accountDisplayNameInput) els.accountDisplayNameInput.value = activeName;
  if (els.authStatusText) els.authStatusText.textContent = `ログイン中: ${activeName}`;
}

els.googleLoginBtn?.addEventListener("click", async () => {
  loginInProgress = true;
  try {
    els.googleLoginBtn.disabled = true;
    const { user, displayName } = await signInWithGoogle();
    currentUser = user;
    sessionManager.bindUser(user.uid);
    const claimed = await sessionManager.claimSession({
      uid: user.uid,
      requestedState: "lobby",
      requestedRoomId: null
    });
    syncAccountUi(user, displayName);
    if (!claimed.ok) {
      showLobbyStep("login");
      return;
    }
    if (claimed.reason === "TAKEOVER_EXPIRED" && claimed.previousRoomId) {
      const restored = await reconcilePreviousRoomOnTakeover(claimed.previousRoomId, claimed.previousState);
      if (restored) {
        if (restored.room.started) await joinGameRoomFromSession(restored.roomCode, restored.room);
        else {
          currentRoomCode = restored.roomCode;
          activePlayerName = displayName;
          attachRoomListener(restored.roomCode);
          renderWaitingRoom(restored.room);
          showLobbyStep("waiting");
        }
        return;
      }
    }
    showLobbyStep("login");
  } finally {
    loginInProgress = false;
    els.googleLoginBtn.disabled = false;
  }
});

// 明示的ログアウトボタンでのみ Firebase Auth の signOut を実行
els.googleLogoutBtn?.addEventListener("click", async () => {
  await leaveCurrentRoom();
  sessionManager.bindUser("");
  await signOutGoogle();
  currentUser = null;
  syncAccountUi(null);
  setScreen("auth");
});

els.createRoomBtn?.addEventListener("click", () => {
  if (sessionLocked || !sessionManager.canWrite()) return;
  showLobbyStep("settings");
});

els.joinRoomBtn?.addEventListener("click", () => {
  if (sessionLocked || !sessionManager.canWrite()) return;
  showLobbyStep("join");
});

els.backFromJoinBtn?.addEventListener("click", () => showLobbyStep("login"));
els.backFromSettingsBtn?.addEventListener("click", () => showLobbyStep("login"));
els.exitWaitingBtn?.addEventListener("click", async () => {
  await leaveCurrentRoom();
  showLobbyStep("login");
});

els.confirmJoinBtn?.addEventListener("click", async () => {
  if (sessionLocked || !sessionManager.canWrite() || !currentUser) return;
  const code = els.joinCodeInput?.value.trim() || "";
  if (!/^\d{4}$/.test(code)) return;
  const playerName = getAccountPlayerName();
  const snap = await get(roomRef(code));
  const targetRoom = snap.exists() ? normalizeRoom(snap.val(), code) : null;
  if (!targetRoom || targetRoom.started) return;

  let nextPlayers = targetRoom.players;
  if (!targetRoom.players.some((p) => p.uid === currentUser.uid)) {
    nextPlayers = [...targetRoom.players, { uid: currentUser.uid, name: playerName, ready: false }];
    await update(roomRef(code), { players: nextPlayers, started: false });
  }
  await sessionManager.setState("waiting", code);
  await claimRoomController(db, code, currentUser.uid, currentSessionId, { forceTakeover: true });
  activePlayerName = playerName;
  currentRoomCode = code;
  attachRoomListener(code);
  renderWaitingRoom({ ...targetRoom, players: nextPlayers });
  showLobbyStep("waiting");
});

els.nextToWaitingBtn?.addEventListener("click", async () => {
  if (sessionLocked || !sessionManager.canWrite() || !currentUser) return;
  const playerName = getAccountPlayerName();
  const maxPlayers = Number(document.querySelector('input[name="player-count"]:checked')?.value) || 3;
  const ffsEnabled = document.querySelector('input[name="ffs-mode"]:checked')?.value === "on";
  const allRoomsSnap = await get(ref(db, "rooms"));
  const code = generateFourDigitCode(allRoomsSnap.exists() ? allRoomsSnap.val() : {});
  const newRoom = {
    code,
    maxPlayers,
    ffsEnabled,
    started: false,
    gameState: null,
    controller: { uid: currentUser.uid, sessionId: currentSessionId, lastActionAt: Date.now() },
    turnOrder: [],
    activeGamePlayers: [],
    players: [{ uid: currentUser.uid, name: playerName, ready: false }],
    createdAt: Date.now()
  };
  await set(roomRef(code), newRoom);
  await sessionManager.setState("waiting", code);
  activePlayerName = playerName;
  currentRoomCode = code;
  attachRoomListener(code);
  renderWaitingRoom(newRoom);
  showLobbyStep("waiting");
});

els.toggleReadyBtn?.addEventListener("click", async () => {
  if (sessionLocked || !sessionManager.canWrite() || !currentRoomCode || !currentUser) return;
  const snap = await get(roomRef(currentRoomCode));
  const room = snap.exists() ? normalizeRoom(snap.val(), currentRoomCode) : null;
  if (!room || room.started) return;
  const nextPlayers = room.players.map((p) =>
    p.uid === currentUser.uid ? { ...p, ready: !p.ready } : p
  );
  const allReady = areAllPlayersReady({ ...room, players: nextPlayers });
  await update(roomRef(currentRoomCode), {
    players: nextPlayers,
    started: allReady,
    controller: { uid: currentUser.uid, sessionId: currentSessionId, lastActionAt: Date.now() }
  });
});

subscribeAuthState(async (user) => {
  authInitialized = true;
  if (loginInProgress) return;
  if (!user) {
    currentUser = null;
    sessionManager.bindUser("");
    syncAccountUi(null);
    setScreen("auth");
    return;
  }
  currentUser = user;
  sessionManager.bindUser(user.uid);
  const syncedName = await loadOrSyncUserProfile(user);
  syncAccountUi(user, syncedName);
  const claimed = await sessionManager.claimSession({
    uid: user.uid,
    requestedState: "lobby",
    requestedRoomId: null
  });
  if (claimed.ok && claimed.reason === "SAME_TAB_RESUME" && claimed.previousRoomId) {
    const restored = await reconcilePreviousRoomOnTakeover(claimed.previousRoomId, claimed.previousState);
    if (restored) {
      if (restored.room.started) await joinGameRoomFromSession(restored.roomCode, restored.room);
      else {
        currentRoomCode = restored.roomCode;
        activePlayerName = syncedName;
        attachRoomListener(restored.roomCode);
        renderWaitingRoom(restored.room);
        showLobbyStep("waiting");
      }
      return;
    }
  }
  showLobbyStep("login");
});

setScreen("auth");
