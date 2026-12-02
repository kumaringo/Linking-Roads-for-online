import { mountGameScreen } from "./game.js";

const STORAGE_KEYS = {
  ROOMS: "game_rooms_v1"
};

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
  exitWaitingBtn: document.getElementById("exit-waiting-btn"),
  exitGameBtn: document.getElementById("exit-game-btn")
};

let currentRoomCode = null;
let activePlayerName = null;
let isInGame = false;
let gameStartTimerId = null;

function generateRandomPlayerName() {
  const num = String(Math.floor(100 + Math.random() * 900));
  return `Player_${num}`;
}

function loadRooms() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.ROOMS) || "{}");
  } catch {
    return {};
  }
}

function saveRooms(rooms) {
  localStorage.setItem(STORAGE_KEYS.ROOMS, JSON.stringify(rooms));
}

function generateFourDigitCode(existingRooms) {
  let code = "";
  let guard = 0;
  do {
    code = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    guard += 1;
  } while (existingRooms[code] && guard < 100);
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

function enterGameForEveryone(roomCode, room, playerName) {
  if (isInGame) return;
  isInGame = true;

  els.lobbyScreen.classList.remove("active");
  els.gameScreen.classList.add("active");

  const playerNames = room.players.map((p) => p.name);

  mountGameScreen({
    roomCode,
    playerName,
    maxPlayers: room.maxPlayers,
    players: playerNames,
    onExitToLobby: () => {
      const rooms = loadRooms();
      const target = rooms[roomCode];
      if (target) {
        target.started = false;
        target.gameState = null;
        target.players = target.players.map((p) => ({ ...p, ready: false }));
        saveRooms(rooms);
      }
      renderWaitingRoom(roomCode);
      showLobbyStep("waiting");
    }
  });
}

function renderWaitingRoom(roomCode) {
  const rooms = loadRooms();
  const room = rooms[roomCode];
  if (!room) {
    showLobbyStep("login");
    return;
  }

  const maxPlayers = Number(room.maxPlayers) || 0;
  const isFull = hasRequiredPlayerCount(room);

  els.waitingCode.textContent = room.code;
  els.waitingCapacity.textContent = `定員: ${maxPlayers}人（現在 ${room.players.length} / ${maxPlayers} 人）`;
  els.waitingPlayerList.innerHTML = "";

  const me = room.players.find((p) => p.name === activePlayerName);
  const myReady = Boolean(me && me.ready);

  els.toggleReadyBtn.disabled = !isFull;
  els.toggleReadyBtn.textContent = !isFull
    ? `定員待ち（${room.players.length}/${maxPlayers}人）`
    : myReady
      ? "開始済み（解除する）"
      : "開始";
  els.toggleReadyBtn.classList.toggle("ready-active", myReady);

  let readyCount = 0;
  room.players.forEach((player, idx) => {
    if (player.ready) readyCount += 1;

    const li = document.createElement("li");

    const nameSpan = document.createElement("span");
    nameSpan.textContent = `${idx + 1}. ${player.name}${idx === 0 ? "（ホスト）" : ""}`;

    const badge = document.createElement("span");
    badge.className = `ready-badge ${player.ready ? "ok" : "waiting"}`;
    badge.textContent = player.ready ? "開始OK" : "未押下";

    li.appendChild(nameSpan);
    li.appendChild(badge);
    els.waitingPlayerList.appendChild(li);
  });

  const allReady = areAllPlayersReady(room);
  if (!isFull) {
    els.waitingReadyStatus.textContent = `設定人数（${maxPlayers}人）が集まると開始を押せます（現在 ${room.players.length}/${maxPlayers}人）`;
  } else if (allReady) {
    els.waitingReadyStatus.textContent = `設定人数が揃い、全員が開始を押しました（${readyCount}/${maxPlayers}人）。ゲームを開始します...`;
  } else {
    els.waitingReadyStatus.textContent = `定員達成（${room.players.length}/${maxPlayers}人）/ 開始押下: ${readyCount}/${maxPlayers}人（全員が押すと開始）`;
  }

  if (!room.started && allReady) {
    room.started = true;
    saveRooms(rooms);
  } else if (room.started && !allReady) {
    room.started = false;
    saveRooms(rooms);
  }

  if (room.started && allReady && !isInGame) {
    if (gameStartTimerId) {
      clearTimeout(gameStartTimerId);
    }
    gameStartTimerId = setTimeout(() => {
      const latestRooms = loadRooms();
      const latestRoom = latestRooms[roomCode] || room;
      if (!areAllPlayersReady(latestRoom)) return;
      const currentName = activePlayerName || "Player";
      enterGameForEveryone(roomCode, latestRoom, currentName);
    }, 250);
  }
}

function leaveCurrentRoom() {
  if (gameStartTimerId) {
    clearTimeout(gameStartTimerId);
    gameStartTimerId = null;
  }

  if (currentRoomCode && activePlayerName) {
    const rooms = loadRooms();
    const room = rooms[currentRoomCode];
    if (room) {
      room.players = room.players
        .filter((p) => p.name !== activePlayerName)
        .map((p) => ({ ...p, ready: false }));
      if (room.players.length === 0) {
        delete rooms[currentRoomCode];
      } else {
        room.started = false;
      }
      saveRooms(rooms);
    }
  }
  currentRoomCode = null;
  activePlayerName = null;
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

els.confirmJoinBtn.addEventListener("click", () => {
  const playerName = activePlayerName || getValidatedName();
  if (!playerName) return;

  const normalizedCode = els.joinCodeInput.value.trim();
  if (!/^\d{4}$/.test(normalizedCode)) {
    els.joinError.textContent = "4桁の数字を入力してください。";
    els.joinCodeInput.focus();
    return;
  }

  const rooms = loadRooms();
  const targetRoom = rooms[normalizedCode];
  if (!targetRoom) {
    els.joinError.textContent = `ルーム番号「${normalizedCode}」が見つかりません。`;
    return;
  }

  const existingPlayer = targetRoom.players.find((p) => p.name === playerName);
  if (!existingPlayer) {
    if (targetRoom.players.length >= targetRoom.maxPlayers) {
      els.joinError.textContent = `このルームは満員（${targetRoom.maxPlayers}人）です。`;
      return;
    }
    targetRoom.players = targetRoom.players.map((p) => ({ ...p, ready: false }));
    targetRoom.players.push({ name: playerName, ready: false });
    targetRoom.started = false;
    saveRooms(rooms);
  }

  activePlayerName = playerName;
  currentRoomCode = normalizedCode;
  els.joinError.textContent = "";
  renderWaitingRoom(normalizedCode);
  showLobbyStep("waiting");
});

els.backFromSettingsBtn.addEventListener("click", () => {
  showLobbyStep("login");
});

els.nextToWaitingBtn.addEventListener("click", () => {
  const playerName = getValidatedName() || activePlayerName;
  if (!playerName) return;

  const selectedRadio = document.querySelector('input[name="player-count"]:checked');
  const maxPlayers = selectedRadio ? Number(selectedRadio.value) : 3;

  const rooms = loadRooms();
  const code = generateFourDigitCode(rooms);

  rooms[code] = {
    code,
    maxPlayers,
    started: false,
    gameState: null,
    players: [{ name: playerName, ready: false }],
    createdAt: Date.now()
  };
  saveRooms(rooms);

  activePlayerName = playerName;
  currentRoomCode = code;
  renderWaitingRoom(code);
  showLobbyStep("waiting");
});

els.toggleReadyBtn.addEventListener("click", () => {
  if (!currentRoomCode || !activePlayerName) return;
  const rooms = loadRooms();
  const room = rooms[currentRoomCode];
  if (!room || !hasRequiredPlayerCount(room)) return;

  room.players = room.players.map((p) =>
    p.name === activePlayerName ? { ...p, ready: !p.ready } : p
  );
  room.started = areAllPlayersReady(room);
  saveRooms(rooms);

  renderWaitingRoom(currentRoomCode);
});

window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEYS.ROOMS && currentRoomCode && !isInGame) {
    renderWaitingRoom(currentRoomCode);
  }
});

els.exitWaitingBtn.addEventListener("click", () => {
  leaveCurrentRoom();
});

els.exitGameBtn.addEventListener("click", () => {
  leaveCurrentRoom();
});

initLoginScreen();
