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
  createRemoteSessionCoordinator,
  createTabId
} from "./session-lock.js";

const RESULT_AUTO_RETURN_SEC = 20;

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
  exitWaitingBtn: document.getElementById("exit-waiting-btn"),
  rankingOverlay: document.getElementById("ranking-overlay"),
  resultAutoReturnNotice: document.getElementById("result-auto-return-notice"),
  returnLobbyBtn: document.getElementById("return-lobby-btn")
};

const currentTabId = createTabId();

let currentUser = null, savedAccountName = "", currentRoomCode = null, activePlayerName = null;
let isInGame = false, startingRoomCode = null, gameStartTimerId = null, unsubscribeRoom = null, authInitialized = false;
let loginInProgress = false;
let sessionLocked = false;
let sessionCanTakeover = false;
let sessionLockReason = "";
let sessionEpoch = 0;
let isApplyingRemoteRoute = false;
let takeoverLobbyBtnEl = null;
let resultCountdownTimerId = null;
let resultRemainingSec = RESULT_AUTO_RETURN_SEC;
let resultObserver = null;

const sessionCoordinator = createRemoteSessionCoordinator({
  db,
  tabId: currentTabId,
  confirmTakeover: async (existing) => {
    const label = existing?.deviceLabel || "別端末・別タブ";
    return window.confirm(`${label} で操作中です。この端末に操作権を引き継ぎますか？`);
  },
  onStateChange: (snap) => {
    sessionLocked = Boolean(snap.locked);
    sessionCanTakeover = Boolean(snap.canTakeover);
    sessionEpoch = Number(snap.epoch || 0);
    sessionLockReason = snap.locked
      ? `${snap.ownerDevice} で操作中のためロック中です。「操作権を引き継ぐ」で奪取できます。`
      : snap.isSyncing
        ? "通信同期中のため操作を一時停止しています。"
        : "";
    applySessionLockUi();
    if (!sessionLocked && currentRoomCode && !isInGame && currentUser?.uid) {
      void claimRoomController(db, currentRoomCode, currentUser.uid, currentTabId, {
        forceTakeover: false,
        epoch: sessionEpoch || 1
      });
    }
  },
  onAutoNavigate: async ({ uid, route, roomCode, epoch, isOwner }) => {
    if (!currentUser || uid !== currentUser.uid) return;
    await applyRemoteRoute({ route, roomCode, epoch, isOwner });
  },
  onIdleLogout: async () => {
    await performLogout(true);
  }
});

async function applyRemoteRoute({ route, roomCode, epoch, isOwner }) {
  if (!currentUser || isApplyingRemoteRoute) return;
  isApplyingRemoteRoute = true;
  try {
    if (route === "game" && roomCode) {
      if (isInGame && currentRoomCode === roomCode) return;
      await joinGameRoomFromSession(roomCode, epoch, isOwner);
      return;
    }

    if (route === "waiting" && roomCode) {
      const snap = await get(roomRef(roomCode));
      if (!snap.exists()) {
        currentRoomCode = null;
        showLobbyStep("login", { syncRemote: false });
        return;
      }
      const room = normalizeRoom(snap.val(), roomCode);
      if (!room) return;
      currentRoomCode = roomCode;
      activePlayerName = activePlayerName || savedAccountName || getGoogleDefaultName(currentUser);
      attachRoomListener(roomCode);
      renderWaitingRoom(room);
      showLobbyStep("waiting", { syncRemote: false });
      return;
    }

    if (currentRoomCode && !roomCode) {
      clearGameStartTimer();
      detachRoomListener();
      currentRoomCode = null;
      isInGame = false;
      startingRoomCode = null;
    }

    if (route === "account" || route === "join" || route === "settings" || route === "login") {
      showLobbyStep(route, { syncRemote: false });
      return;
    }

    showLobbyStep("login", { syncRemote: false });
  } finally {
    isApplyingRemoteRoute = false;
  }
}

function ensureLobbyTakeoverButton() {
  if (takeoverLobbyBtnEl || !els.lobbyError?.parentElement) return takeoverLobbyBtnEl;
  const btn = document.createElement("button");
  btn.id = "lobby-takeover-session-btn";
  btn.type = "button";
  btn.className = "secondary";
  btn.textContent = "操作権を引き継ぐ";
  btn.style.display = "none";
  btn.style.marginLeft = "8px";
  btn.addEventListener("click", async () => {
    if (!currentUser) return;
    btn.disabled = true;
    try {
      const res = await sessionCoordinator.claimOrTakeover({
        force: true,
        route: isInGame ? "game" : "lobby",
        roomCode: currentRoomCode
      });
      if (res.ok) {
        const nextRoute = res.lease?.route || (isInGame ? "game" : "lobby");
        const nextRoomCode = res.lease?.roomCode || currentRoomCode || null;
        await applyRemoteRoute({
          route: nextRoute,
          roomCode: nextRoomCode,
          epoch: res.epoch || 1,
          isOwner: true
        });
        if (nextRoomCode) {
          await claimRoomController(db, nextRoomCode, currentUser.uid, currentTabId, {
            forceTakeover: true,
            epoch: res.epoch || 1
          });
        }
      }
    } finally {
      btn.disabled = false;
    }
  });
  els.lobbyError.parentElement.appendChild(btn);
  takeoverLobbyBtnEl = btn;
  return takeoverLobbyBtnEl;
}

function isAllowedWhenLocked(el) {
  return el === els.googleLoginBtn || el === els.googleLogoutBtn || el === takeoverLobbyBtnEl;
}

function applySessionLockUi() {
  ensureLobbyTakeoverButton();
  const roots = [els.lobbyScreen, els.gameScreen];
  roots.forEach((root) => {
    if (!root) return;
    root.querySelectorAll("button").forEach((btn) => {
      if (isAllowedWhenLocked(btn)) {
        btn.disabled = false;
        btn.style.pointerEvents = "";
        btn.style.opacity = "";
        return;
      }
      btn.disabled = sessionLocked;
      btn.style.pointerEvents = sessionLocked ? "none" : "";
      btn.style.opacity = sessionLocked ? "0.5" : "";
    });
    root.querySelectorAll("input").forEach((input) => {
      input.disabled = sessionLocked;
    });
  });
  if (takeoverLobbyBtnEl) {
    takeoverLobbyBtnEl.style.display = currentUser && sessionCanTakeover ? "inline-block" : "none";
  }
  if (els.authTabLockMsg) {
    els.authTabLockMsg.textContent = sessionLocked ? "別端末・別タブで操作中のため、ログイン操作のみ許可されています。" : "";
  }
  if (els.lobbyError) {
    els.lobbyError.textContent = sessionLocked ? sessionLockReason : "";
  }
}

async function ensureWritableSession(route, roomCode = currentRoomCode) {
  if (!currentUser) return false;
  const check = await sessionCoordinator.assertCanWrite();
  if (check.ok) {
    sessionEpoch = Number(check.epoch || sessionEpoch || 1);
    await sessionCoordinator.syncRoute(route, roomCode);
    return true;
  }
  const claimed = await sessionCoordinator.claimOrTakeover({
    force: false,
    route,
    roomCode
  });
  if (!claimed.ok) return false;
  sessionEpoch = Number(claimed.epoch || 1);
  if (roomCode) {
    await claimRoomController(db, roomCode, currentUser.uid, currentTabId, {
      forceTakeover: true,
      epoch: sessionEpoch
    });
  }
  return true;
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

function clearResultAutoReturnTimer() {
  if (resultCountdownTimerId) {
    clearInterval(resultCountdownTimerId);
    resultCountdownTimerId = null;
  }
  resultRemainingSec = RESULT_AUTO_RETURN_SEC;
  if (els.resultAutoReturnNotice) els.resultAutoReturnNotice.textContent = "";
}

function setScreen(screenName, { syncRemote = true } = {}) {
  els.authScreen?.classList.toggle("active", screenName === "auth");
  els.lobbyScreen?.classList.toggle("active", screenName === "lobby");
  els.gameScreen?.classList.toggle("active", screenName === "game");
  document.body.classList.toggle("in-game", screenName === "game");
  if (screenName !== "game") clearResultAutoReturnTimer();
  const activeStep =
    els.stepAccountRecord?.style.display === "block" ? "account"
    : els.stepJoin?.style.display === "block" ? "join"
    : els.stepSettings?.style.display === "block" ? "settings"
    : els.stepWaiting?.style.display === "block" ? "waiting"
    : "login";
  const route = screenName === "game" ? "game" : activeStep;
  if (syncRemote && !sessionLocked && !isApplyingRemoteRoute) {
    void sessionCoordinator.syncRoute(route, currentRoomCode);
  }
  applySessionLockUi();
}

function showLobbyStep(stepName, { syncRemote = true } = {}) {
  clearGameStartTimer();
  isInGame = false;
  startingRoomCode = null;
  clearResultAutoReturnTimer();
  if (!currentUser) {
    setScreen("auth", { syncRemote: false });
    return;
  }
  if (els.stepLogin) els.stepLogin.style.display = stepName === "login" ? "block" : "none";
  if (els.stepAccountRecord) els.stepAccountRecord.style.display = stepName === "account" ? "block" : "none";
  if (els.stepJoin) els.stepJoin.style.display = stepName === "join" ? "block" : "none";
  if (els.stepSettings) els.stepSettings.style.display = stepName === "settings" ? "block" : "none";
  if (els.stepWaiting) els.stepWaiting.style.display = stepName === "waiting" ? "block" : "none";
  setScreen("lobby", { syncRemote });
}

function returnToLobbyFromResult() {
  clearResultAutoReturnTimer();
  if (els.returnLobbyBtn && els.returnLobbyBtn.style.display !== "none") {
    els.returnLobbyBtn.click();
    return;
  }
  leaveCurrentRoom().then(() => showLobbyStep("login"));
}

function startResultAutoReturnCountdown() {
  if (resultCountdownTimerId) return;
  resultRemainingSec = RESULT_AUTO_RETURN_SEC;
  if (els.resultAutoReturnNotice) {
    els.resultAutoReturnNotice.textContent = `${resultRemainingSec}秒後に自動でロビーへ戻ります。`;
  }
  resultCountdownTimerId = setInterval(() => {
    if (!isResultOverlayVisible()) {
      clearResultAutoReturnTimer();
      return;
    }
    resultRemainingSec -= 1;
    if (resultRemainingSec <= 0) {
      returnToLobbyFromResult();
      return;
    }
    if (els.resultAutoReturnNotice) {
      els.resultAutoReturnNotice.textContent = `${resultRemainingSec}秒後に自動でロビーへ戻ります。`;
    }
  }, 1000);
}

function isResultOverlayVisible() {
  const overlay = els.rankingOverlay;
  if (!overlay || !isInGame) return false;
  const style = window.getComputedStyle(overlay);
  return style.display !== "none" && style.visibility !== "hidden" && overlay.offsetParent !== null;
}

function setupResultOverlayWatcher() {
  if (!els.rankingOverlay || resultObserver) return;
  const syncWatcher = () => {
    if (isResultOverlayVisible()) startResultAutoReturnCountdown();
    else clearResultAutoReturnTimer();
  };
  resultObserver = new MutationObserver(syncWatcher);
  resultObserver.observe(els.rankingOverlay, { attributes: true, attributeFilter: ["style", "class"] });
  setInterval(syncWatcher, 500);
}

function requireSignedInUser() {
  if (!currentUser) {
    setScreen("auth", { syncRemote: false });
    if (els.authError) els.authError.textContent = "先にGoogleアカウントでログインしてください。";
    return null;
  }
  if (els.authError) els.authError.textContent = "";
  return currentUser;
}

function getAccountPlayerName() {
  const user = requireSignedInUser();
  if (!user) return "";
  return (els.accountDisplayNameInput?.value.trim() || "") || savedAccountName || getGoogleDefaultName(user);
}

async function refreshMatchRecordUi(uid) {
  if (!uid) {
    if (els.recordCompletedMatches) els.recordCompletedMatches.textContent = "完走した対戦回数: 0回";
    if (els.recordWins) els.recordWins.textContent = "1位回数: 0回";
    return;
  }
  try {
    const snap = await get(ref(db, `users/${uid}/stats`));
    const stats = snap.exists() ? snap.val() || {} : {};
    if (els.recordCompletedMatches) els.recordCompletedMatches.textContent = `完走した対戦回数: ${Number(stats.completedMatches) || 0}回`;
    if (els.recordWins) els.recordWins.textContent = `1位回数: ${Number(stats.wins) || 0}回`;
  } catch (err) {
    console.error(err);
  }
}

function syncAccountUi(user, displayName = "") {
  if (!user) {
    savedAccountName = "";
    if (els.accountUidInfo) els.accountUidInfo.textContent = "未ログイン";
    if (els.accountDisplayNameInput) els.accountDisplayNameInput.value = "";
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "";
    if (els.recordCompletedMatches) els.recordCompletedMatches.textContent = "完走した対戦回数: 0回";
    if (els.recordWins) els.recordWins.textContent = "1位回数: 0回";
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
}

const roomBridgeCtx = {
  getTabId: () => currentTabId,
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
  clearCurrentRoom: () => { currentRoomCode = null; },
  setScreen,
  showLobbyStep,
  renderWaitingRoom
};

async function joinGameRoomFromSession(roomCode, epoch = 0, isOwner = false) {
  if (!currentUser) return;
  const snap = await get(roomRef(roomCode));
  if (!snap.exists()) return;
  const room = normalizeRoom(snap.val(), roomCode);
  if (!room) return;
  currentRoomCode = roomCode;
  activePlayerName = activePlayerName || savedAccountName || getGoogleDefaultName(currentUser);
  isInGame = true;
  startingRoomCode = null;
  attachRoomListener(roomCode);
  setScreen("game", { syncRemote: false });

  const { mountGameScreen } = await import("./game.js");
  await mountGameScreen({
    roomCode,
    playerName: activePlayerName,
    playerUid: currentUser.uid,
    tabId: currentTabId,
    sessionEpoch: Number(epoch || sessionEpoch || 1),
    sessionCoordinator,
    maxPlayers: room.maxPlayers,
    ffsEnabled: room.ffsEnabled,
    players: room.players.map((p) => p.name),
    turnOrder: room.turnOrder,
    onExitToLobby: () => {
      void leaveCurrentRoom().then(() => showLobbyStep("login"));
    }
  });
  if (isOwner) {
    await claimRoomController(db, roomCode, currentUser.uid, currentTabId, {
      forceTakeover: true,
      epoch: Number(epoch || sessionEpoch || 1)
    });
  }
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
  });
}

function renderWaitingRoom(room) {
  if (!room) { showLobbyStep("login"); return; }
  const roomCode = room.code, maxPlayers = Number(room.maxPlayers) || 0, isFull = hasRequiredPlayerCount(room);
  const ffsText = room.ffsEnabled ? "FFS: あり" : "FFS: なし";
  const handText = `初期手札: ${room.initialHandSize || 7}枚`;
  if (els.waitingCode) els.waitingCode.textContent = roomCode;
  if (els.waitingCapacity) els.waitingCapacity.textContent = `定員: ${maxPlayers}人（現在 ${room.players.length} / ${maxPlayers} 人） / ${ffsText} / ${handText}`;
  if (els.waitingPlayerList) els.waitingPlayerList.innerHTML = "";

  const me = room.players.find((p) => (currentUser && p.uid === currentUser.uid) || p.name === activePlayerName);
  const myReady = Boolean(me && me.ready);
  if (els.toggleReadyBtn) {
    els.toggleReadyBtn.disabled = room.started || sessionLocked;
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
    if (room.started || room.activeGamePlayers.length > 0) els.waitingReadyStatus.textContent = "ゲームを開始しています...";
    else if (!isFull) els.waitingReadyStatus.textContent = `現在 ${room.players.length}/${maxPlayers}人（準備完了: ${readyCount}人 / 定員が集まり全員準備完了で自動開始）`;
    else if (allReady) els.waitingReadyStatus.textContent = `全員の準備が完了しました（${readyCount}/${maxPlayers}人）。ゲームを開始します...`;
    else els.waitingReadyStatus.textContent = `定員達成（${room.players.length}/${maxPlayers}人）/ 準備完了: ${readyCount}/${maxPlayers}人（全員が押すと自動開始）`;
  }

  if ((allReady || room.started) && !isInGame && startingRoomCode !== roomCode && !gameStartTimerId && !sessionLocked) {
    const delayMs = isRoomHost(room, currentUser, activePlayerName) ? 100 : 350;
    gameStartTimerId = setTimeout(async () => {
      gameStartTimerId = null;
      const ok = await ensureWritableSession("game", roomCode);
      if (!ok) return;
      await tryStartRoomGame(roomBridgeCtx, roomCode, room);
      await sessionCoordinator.syncRoute("game", roomCode);
    }, delayMs);
  }
  applySessionLockUi();
}

async function leaveCurrentRoom() {
  clearGameStartTimer();
  clearResultAutoReturnTimer();
  const targetCode = currentRoomCode, targetName = activePlayerName, targetUid = currentUser?.uid || "";
  currentRoomCode = null;
  activePlayerName = null;
  isInGame = false;
  startingRoomCode = null;
  detachRoomListener();
  if (targetCode) await releaseRoomControllerIfOwner(targetCode, currentTabId);
  if (targetCode && (targetUid || targetName)) {
    try {
      const snap = await get(roomRef(targetCode));
      if (snap.exists()) {
        const room = normalizeRoom(snap.val(), targetCode);
        if (room) {
          const nextPlayers = room.players
            .filter((p) => (targetUid ? p.uid !== targetUid : true) && p.name !== targetName)
            .map((p) => ({ ...p, ready: false }));
          const nextActive = room.activeGamePlayers.filter((n) => n !== targetName);
          const nextTurnOrder = room.turnOrder.filter((n) => n !== targetName);
          if (nextPlayers.length === 0) await remove(roomRef(targetCode));
          else {
            const updates = { players: nextPlayers, activeGamePlayers: nextActive, turnOrder: nextTurnOrder };
            if (nextActive.length === 0) {
              updates.started = false;
              updates.gameState = null;
              updates.turnOrder = [];
              updates.controller = null;
            }
            await update(roomRef(targetCode), updates);
          }
        }
      }
    } catch (err) {
      console.error(err);
    }
  }
  await sessionCoordinator.syncRoute("lobby", null);
}

async function performLogout(isAuto = false) {
  try {
    await leaveCurrentRoom();
    if (currentUser?.uid) await sessionCoordinator.releaseOwnLease(currentUser.uid);
    sessionCoordinator.bindUser("");
    await signOutGoogle();
    currentUser = null;
    syncAccountUi(null);
    if (isAuto && els.authError) {
      els.authError.textContent = "5分間操作がなかったため自動ログアウトしました。";
    }
    setScreen("auth", { syncRemote: false });
  } catch (err) {
    console.error(err);
  }
}

els.openAccountRecordBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  const user = requireSignedInUser();
  if (!user) return;
  if (els.accountSaveStatus) els.accountSaveStatus.textContent = "";
  showLobbyStep("account");
  await refreshMatchRecordUi(user.uid);
});

els.backFromAccountBtn?.addEventListener("click", () => {
  if (els.accountSaveStatus) els.accountSaveStatus.textContent = "";
  showLobbyStep("login");
});

els.saveAccountNameBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  const user = requireSignedInUser();
  const nextName = els.accountDisplayNameInput?.value.trim() || "";
  if (!user || !nextName) {
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "表示名を入力してください。";
    return;
  }
  if (!(await ensureWritableSession("account", currentRoomCode))) return;
  try {
    els.saveAccountNameBtn.disabled = true;
    const saved = await loadOrSyncUserProfile(user, nextName);
    activePlayerName = saved;
    syncAccountUi(user, saved);
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = `保存しました: ${saved}`;
  } catch (err) {
    console.error(err);
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "名前の保存に失敗しました。";
  } finally {
    els.saveAccountNameBtn.disabled = false;
  }
});

els.googleLoginBtn?.addEventListener("click", async () => {
  loginInProgress = true;
  try {
    if (els.authError) els.authError.textContent = "";
    els.googleLoginBtn.disabled = true;
    const { user, displayName } = await signInWithGoogle();
    currentUser = user;
    sessionCoordinator.bindUser(user.uid);
    const claimed = await sessionCoordinator.claimOrTakeover({ force: false, route: "lobby", roomCode: null });
    sessionEpoch = Number(claimed.epoch || 1);
    syncAccountUi(user, displayName);
    await refreshMatchRecordUi(user.uid);
    if (claimed.lease?.route && claimed.lease.route !== "lobby") {
      await applyRemoteRoute({
        route: claimed.lease.route,
        roomCode: claimed.lease.roomCode || null,
        epoch: sessionEpoch,
        isOwner: claimed.lease.sessionId === currentTabId
      });
    } else {
      showLobbyStep("login");
    }
  } catch (err) {
    console.error(err);
    if (els.authError) els.authError.textContent = `Googleログインに失敗しました（${err?.code || "unknown"}）。`;
  } finally {
    loginInProgress = false;
    els.googleLoginBtn.disabled = false;
  }
});

els.googleLogoutBtn?.addEventListener("click", async () => {
  try {
    els.googleLogoutBtn.disabled = true;
    await performLogout(false);
  } finally {
    els.googleLogoutBtn.disabled = false;
  }
});

els.createRoomBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  const name = getAccountPlayerName();
  if (!name || !currentUser) return;
  if (!(await ensureWritableSession("settings", null))) return;
  activePlayerName = name;
  await loadOrSyncUserProfile(currentUser, name);
  showLobbyStep("settings");
});

els.joinRoomBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  const name = getAccountPlayerName();
  if (!name || !currentUser) return;
  if (!(await ensureWritableSession("join", null))) return;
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

els.backFromSettingsBtn?.addEventListener("click", () => {
  showLobbyStep("login");
});

els.exitWaitingBtn?.addEventListener("click", async () => {
  await leaveCurrentRoom();
  showLobbyStep("login");
});

els.returnLobbyBtn?.addEventListener("click", () => {
  clearResultAutoReturnTimer();
});

els.confirmJoinBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  const playerName = activePlayerName || getAccountPlayerName();
  const code = els.joinCodeInput?.value.trim() || "";
  if (!playerName || !currentUser) return;
  if (!/^\d{4}$/.test(code)) {
    if (els.joinError) els.joinError.textContent = "4桁の数字を入力してください。";
    els.joinCodeInput?.focus();
    return;
  }
  if (!(await ensureWritableSession("waiting", code))) return;
  try {
    const snap = await get(roomRef(code));
    const targetRoom = snap.exists() ? normalizeRoom(snap.val(), code) : null;
    if (!targetRoom) {
      if (els.joinError) els.joinError.textContent = `ルーム番号「${code}」が見つかりません。`;
      return;
    }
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
    await claimRoomController(db, code, currentUser.uid, currentTabId, {
      forceTakeover: false,
      epoch: sessionEpoch || 1
    });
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
  if (sessionLocked) return;
  const playerName = getAccountPlayerName() || activePlayerName;
  if (!playerName || !currentUser) return;
  const maxPlayers = Number(document.querySelector('input[name="player-count"]:checked')?.value) || 3;
  const ffsEnabled = document.querySelector('input[name="ffs-mode"]:checked')?.value === "on";
  const initialHandSize = Number(document.querySelector('input[name="initial-hand-size"]:checked')?.value) === 3 ? 3 : 7;
  try {
    const syncedName = await loadOrSyncUserProfile(currentUser, playerName);
    const allRoomsSnap = await get(ref(db, "rooms"));
    const code = generateFourDigitCode(allRoomsSnap.exists() ? allRoomsSnap.val() : {});
    if (!(await ensureWritableSession("waiting", code))) return;
    const newRoom = {
      code,
      maxPlayers,
      ffsEnabled,
      initialHandSize,
      started: false,
      gameState: null,
      controller: {
        uid: currentUser.uid,
        tabId: currentTabId,
        epoch: sessionEpoch || 1,
        lastActionAt: Date.now()
      },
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
  if (sessionLocked || !currentRoomCode || !activePlayerName || !currentUser) return;
  if (!(await ensureWritableSession("waiting", currentRoomCode))) return;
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
      started: allReady,
      controller: {
        uid: currentUser.uid,
        tabId: currentTabId,
        epoch: sessionEpoch || 1,
        lastActionAt: Date.now()
      }
    });
  } catch (err) {
    console.error(err);
  }
});

subscribeAuthState(async (user) => {
  authInitialized = true;
  if (loginInProgress) return;
  if (!user) {
    if (currentRoomCode) await leaveCurrentRoom();
    currentUser = null;
    sessionCoordinator.bindUser("");
    syncAccountUi(null);
    setScreen("auth", { syncRemote: false });
    return;
  }
  currentUser = user;
  sessionCoordinator.bindUser(user.uid);
  try {
    const syncedName = await loadOrSyncUserProfile(user);
    syncAccountUi(currentUser, syncedName);
  } catch (err) {
    console.error(err);
    syncAccountUi(currentUser);
  }
  await refreshMatchRecordUi(currentUser.uid);
  const snap = sessionCoordinator.getSnapshot();
  if (snap.route && snap.route !== "auth") {
    await applyRemoteRoute({
      route: snap.route,
      roomCode: snap.roomCode,
      epoch: snap.epoch,
      isOwner: !snap.locked
    });
  } else if (!isInGame) {
    showLobbyStep("login", { syncRemote: false });
  }
});

setupResultOverlayWatcher();
setScreen("auth", { syncRemote: false });
