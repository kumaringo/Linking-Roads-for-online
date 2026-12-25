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
  isRoomHost,
  normalizeRoom,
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
  accountAvatarImg: document.getElementById("account-avatar-img"),
  accountAvatarPlaceholder: document.getElementById("account-avatar-placeholder"),
  accountGoogleEmail: document.getElementById("account-google-email"),
  accountCurrentName: document.getElementById("account-current-name"),
  accountIconUrlHint: document.getElementById("account-icon-url-hint"),
  recordCompletedMatches: document.getElementById("record-completed-matches"),
  recordWins: document.getElementById("record-wins"),
  recordTop2: document.getElementById("record-top2"),
  recordWinRate: document.getElementById("record-win-rate"),
  accountAchievementsList: document.getElementById("account-achievements-list"),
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

const PROTECTED_LOCK_STATES = new Set(["creating", "joining", "waiting", "playing"]);

const SESSION_HEARTBEAT_MS = 5000;
const SESSION_STALE_MS = 15000;
const SESSION_EXPIRE_MS = 300000; // 5分：放置タブの完全失効ライン
const SESSION_WARN_MS = 270000;   // 4分30秒：残り30秒カウントダウン通知開始
const ALLOW_STALE_GAME_LOGIN = true;

let sessionHeartbeatId = null;
let lastActiveAt = Date.now();
let lastMoveResetAt = 0;
let sessionWarningTimerId = null;
let sessionWarningIntervalId = null;
let warningBannerEl = null;

function isSessionExpired(remote) {
  if (!remote || !remote.activeSessionId) return true;
  const st = String(remote.state || "").toLowerCase();
  const isProtected = PROTECTED_LOCK_STATES.has(st) || Boolean(remote.roomId);
  if (!isProtected) return false;
  if (st === "playing" && !ALLOW_STALE_GAME_LOGIN) return false;
  const lastSeen = Number(remote.heartbeatAt || remote.updatedAt || 0);
  if (!lastSeen) return false;
  return (Date.now() - lastSeen) > SESSION_EXPIRE_MS;
}

function isRemoteSessionProtected(remote, mySessionId) {
  if (!remote || !remote.activeSessionId) return false;
  if (remote.activeSessionId === mySessionId) return false;
  if (isSessionExpired(remote)) return false;
  const st = String(remote.state || "").toLowerCase();
  if (PROTECTED_LOCK_STATES.has(st)) return true;
  if (remote.roomId) return true;
  return false;
}

function formatWaitDuration(ms) {
  const sec = Math.ceil(ms / 1000);
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60}分`;
  return `${sec}秒`;
}

function ensureWarningBanner() {
  if (warningBannerEl) return warningBannerEl;
  const el = document.createElement("div");
  el.id = "session-expire-warning-banner";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-live", "polite");
  el.style.position = "fixed";
  el.style.inset = "0";
  el.style.zIndex = "99990";
  el.style.background = "rgba(15, 23, 42, 0.88)";
  el.style.display = "none";
  el.style.alignItems = "center";
  el.style.justifyContent = "center";
  el.style.padding = "24px";
  el.style.pointerEvents = "auto";

  el.innerHTML = `
    <div style="max-width: 520px; width: 100%; background: #0f172a; border: 2px solid #f59e0b; border-radius: 16px; padding: 28px 24px; text-align: center; color: #fef3c7; box-shadow: 0 16px 40px rgba(0, 0, 0, 0.6);">
      <div style="font-size: 20px; font-weight: 700; margin-bottom: 12px;">操作の確認</div>
      <div style="font-size: 16px; line-height: 1.7; margin-bottom: 20px;">
        操作・マウス移動が一定時間ありません。<br>
        残り <span id="session-warn-countdown" style="font-size: 28px; font-weight: 800; color: #fbbf24;">30</span> 秒でこのタブは操作権を失います。<br>
        <span style="font-size: 15px; color: #f8fafc;">続けるには下の「続ける」ボタンをクリックしてください。</span>
      </div>
      <button id="session-warn-continue-btn" type="button" style="padding: 12px 28px; font-size: 16px; font-weight: 700; border-radius: 10px; background: #f59e0b; color: #0f172a; border: none; cursor: pointer;">続ける</button>
    </div>
  `;

  el.querySelector("#session-warn-continue-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    resetInactivityTimers();
  });

  document.body.appendChild(el);
  warningBannerEl = el;
  return warningBannerEl;
}

function hideWarningBanner() {
  if (sessionWarningIntervalId) {
    clearInterval(sessionWarningIntervalId);
    sessionWarningIntervalId = null;
  }
  if (warningBannerEl) {
    warningBannerEl.style.display = "none";
  }
}

function startCountdownWarning() {
  if (sessionLocked || !currentUser) return;
  const banner = ensureWarningBanner();
  const countdownEl = banner.querySelector("#session-warn-countdown");
  const updateCountdown = () => {
    if (sessionLocked || !currentUser) {
      hideWarningBanner();
      return;
    }
    const elapsed = Date.now() - lastActiveAt;
    const remainingSec = Math.max(0, Math.ceil((SESSION_EXPIRE_MS - elapsed) / 1000));
    if (remainingSec <= 0) {
      hideWarningBanner();
      engageExpiredTabLock();
      return;
    }
    if (countdownEl) countdownEl.textContent = String(remainingSec);
    banner.style.display = "flex";
  };
  updateCountdown();
  if (sessionWarningIntervalId) clearInterval(sessionWarningIntervalId);
  sessionWarningIntervalId = setInterval(updateCountdown, 1000);
}

function resetInactivityTimers() {
  lastActiveAt = Date.now();
  hideWarningBanner();
  if (sessionWarningTimerId) {
    clearTimeout(sessionWarningTimerId);
    sessionWarningTimerId = null;
  }
  if (!currentUser || sessionLocked) return;
  sessionWarningTimerId = setTimeout(() => {
    startCountdownWarning();
  }, SESSION_WARN_MS);
}

function resetOnActivity() {
  if (!currentUser || sessionLocked) return;
  if ((Date.now() - lastActiveAt) > SESSION_EXPIRE_MS) {
    engageExpiredTabLock();
    return;
  }
  resetInactivityTimers();
}

function startSessionHeartbeat() {
  stopSessionHeartbeat();
  sessionHeartbeatId = setInterval(async () => {
    if (!currentUser || sessionLocked || !sessionManager.canWrite()) return;
    if ((Date.now() - lastActiveAt) > SESSION_EXPIRE_MS) {
      engageExpiredTabLock();
      return;
    }
    const snap = sessionManager.getSnapshot();
    const st = snap?.state || (isInGame ? "playing" : currentRoomCode ? "waiting" : "lobby");
    const rid = snap?.roomId ?? currentRoomCode ?? null;
    const ok = await sessionManager.setState(st, rid);
    if (!ok && currentUser && !sessionLocked && sessionManager.canWrite()) {
      await update(ref(db, `sessions/${currentUser.uid}`), {
        state: st,
        roomId: rid ?? null,
        heartbeatAt: Date.now(),
        updatedAt: Date.now()
      }).catch(() => {});
    }
  }, SESSION_HEARTBEAT_MS);
}

function stopSessionHeartbeat() {
  if (sessionHeartbeatId) {
    clearInterval(sessionHeartbeatId);
    sessionHeartbeatId = null;
  }
  if (sessionWarningTimerId) {
    clearTimeout(sessionWarningTimerId);
    sessionWarningTimerId = null;
  }
  hideWarningBanner();
}

let lockOverlayEl = null;
let lockMode = "default"; // "default" | "in-game-wait" | "expired-tab"

function ensureLockOverlay() {
  if (lockOverlayEl) return lockOverlayEl;
  const el = document.createElement("div");
  el.id = "session-lock-overlay";
  el.style.position = "fixed";
  el.style.inset = "0";
  el.style.zIndex = "99999";
  el.style.background = "rgba(15, 23, 42, 0.96)";
  el.style.color = "#fff";
  el.style.display = "none";
  el.style.alignItems = "center";
  el.style.justifyContent = "center";
  el.style.textAlign = "center";
  el.style.padding = "24px";
  el.style.fontSize = "16px";
  el.style.lineHeight = "1.6";
  el.style.pointerEvents = "all";

  el.innerHTML = `
    <div style="max-width: 480px; width: 100%;">
      <div id="session-lock-title" style="font-size: 22px; font-weight: 700; margin-bottom: 12px;"></div>
      <div id="session-lock-desc" style="margin-bottom: 20px;"></div>
      <button id="session-lock-reload-btn" type="button" style="padding: 12px 24px; font-size: 16px;">再読み込み</button>
    </div>
  `;
  el.querySelector("#session-lock-reload-btn")?.addEventListener("click", () => {
    location.reload();
  });

  document.body.appendChild(el);
  lockOverlayEl = el;
  return lockOverlayEl;
}

function renderLockOverlayContent() {
  const overlay = ensureLockOverlay();
  const titleEl = overlay.querySelector("#session-lock-title");
  const descEl = overlay.querySelector("#session-lock-desc");
  const waitText = formatWaitDuration(SESSION_EXPIRE_MS);

  if (lockMode === "in-game-wait") {
    if (titleEl) titleEl.textContent = "別タブでゲーム中です";
    if (descEl) {
      descEl.textContent =
        sessionLockReason ||
        `現在、別のタブでゲームが進行中のためログインできません。そちらのゲームを終了するか、${waitText}程度待ってから下の「再読み込み」ボタンをクリックしてください。`;
    }
  } else if (lockMode === "expired-tab") {
    if (titleEl) titleEl.textContent = "このタブは操作権を失いました";
    if (descEl) {
      descEl.textContent =
        sessionLockReason ||
        `一定時間（${waitText}）応答がなかったためセッションが無効化されました。復帰するには下の「再読み込み」ボタンをクリックしてください。`;
    }
  } else {
    if (titleEl) titleEl.textContent = "セッションがロックされています";
    if (descEl) {
      descEl.textContent =
        sessionLockReason || "別の端末・タブでログインされたため、この端末の操作はすべて停止しています。";
    }
  }
}

function engageNewTabLock(reasonMsg) {
  const waitText = formatWaitDuration(SESSION_EXPIRE_MS);
  const msg =
    reasonMsg ||
    `現在、別のタブでゲームが進行中のためログインできません。そちらのゲームを終了するか、${waitText}程度待ってから下の「再読み込み」ボタンをクリックしてください。`;
  stopSessionHeartbeat();
  lockMode = "in-game-wait";
  sessionLocked = true;
  sessionLockReason = msg;
  applySessionLockUi();
}

function engageExpiredTabLock(reasonMsg) {
  const waitText = formatWaitDuration(SESSION_EXPIRE_MS);
  const msg =
    reasonMsg ||
    `一定時間（${waitText}）応答がなかったため、このタブは操作権を失いました。復帰するには下の「再読み込み」ボタンをクリックしてください。`;
  stopSessionHeartbeat();
  lockMode = "expired-tab";
  sessionLocked = true;
  sessionLockReason = msg;
  applySessionLockUi();
}

const sessionManager = createSessionManager({
  db,
  sessionId: currentSessionId,
  onLock: () => {
    stopSessionHeartbeat();
    lockMode = "default";
    sessionLocked = true;
    sessionLockReason = "別の端末・タブでログインされたため、この端末の操作はすべて停止しています。";
    applySessionLockUi();
  },
  onUnlock: () => {
    lockMode = "default";
    sessionLocked = false;
    sessionLockReason = "";
    resetInactivityTimers();
    startSessionHeartbeat();
    applySessionLockUi();
  },
  onStateChange: () => {
    applySessionLockUi();
  }
});

function applySessionLockUi() {
  const overlay = ensureLockOverlay();
  const roots = [els.authScreen, els.lobbyScreen, els.gameScreen];
  roots.forEach((root) => {
    if (!root) return;
    root.querySelectorAll("button, input, select, textarea").forEach((el) => {
      el.disabled = sessionLocked;
      el.style.pointerEvents = sessionLocked ? "none" : "";
      el.style.opacity = sessionLocked ? "0.5" : "";
    });
    if (sessionLocked) {
      root.setAttribute("inert", "");
    } else {
      root.removeAttribute("inert");
    }
  });
  if (sessionLocked) hideWarningBanner();
  renderLockOverlayContent();
  overlay.style.display = sessionLocked ? "flex" : "none";
  if (els.authTabLockMsg) els.authTabLockMsg.textContent = sessionLocked ? sessionLockReason : "";
  if (els.lobbyError && sessionLocked) els.lobbyError.textContent = sessionLockReason;
  else if (els.lobbyError && !sessionLocked) {
    if (els.lobbyError.textContent.includes("停止") || els.lobbyError.textContent.includes("別タブ") || els.lobbyError.textContent.includes("操作権")) {
      els.lobbyError.textContent = "";
    }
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
          sessionManager,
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
    await sessionManager.setState("lobby", null);
  }
}

function renderAccountAvatar(iconUrl, fallbackUrl = "") {
  const url = String(iconUrl || fallbackUrl || "").trim();
  const isSafeUrl = /^https?:\/\//i.test(url);
  if (els.accountAvatarImg && els.accountAvatarPlaceholder) {
    if (isSafeUrl) {
      els.accountAvatarImg.src = url;
      els.accountAvatarImg.style.display = "block";
      els.accountAvatarPlaceholder.style.display = "none";
      els.accountAvatarImg.onerror = () => {
        els.accountAvatarImg.style.display = "none";
        els.accountAvatarPlaceholder.style.display = "flex";
      };
    } else {
      els.accountAvatarImg.removeAttribute("src");
      els.accountAvatarImg.style.display = "none";
      els.accountAvatarPlaceholder.style.display = "flex";
    }
  }
  if (els.accountIconUrlHint) {
    els.accountIconUrlHint.textContent = isSafeUrl ? `アイコンURL: ${url}` : "アイコン画像: 未設定";
  }
}

function syncAccountUi(user, displayName = "", iconUrl = "") {
  if (!user) {
    savedAccountName = "";
    if (els.authStatusText) els.authStatusText.textContent = authInitialized ? "未ログイン" : "認証状態を確認中...";
    if (els.accountUidInfo) els.accountUidInfo.textContent = "未ログイン";
    if (els.accountGoogleEmail) els.accountGoogleEmail.textContent = "Googleアカウント: 未ログイン";
    if (els.accountCurrentName) els.accountCurrentName.textContent = "表示名: -";
    renderAccountAvatar("", "");
    return;
  }
  const activeName = (displayName || savedAccountName || getGoogleDefaultName(user)).trim();
  const emailText = user.email || "メール非公開";
  savedAccountName = activeName;
  if (els.accountDisplayNameInput) els.accountDisplayNameInput.value = activeName;
  if (els.authStatusText) els.authStatusText.textContent = `ログイン中: ${activeName} (${emailText})`;
  if (els.accountUidInfo) els.accountUidInfo.textContent = `Googleアカウント: ${emailText} / 表示名: ${activeName}`;
  if (els.accountGoogleEmail) els.accountGoogleEmail.textContent = `Googleアカウント: ${emailText}`;
  if (els.accountCurrentName) els.accountCurrentName.textContent = `表示名: ${activeName}`;
  renderAccountAvatar(iconUrl, user.photoURL || "");
}

els.googleLoginBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  loginInProgress = true;
  try {
    els.googleLoginBtn.disabled = true;
    const { user, displayName } = await signInWithGoogle();
    currentUser = user;
    sessionManager.bindUser(user.uid);
    const remote = await sessionManager.getRemoteSession(user.uid);
    syncAccountUi(user, displayName);
    if (isRemoteSessionProtected(remote, currentSessionId)) {
      engageNewTabLock();
      showLobbyStep("login");
      return;
    }
    resetInactivityTimers();
    await sessionManager.claimSession({
      uid: user.uid,
      requestedState: "lobby",
      requestedRoomId: null
    });
    startSessionHeartbeat();
    showLobbyStep("login");
  } finally {
    loginInProgress = false;
    if (!sessionLocked) els.googleLoginBtn.disabled = false;
  }
});


async function loadAccountRecords(uid) {
  if (!uid) return;
  try {
    const [recordsSnap, userSnap] = await Promise.all([
      get(ref(db, `users/${uid}/records`)),
      get(ref(db, `users/${uid}`))
    ]);
    const rec = recordsSnap.exists() ? recordsSnap.val() : {};
    const userData = userSnap.exists() ? userSnap.val() : {};
    const completed = Number(rec?.completedMatches ?? rec?.completed_matches ?? 0) || 0;
    const wins = Number(rec?.wins ?? 0) || 0;
    const top2 = Number(rec?.top2 ?? rec?.top_two ?? 0) || 0;
    const winRate = completed > 0 ? ((wins / completed) * 100).toFixed(1) : "0.0";

    const iconUrl =
      userData?.iconUrl ||
      userData?.iconURL ||
      userData?.avatarUrl ||
      userData?.photoURL ||
      rec?.iconUrl ||
      "";
    if (currentUser) {
      syncAccountUi(currentUser, userData?.displayName || savedAccountName, iconUrl);
    }

    if (els.recordCompletedMatches) {
      els.recordCompletedMatches.textContent = `完走した対戦回数: ${completed}回`;
    }
    if (els.recordWins) {
      els.recordWins.textContent = `1位回数: ${wins}回`;
    }
    if (els.recordTop2) {
      els.recordTop2.textContent = `2位以内回数: ${top2}回`;
    }
    if (els.recordWinRate) {
      els.recordWinRate.textContent = `勝率: ${winRate}%`;
    }

    const achievements = [
      { label: "初完走：1回完走する", unlocked: completed >= 1 },
      { label: "初勝利：1位を1回とる", unlocked: wins >= 1 },
      { label: "常連プレイヤー：5回完走する", unlocked: completed >= 5 },
      { label: "連勝街道：3回1位をとる", unlocked: wins >= 3 }
    ];
    if (els.accountAchievementsList) {
      els.accountAchievementsList.innerHTML = "";
      achievements.forEach((a) => {
        const li = document.createElement("li");
        li.className = `achievement-item ${a.unlocked ? "unlocked" : "locked"}`;
        li.textContent = `${a.unlocked ? "達成" : "未達成"} - ${a.label}`;
        els.accountAchievementsList.appendChild(li);
      });
    }
  } catch (_) {
    // 読み込み失敗時は既存表示を維持
  }
}

els.openAccountRecordBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  const user = requireSignedInUser();
  if (!user) return;
  resetInactivityTimers();
  if (els.accountSaveStatus) els.accountSaveStatus.textContent = "";
  await loadAccountRecords(user.uid);
  showLobbyStep("account");
});

els.backFromAccountBtn?.addEventListener("click", () => {
  if (sessionLocked) return;
  resetInactivityTimers();
  if (els.accountSaveStatus) els.accountSaveStatus.textContent = "";
  showLobbyStep("login");
});

els.saveAccountNameBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  const user = requireSignedInUser();
  if (!user) return;
  resetInactivityTimers();
  const nextName = (els.accountDisplayNameInput?.value || "").trim();
  if (!nextName) {
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "表示名を入力してください。";
    return;
  }
  try {
    if (els.saveAccountNameBtn) els.saveAccountNameBtn.disabled = true;
    await update(ref(db, `users/${user.uid}`), {
      displayName: nextName,
      updatedAt: Date.now()
    });
    savedAccountName = nextName;
    syncAccountUi(user, nextName);
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "表示名を保存しました。";
  } catch (_) {
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "保存に失敗しました。";
  } finally {
    if (els.saveAccountNameBtn && !sessionLocked) els.saveAccountNameBtn.disabled = false;
  }
});

els.googleLogoutBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  await leaveCurrentRoom();
  stopSessionHeartbeat();
  sessionManager.bindUser("");
  await signOutGoogle();
  currentUser = null;
  syncAccountUi(null);
  setScreen("auth");
});

els.createRoomBtn?.addEventListener("click", async () => {
  if (sessionLocked || !currentUser || !sessionManager.canWrite()) return;
  resetInactivityTimers();
  await sessionManager.setState("creating", null);
  showLobbyStep("settings");
});

els.joinRoomBtn?.addEventListener("click", async () => {
  if (sessionLocked || !currentUser || !sessionManager.canWrite()) return;
  resetInactivityTimers();
  await sessionManager.setState("joining", null);
  showLobbyStep("join");
});

els.backFromJoinBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  resetInactivityTimers();
  if (sessionManager.canWrite()) await sessionManager.setState("lobby", null);
  showLobbyStep("login");
});
els.backFromSettingsBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  resetInactivityTimers();
  if (sessionManager.canWrite()) await sessionManager.setState("lobby", null);
  showLobbyStep("login");
});
els.exitWaitingBtn?.addEventListener("click", async () => {
  if (sessionLocked) return;
  resetInactivityTimers();
  await leaveCurrentRoom();
  showLobbyStep("login");
});

els.confirmJoinBtn?.addEventListener("click", async () => {
  if (sessionLocked || !currentUser || !sessionManager.canWrite()) return;
  resetInactivityTimers();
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
  await claimRoomController(db, code, currentUser.uid, currentSessionId);
  activePlayerName = playerName;
  currentRoomCode = code;
  attachRoomListener(code);
  renderWaitingRoom({ ...targetRoom, players: nextPlayers });
  showLobbyStep("waiting");
});

els.nextToWaitingBtn?.addEventListener("click", async () => {
  if (sessionLocked || !currentUser || !sessionManager.canWrite()) return;
  resetInactivityTimers();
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
  if (sessionLocked || !currentRoomCode || !currentUser || !sessionManager.canWrite()) return;
  resetInactivityTimers();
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
    stopSessionHeartbeat();
    sessionManager.bindUser("");
    syncAccountUi(null);
    setScreen("auth");
    return;
  }
  currentUser = user;
  sessionManager.bindUser(user.uid);
  const syncedName = await loadOrSyncUserProfile(user);
  syncAccountUi(user, syncedName);
  await loadAccountRecords(user.uid);
  const remote = await sessionManager.getRemoteSession(user.uid);
  if (isRemoteSessionProtected(remote, currentSessionId)) {
    engageNewTabLock();
    showLobbyStep("login");
    return;
  }
  resetInactivityTimers();
  const targetRoomId = remote?.roomId ?? currentRoomCode ?? null;
  await sessionManager.claimSession({
    uid: user.uid,
    requestedState: remote?.state || "lobby",
    requestedRoomId: targetRoomId
  });
  if (targetRoomId) {
    await claimRoomController(db, targetRoomId, user.uid, currentSessionId);
  }
  startSessionHeartbeat();
  showLobbyStep("login");
});

async function reclaimOnReturn() {
  if (!currentUser || loginInProgress) return;
  if ((Date.now() - lastActiveAt) > SESSION_EXPIRE_MS) {
    engageExpiredTabLock();
    return;
  }
  if (sessionLocked) return;
  const remote = await sessionManager.getRemoteSession(currentUser.uid);
  if (isRemoteSessionProtected(remote, currentSessionId)) {
    engageNewTabLock();
    return;
  }
  resetInactivityTimers();
  const targetRoomId = remote?.roomId ?? currentRoomCode ?? null;
  await sessionManager.claimSession({
    uid: currentUser.uid,
    requestedState: remote?.state || (isInGame ? "playing" : currentRoomCode ? "waiting" : "lobby"),
    requestedRoomId: targetRoomId
  });
  if (targetRoomId) {
    await claimRoomController(db, targetRoomId, currentUser.uid, currentSessionId);
  }
}

window.addEventListener("pageshow", (ev) => {
  if (ev.persisted) reclaimOnReturn();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    reclaimOnReturn();
  }
});

["pointerdown", "keydown"].forEach((evt) => {
  window.addEventListener(evt, resetOnActivity, { passive: true });
});

window.addEventListener("mousemove", () => {
  const now = Date.now();
  if (now - lastMoveResetAt < 1000) return;
  lastMoveResetAt = now;
  resetOnActivity();
}, { passive: true });

setScreen("auth");

function blockWhenLocked(ev) {
  if (!sessionLocked) return;
  if (lockOverlayEl && lockOverlayEl.contains(ev.target)) return;
  ev.preventDefault();
  ev.stopPropagation();
  ev.stopImmediatePropagation?.();
}

["click", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "keydown", "keyup", "wheel", "contextmenu"].forEach((evt) => {
  window.addEventListener(evt, blockWhenLocked, true);
});

window.addEventListener("pagehide", () => {
  stopSessionHeartbeat();
});
