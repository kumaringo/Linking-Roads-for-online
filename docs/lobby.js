import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getDatabase,
  ref,
  set,
  get,
  update,
  remove,
  onValue
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { mountGameScreen } from "./game.js";

const firebaseConfig = {
  apiKey: "AIzaSyB-5UboOtE79vkJ17djpHCJofJLcixCH_E",
  authDomain: "linking-roads-for-online.firebaseapp.com",
  databaseURL: "https://linking-roads-for-online-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "linking-roads-for-online",
  storageBucket: "linking-roads-for-online.firebasestorage.app",
  messagingSenderId: "571111065223",
  appId: "1:571111065223:web:b01182c79c53f85b35da22"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);
const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();

const els = {
  lobbyScreen: document.getElementById("lobby-screen"),
  gameScreen: document.getElementById("game-screen"),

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

  nameInput: document.getElementById("player-name-input"),
  cacheStatus: document.getElementById("cache-status"),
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
let gameStartTimerId = null;
let unsubscribeRoom = null;

function roomRef(code) {
  return ref(db, `rooms/${code}`);
}

function userRef(uid) {
  return ref(db, `users/${uid}`);
}

function getGoogleDefaultName(user) {
  if (!user) return "";
  return (user.displayName || user.email?.split("@")[0] || `User_${user.uid.slice(0, 6)}`).trim();
}

function normalizePlayersList(rawPlayers) {
  if (!rawPlayers) return [];
  const arr = Array.isArray(rawPlayers) ? rawPlayers : Object.values(rawPlayers);
  return arr
    .filter((p) => p && typeof p.name === "string")
    .map((p) => ({
      uid: typeof p.uid === "string" ? p.uid : "",
      name: p.name,
      ready: Boolean(p.ready)
    }));
}

function normalizeNameList(rawNames) {
  if (!rawNames) return [];
  const arr = Array.isArray(rawNames) ? rawNames : Object.values(rawNames);
  return arr.filter((n) => typeof n === "string" && n.length > 0);
}

function getDisconnectedNames(rawGameState) {
  const disc = rawGameState?.disconnectedPlayers;
  if (!disc || typeof disc !== "object") return new Set();
  return new Set(
    Object.entries(disc)
      .filter(([, flag]) => Boolean(flag))
      .map(([name]) => name)
  );
}

function normalizeRoom(rawRoom, fallbackCode = "") {
  if (!rawRoom || typeof rawRoom !== "object") return null;
  const disconnectedSet = getDisconnectedNames(rawRoom.gameState);
  const rawPlayers = normalizePlayersList(rawRoom.players);
  const players = rawPlayers.filter((p) => !disconnectedSet.has(p.name));
  const activeGamePlayers = normalizeNameList(rawRoom.activeGamePlayers).filter(
    (name) => !disconnectedSet.has(name)
  );
  return {
    code: rawRoom.code || fallbackCode,
    maxPlayers: Number(rawRoom.maxPlayers) || 0,
    started: Boolean(rawRoom.started),
    gameState: rawRoom.gameState || null,
    activeGamePlayers,
    players,
    rawPlayersCount: rawPlayers.length,
    disconnectedSet,
    createdAt: rawRoom.createdAt || Date.now()
  };
}

async function loadOrSyncUserProfile(user, customName = "") {
  if (!user) return "";
  const snap = await get(userRef(user.uid));
  const existing = snap.exists() ? snap.val() : null;
  const existingName = typeof existing?.displayName === "string" ? existing.displayName.trim() : "";
  const googleName = getGoogleDefaultName(user);
  const displayName = (customName || existingName || googleName).trim();

  await update(userRef(user.uid), {
    uid: user.uid,
    googleDisplayName: googleName,
    displayName,
    email: user.email || "",
    photoURL: user.photoURL || "",
    lastLoginAt: Date.now()
  });

  savedAccountName = displayName;
  return displayName;
}

async function pruneDisconnectedPlayersFromRoom(roomCode, room) {
  if (!roomCode || !room) return;
  if (room.disconnectedSet.size === 0 || room.players.length === room.rawPlayersCount) return;

  try {
    if (room.players.length === 0) {
      await remove(roomRef(roomCode));
      return;
    }
    const nextActiveGamePlayers = room.activeGamePlayers.filter((name) => !room.disconnectedSet.has(name));
    const updates = {
      players: room.players.map((p) => ({ ...p, ready: false })),
      activeGamePlayers: nextActiveGamePlayers
    };
    if (nextActiveGamePlayers.length === 0) {
      updates.started = false;
      updates.gameState = null;
    }
    await update(roomRef(roomCode), updates);
  } catch (err) {
    console.error("Failed to prune disconnected players:", err);
  }
}

function detachRoomListener() {
  if (typeof unsubscribeRoom === "function") {
    unsubscribeRoom();
    unsubscribeRoom = null;
  }
}

function attachRoomListener(roomCode) {
  detachRoomListener();
  unsubscribeRoom = onValue(roomRef(roomCode), async (snapshot) => {
    if (!currentRoomCode || currentRoomCode !== roomCode) return;

    if (!snapshot.exists()) {
      if (gameStartTimerId) {
        clearTimeout(gameStartTimerId);
        gameStartTimerId = null;
      }
      currentRoomCode = null;
      isInGame = false;
      showLobbyStep("login");
      return;
    }

    const room = normalizeRoom(snapshot.val(), roomCode);
    if (!room) return;

    if (room.disconnectedSet.size > 0 && room.players.length !== room.rawPlayersCount) {
      await pruneDisconnectedPlayersFromRoom(roomCode, room);
      return;
    }

    if (!isInGame) {
      renderWaitingRoom(room);
    }
  });
}

function generateFourDigitCode(existingRoomsObj = {}) {
  let code = "";
  let guard = 0;
  do {
    code = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    guard += 1;
  } while (existingRoomsObj && existingRoomsObj[code] && guard < 100);
  return code;
}

function requireSignedInUser() {
  if (!currentUser) {
    els.lobbyError.textContent = "先にGoogleアカウントでログインしてください。";
    return null;
  }
  els.lobbyError.textContent = "";
  return currentUser;
}

function getValidatedName() {
  const user = requireSignedInUser();
  if (!user) return "";
  const typed = els.nameInput.value.trim();
  const name = typed || savedAccountName || getGoogleDefaultName(user);
  els.nameInput.value = name;
  return name;
}

function showLobbyStep(stepName) {
  isInGame = false;
  document.body.classList.remove("in-game");
  els.gameScreen.classList.remove("active");
  els.lobbyScreen.classList.add("active");

  els.stepLogin.style.display = stepName === "login" ? "block" : "none";
  els.stepJoin.style.display = stepName === "join" ? "block" : "none";
  els.stepSettings.style.display = stepName === "settings" ? "block" : "none";
  els.stepWaiting.style.display = stepName === "waiting" ? "block" : "none";
}

function hasRequiredPlayerCount(room) {
  if (!room || !Array.isArray(room.players)) return false;
  const maxPlayers = Number(room.maxPlayers) || 0;
  return maxPlayers > 0 && room.players.length === maxPlayers;
}

function areAllPlayersReady(room) {
  if (!hasRequiredPlayerCount(room)) return false;
  return room.players.every((p) => Boolean(p.ready));
}

async function enterGameForEveryone(roomCode, room, playerName) {
  if (isInGame || !currentUser) return;
  isInGame = true;

  document.body.classList.add("in-game");
  els.lobbyScreen.classList.remove("active");
  els.gameScreen.classList.add("active");

  const playerNames = room.players.map((p) => p.name);

  try {
    await update(roomRef(roomCode), {
      started: true,
      activeGamePlayers: playerNames
    });
  } catch (err) {
    console.error("Failed to initialize activeGamePlayers:", err);
  }

  mountGameScreen({
    db,
    roomCode,
    playerUid: currentUser.uid,
    playerName,
    maxPlayers: room.maxPlayers,
    players: playerNames,
    onExitToLobby: async () => {
      let shouldShowWaiting = false;
      try {
        const snap = await get(roomRef(roomCode));
        if (snap.exists()) {
          const latest = normalizeRoom(snap.val(), roomCode);
          const remainingGamePlayers = (latest ? latest.activeGamePlayers : playerNames).filter(
            (name) => name !== playerName && !latest?.disconnectedSet?.has(name)
          );
          const remainingLobbyPlayers = (latest ? latest.players : room.players).map((p) => ({
            ...p,
            ready: false
          }));

          if (remainingLobbyPlayers.length === 0) {
            await remove(roomRef(roomCode));
          } else if (remainingGamePlayers.length === 0) {
            await update(roomRef(roomCode), {
              started: false,
              gameState: null,
              activeGamePlayers: [],
              players: remainingLobbyPlayers
            });
            shouldShowWaiting = true;
          } else {
            await update(roomRef(roomCode), {
              started: true,
              activeGamePlayers: remainingGamePlayers,
              players: remainingLobbyPlayers
            });
            shouldShowWaiting = true;
          }
        }
      } catch (err) {
        console.error("Failed to update room on return to lobby:", err);
      }

      isInGame = false;
      if (!shouldShowWaiting) {
        currentRoomCode = null;
        showLobbyStep("login");
        return;
      }

      const snapAfter = await get(roomRef(roomCode));
      if (snapAfter.exists()) {
        renderWaitingRoom(normalizeRoom(snapAfter.val(), roomCode));
        showLobbyStep("waiting");
      } else {
        currentRoomCode = null;
        showLobbyStep("login");
      }
    }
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

  els.waitingCode.textContent = room.code;
  els.waitingCapacity.textContent = `定員: ${maxPlayers}人（現在 ${room.players.length} / ${maxPlayers} 人）`;
  els.waitingPlayerList.innerHTML = "";

  const me = room.players.find((p) => (currentUser && p.uid === currentUser.uid) || p.name === activePlayerName);
  const myReady = Boolean(me && me.ready);

  els.toggleReadyBtn.disabled = false;
  els.toggleReadyBtn.textContent = myReady ? "準備完了（解除する）" : "準備完了";
  els.toggleReadyBtn.classList.toggle("ready-active", myReady);

  let readyCount = 0;
  room.players.forEach((player, idx) => {
    if (player.ready) readyCount += 1;

    const li = document.createElement("li");
    const nameSpan = document.createElement("span");
    nameSpan.textContent = `${idx + 1}. ${player.name}${idx === 0 ? "（ホスト）" : ""}`;

    const badge = document.createElement("span");
    badge.className = `ready-badge ${player.ready ? "ok" : "waiting"}`;
    badge.textContent = player.ready ? "準備OK" : "準備中";

    li.appendChild(nameSpan);
    li.appendChild(badge);
    els.waitingPlayerList.appendChild(li);
  });

  const allReady = areAllPlayersReady(room);
  if (room.started || room.activeGamePlayers.length > 0) {
    els.waitingReadyStatus.textContent = `ゲーム進行中（他プレイヤーの帰還待ち: ${room.activeGamePlayers.length}人）`;
  } else if (!isFull) {
    els.waitingReadyStatus.textContent = `現在 ${room.players.length}/${maxPlayers}人（準備完了: ${readyCount}人 / 定員が集まり全員準備完了で自動開始）`;
  } else if (allReady) {
    els.waitingReadyStatus.textContent = `全員の準備が完了しました（${readyCount}/${maxPlayers}人）。ゲームを開始します...`;
  } else {
    els.waitingReadyStatus.textContent = `定員達成（${room.players.length}/${maxPlayers}人）/ 準備完了: ${readyCount}/${maxPlayers}人（全員が押すと自動開始）`;
  }

  if (allReady && !isInGame && !room.started && room.activeGamePlayers.length === 0) {
    if (gameStartTimerId) clearTimeout(gameStartTimerId);
    gameStartTimerId = setTimeout(async () => {
      try {
        const snap = await get(roomRef(roomCode));
        if (!snap.exists()) return;
        const latestRoom = normalizeRoom(snap.val(), roomCode);
        if (!latestRoom || !areAllPlayersReady(latestRoom) || isInGame) return;
        if (latestRoom.started || latestRoom.activeGamePlayers.length > 0) return;
        const currentName = activePlayerName || savedAccountName || getGoogleDefaultName(currentUser) || "Player";
        await enterGameForEveryone(roomCode, latestRoom, currentName);
      } catch (err) {
        console.error("Failed to start game:", err);
      }
    }, 250);
  }
}

async function leaveCurrentRoom() {
  if (gameStartTimerId) {
    clearTimeout(gameStartTimerId);
    gameStartTimerId = null;
  }

  const targetCode = currentRoomCode;
  const targetName = activePlayerName;
  const targetUid = currentUser?.uid || "";

  currentRoomCode = null;
  activePlayerName = null;
  isInGame = false;
  detachRoomListener();

  if (targetCode && (targetUid || targetName)) {
    try {
      const snap = await get(roomRef(targetCode));
      if (snap.exists()) {
        const room = normalizeRoom(snap.val(), targetCode);
        if (room) {
          const nextPlayers = room.players
            .filter((p) => (targetUid ? p.uid !== targetUid : true) && p.name !== targetName)
            .map((p) => ({ ...p, ready: false }));
          const nextActiveGamePlayers = room.activeGamePlayers.filter((n) => n !== targetName);

          if (nextPlayers.length === 0) {
            await remove(roomRef(targetCode));
          } else {
            const updates = {
              players: nextPlayers,
              activeGamePlayers: nextActiveGamePlayers
            };
            if (nextActiveGamePlayers.length === 0) {
              updates.started = false;
              updates.gameState = null;
            }
            await update(roomRef(targetCode), updates);
          }
        }
      }
    } catch (err) {
      console.error("Failed to leave room:", err);
    }
  }

  showLobbyStep("login");
}

function updateAuthUi(user, displayName = "") {
  const signedIn = Boolean(user);
  if (els.googleLoginBtn) els.googleLoginBtn.disabled = signedIn;
  if (els.googleLogoutBtn) els.googleLogoutBtn.disabled = !signedIn;
  if (els.accountDisplayNameInput) els.accountDisplayNameInput.disabled = !signedIn;
  if (els.saveAccountNameBtn) els.saveAccountNameBtn.disabled = !signedIn;
  els.createRoomBtn.disabled = !signedIn;
  els.joinRoomBtn.disabled = !signedIn;

  if (signedIn) {
    const googleName = getGoogleDefaultName(user);
    const activeName = (displayName || savedAccountName || googleName).trim();
    if (els.accountUidInfo) {
      els.accountUidInfo.textContent = `Google名: ${googleName} / UID: ${user.uid.slice(0, 8)}...`;
    }
    if (els.accountDisplayNameInput) {
      els.accountDisplayNameInput.value = activeName;
    }
    els.nameInput.value = activeName;
    els.cacheStatus.textContent = `アカウント設定の名前を使用中: ${activeName}`;
    els.lobbyError.textContent = "";
  } else {
    savedAccountName = "";
    if (els.accountUidInfo) els.accountUidInfo.textContent = "未ログイン";
    if (els.accountDisplayNameInput) els.accountDisplayNameInput.value = "";
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "";
    els.nameInput.value = "";
    els.cacheStatus.textContent = "Googleアカウントでログインしてください。";
  }
}

els.saveAccountNameBtn?.addEventListener("click", async () => {
  const user = requireSignedInUser();
  if (!user || !els.accountDisplayNameInput) return;

  const nextName = els.accountDisplayNameInput.value.trim();
  if (!nextName) {
    if (els.accountSaveStatus) els.accountSaveStatus.textContent = "表示名を入力してください。";
    return;
  }

  try {
    els.saveAccountNameBtn.disabled = true;
    const saved = await loadOrSyncUserProfile(user, nextName);
    activePlayerName = saved;
    updateAuthUi(user, saved);
    if (els.accountSaveStatus) {
      els.accountSaveStatus.textContent = `保存しました: ${saved}`;
    }
  } catch (err) {
    console.error("Failed to save account display name:", err);
    if (els.accountSaveStatus) {
      els.accountSaveStatus.textContent = "名前の保存に失敗しました。";
    }
  } finally {
    els.saveAccountNameBtn.disabled = false;
  }
});

els.googleLoginBtn?.addEventListener("click", async () => {
  try {
    els.lobbyError.textContent = "";
    const cred = await signInWithPopup(auth, googleProvider);
    const syncedName = await loadOrSyncUserProfile(cred.user);
    updateAuthUi(cred.user, syncedName);
  } catch (err) {
    console.error("Google sign-in failed:", err);
    els.lobbyError.textContent = `Googleログインに失敗しました（${err?.code || "unknown"}）。`;
  }
});

els.googleLogoutBtn?.addEventListener("click", async () => {
  await leaveCurrentRoom();
  try {
    await signOut(auth);
  } catch (err) {
    console.error("Google sign-out failed:", err);
  }
});

els.createRoomBtn.addEventListener("click", async () => {
  const playerName = getValidatedName();
  if (!playerName || !currentUser) return;
  activePlayerName = playerName;
  await loadOrSyncUserProfile(currentUser, playerName);
  showLobbyStep("settings");
});

els.joinRoomBtn.addEventListener("click", async () => {
  const playerName = getValidatedName();
  if (!playerName || !currentUser) return;
  activePlayerName = playerName;
  await loadOrSyncUserProfile(currentUser, playerName);
  els.joinError.textContent = "";
  els.joinCodeInput.value = "";
  showLobbyStep("join");
  els.joinCodeInput.focus();
});

els.backFromJoinBtn.addEventListener("click", () => {
  els.joinError.textContent = "";
  showLobbyStep("login");
});

els.confirmJoinBtn.addEventListener("click", async () => {
  const playerName = activePlayerName || getValidatedName();
  if (!playerName || !currentUser) return;

  const normalizedCode = els.joinCodeInput.value.trim();
  if (!/^\d{4}$/.test(normalizedCode)) {
    els.joinError.textContent = "4桁の数字を入力してください。";
    els.joinCodeInput.focus();
    return;
  }

  try {
    const snap = await get(roomRef(normalizedCode));
    if (!snap.exists()) {
      els.joinError.textContent = `ルーム番号「${normalizedCode}」が見つかりません。`;
      return;
    }

    const targetRoom = normalizeRoom(snap.val(), normalizedCode);
    if (!targetRoom) {
      els.joinError.textContent = `ルーム番号「${normalizedCode}」が見つかりません。`;
      return;
    }

    if (targetRoom.started || targetRoom.gameState || targetRoom.activeGamePlayers.length > 0) {
      els.joinError.textContent = "このルームはゲーム中のため参加できません。";
      return;
    }

    const existingPlayer = targetRoom.players.find(
      (p) => (p.uid && p.uid === currentUser.uid) || p.name === playerName
    );
    let nextPlayers = targetRoom.players;

    if (!existingPlayer) {
      if (targetRoom.players.length >= targetRoom.maxPlayers) {
        els.joinError.textContent = `このルームは満員（${targetRoom.maxPlayers}人）です。`;
        return;
      }
      nextPlayers = [
        ...targetRoom.players,
        { uid: currentUser.uid, name: playerName, ready: false }
      ];
      await update(roomRef(normalizedCode), {
        players: nextPlayers,
        started: false
      });
    }

    const updatedRoom = {
      ...targetRoom,
      players: nextPlayers,
      started: false
    };

    activePlayerName = playerName;
    currentRoomCode = normalizedCode;
    els.joinError.textContent = "";
    attachRoomListener(normalizedCode);
    renderWaitingRoom(updatedRoom);
    showLobbyStep("waiting");
  } catch (err) {
    console.error("Failed to join room:", err);
    els.joinError.textContent = "通信エラーが発生しました。時間をおいて再度お試しください。";
  }
});

els.backFromSettingsBtn.addEventListener("click", () => {
  showLobbyStep("login");
});

els.nextToWaitingBtn.addEventListener("click", async () => {
  const playerName = getValidatedName() || activePlayerName;
  if (!playerName || !currentUser) return;

  const selectedRadio = document.querySelector('input[name="player-count"]:checked');
  const maxPlayers = selectedRadio ? Number(selectedRadio.value) : 3;

  try {
    const syncedName = await loadOrSyncUserProfile(currentUser, playerName);
    const allRoomsSnap = await get(ref(db, "rooms"));
    const existingRooms = allRoomsSnap.exists() ? allRoomsSnap.val() : {};
    const code = generateFourDigitCode(existingRooms);

    const newRoom = {
      code,
      maxPlayers,
      started: false,
      gameState: null,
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
    console.error("Failed to create room:", err);
    els.lobbyError.textContent = "ルーム作成に失敗しました。通信環境を確認してください。";
  }
});

els.toggleReadyBtn.addEventListener("click", async () => {
  if (!currentRoomCode || !activePlayerName || !currentUser) return;

  try {
    const snap = await get(roomRef(currentRoomCode));
    if (!snap.exists()) return;
    const room = normalizeRoom(snap.val(), currentRoomCode);
    if (!room || room.started || room.gameState || room.activeGamePlayers.length > 0) return;

    const nextPlayers = room.players.map((p) =>
      (p.uid && p.uid === currentUser.uid) || p.name === activePlayerName
        ? { ...p, uid: currentUser.uid, ready: !p.ready }
        : p
    );
    const nextRoom = { ...room, players: nextPlayers };
    const nextStarted = areAllPlayersReady(nextRoom);

    await update(roomRef(currentRoomCode), {
      players: nextPlayers,
      started: nextStarted
    });

    renderWaitingRoom({ ...nextRoom, started: nextStarted });
  } catch (err) {
    console.error("Failed to toggle ready:", err);
  }
});

els.exitWaitingBtn.addEventListener("click", () => {
  leaveCurrentRoom();
});

onAuthStateChanged(auth, async (user) => {
  currentUser = user || null;
  if (currentUser) {
    try {
      const syncedName = await loadOrSyncUserProfile(currentUser);
      updateAuthUi(currentUser, syncedName);
    } catch (err) {
      console.error("Failed to sync user profile:", err);
      updateAuthUi(currentUser);
    }
  } else {
    updateAuthUi(null);
    if (currentRoomCode) {
      await leaveCurrentRoom();
    }
  }
});

showLobbyStep("login");