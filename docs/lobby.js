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

const els = {
  lobbyScreen: document.getElementById("lobby-screen"),
  gameScreen: document.getElementById("game-screen"),

  stepLogin: document.getElementById("step-login"),
  stepJoin: document.getElementById("step-join-room"),
  stepSettings: document.getElementById("step-room-settings"),
  stepWaiting: document.getElementById("step-waiting-room"),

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

let currentRoomCode = null;
let activePlayerName = null;
let isInGame = false;
let gameStartTimerId = null;
let unsubscribeRoom = null;

function generateRandomPlayerName() {
  const num = String(Math.floor(100 + Math.random() * 900));
  return `Player_${num}`;
}

function roomRef(code) {
  return ref(db, `rooms/${code}`);
}

function normalizePlayersList(rawPlayers) {
  if (!rawPlayers) return [];
  const arr = Array.isArray(rawPlayers) ? rawPlayers : Object.values(rawPlayers);
  return arr
    .filter((p) => p && typeof p.name === "string")
    .map((p) => ({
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

function getValidatedName() {
  let name = els.nameInput.value.trim();
  if (!name) {
    name = generateRandomPlayerName();
    els.nameInput.value = name;
  }
  els.lobbyError.textContent = "";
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
  if (!hasRequiredPlayerCount(room)) {
    return false;
  }
  return room.players.every((p) => Boolean(p.ready));
}

async function enterGameForEveryone(roomCode, room, playerName) {
  if (isInGame) return;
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

  const me = room.players.find((p) => p.name === activePlayerName);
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
    if (gameStartTimerId) {
      clearTimeout(gameStartTimerId);
    }
    gameStartTimerId = setTimeout(async () => {
      try {
        const snap = await get(roomRef(roomCode));
        if (!snap.exists()) return;
        const latestRoom = normalizeRoom(snap.val(), roomCode);
        if (!latestRoom || !areAllPlayersReady(latestRoom) || isInGame) return;
        if (latestRoom.started || latestRoom.activeGamePlayers.length > 0) return;
        const currentName = activePlayerName || "Player";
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

  currentRoomCode = null;
  activePlayerName = null;
  isInGame = false;
  detachRoomListener();

  if (targetCode && targetName) {
    try {
      const snap = await get(roomRef(targetCode));
      if (snap.exists()) {
        const room = normalizeRoom(snap.val(), targetCode);
        if (room) {
          const nextPlayers = room.players
            .filter((p) => p.name !== targetName)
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

  els.nameInput.value = generateRandomPlayerName();
  showLobbyStep("login");
}

function initLoginScreen() {
  els.nameInput.value = generateRandomPlayerName();
  els.cacheStatus.textContent = "ランダムな仮名を自動入力しました（変更も可能です）。";
}

els.createRoomBtn.addEventListener("click", () => {
  const playerName = getValidatedName();
  if (!playerName) return;
  activePlayerName = playerName;
  showLobbyStep("settings");
});

els.joinRoomBtn.addEventListener("click", () => {
  const playerName = getValidatedName();
  if (!playerName) return;
  activePlayerName = playerName;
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
  if (!playerName) return;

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

    const existingPlayer = targetRoom.players.find((p) => p.name === playerName);
    let nextPlayers = targetRoom.players;

    if (!existingPlayer) {
      if (targetRoom.players.length >= targetRoom.maxPlayers) {
        els.joinError.textContent = `このルームは満員（${targetRoom.maxPlayers}人）です。`;
        return;
      }
      nextPlayers = [
        ...targetRoom.players,
        { name: playerName, ready: false }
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
  if (!playerName) return;

  const selectedRadio = document.querySelector('input[name="player-count"]:checked');
  const maxPlayers = selectedRadio ? Number(selectedRadio.value) : 3;

  try {
    const allRoomsSnap = await get(ref(db, "rooms"));
    const existingRooms = allRoomsSnap.exists() ? allRoomsSnap.val() : {};
    const code = generateFourDigitCode(existingRooms);

    const newRoom = {
      code,
      maxPlayers,
      started: false,
      gameState: null,
      activeGamePlayers: [],
      players: [{ name: playerName, ready: false }],
      createdAt: Date.now()
    };

    await set(roomRef(code), newRoom);

    activePlayerName = playerName;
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
  if (!currentRoomCode || !activePlayerName) return;

  try {
    const snap = await get(roomRef(currentRoomCode));
    if (!snap.exists()) return;
    const room = normalizeRoom(snap.val(), currentRoomCode);
    if (!room || room.started || room.gameState || room.activeGamePlayers.length > 0) return;

    const nextPlayers = room.players.map((p) =>
      p.name === activePlayerName ? { ...p, ready: !p.ready } : p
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

initLoginScreen();