import { ref, runTransaction } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

export const CONTROLLER_IDLE_MS = 3 * 60 * 1000;
export const AUTO_LOGOUT_IDLE_MS = 5 * 60 * 1000; // 全タブ5分無操作で自動ログアウト

const CHANNEL_NAME = "linking_roads_session_sync_v1";
const ACTIVITY_STORAGE_KEY = "linking_roads_last_activity_v1";
const LOCK_STORAGE_KEY = "linking_roads_active_tab_lock_v1";
const TAB_ID_STORAGE_KEY = "linking_roads_tab_id_v1";

export function createTabId() {
  try {
    const existing = sessionStorage.getItem(TAB_ID_STORAGE_KEY);
    if (existing) return existing;
  } catch (_) {}
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `tab_${crypto.randomUUID()}`
      : `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    sessionStorage.setItem(TAB_ID_STORAGE_KEY, id);
  } catch (_) {}
  return id;
}

export const createSessionId = createTabId;

export function isControllerStale(controller, now = Date.now(), idleMs = CONTROLLER_IDLE_MS) {
  if (!controller || !controller.tabId) return true;
  const lastAction = Number(controller.lastActionAt || 0);
  if (!lastAction) return true;
  return now - lastAction >= idleMs;
}

function readJsonStorage(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function writeJsonStorage(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}

export function createTabSessionCoordinator({ tabId, onLockStateChange, onIdleLogout }) {
  const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL_NAME) : null;
  let currentUid = "";
  let currentScreen = "auth";
  let currentLobbyStep = "login";
  let actionInFlight = false;
  let lastLockSnapshot = { locked: false, ownerTabId: "", reason: "" };

  function isOnLobbyRoot() {
    return currentScreen === "lobby" && currentLobbyStep === "login";
  }

  function getActiveLock() {
    const lock = readJsonStorage(LOCK_STORAGE_KEY);
    if (!lock || !lock.tabId) return null;
    if (currentUid && lock.uid && lock.uid !== currentUid) return null;
    if (Date.now() - Number(lock.updatedAt || 0) > AUTO_LOGOUT_IDLE_MS) return null;
    return lock;
  }

  function broadcast(type, payload = {}) {
    const msg = { type, tabId, uid: currentUid, at: Date.now(), ...payload };
    try {
      channel?.postMessage(msg);
    } catch (_) {}
  }

  function evaluateAndNotify() {
    const lock = getActiveLock();
    const locked = Boolean(lock && lock.tabId !== tabId && (lock.active || lock.screen !== "lobby" || lock.lobbyStep !== "login"));
    const next = {
      locked,
      ownerTabId: locked ? lock.tabId : "",
      reason: locked ? "別タブで操作中（またはロビー以外を表示中）のため、ログイン/ログアウト以外の操作をロックしています。" : ""
    };
    if (
      next.locked !== lastLockSnapshot.locked ||
      next.ownerTabId !== lastLockSnapshot.ownerTabId ||
      next.reason !== lastLockSnapshot.reason
    ) {
      lastLockSnapshot = next;
      onLockStateChange?.(next);
    }
    return next;
  }

  function touchActivity({ forceLock = false } = {}) {
    const now = Date.now();
    writeJsonStorage(ACTIVITY_STORAGE_KEY, { uid: currentUid, tabId, at: now });
    broadcast("ACTIVITY", { at: now });

    if (!currentUid) return;
    const shouldHoldLock = forceLock || actionInFlight || !isOnLobbyRoot();
    const existing = getActiveLock();
    if (shouldHoldLock) {
      writeJsonStorage(LOCK_STORAGE_KEY, {
        uid: currentUid,
        tabId,
        active: true,
        screen: currentScreen,
        lobbyStep: currentLobbyStep,
        updatedAt: now
      });
      broadcast("LOCK_UPDATE", { active: true, screen: currentScreen, lobbyStep: currentLobbyStep });
    } else if (existing && existing.tabId === tabId) {
      writeJsonStorage(LOCK_STORAGE_KEY, null);
      broadcast("LOCK_RELEASE");
    }
    evaluateAndNotify();
  }

  function setUser(uid) {
    currentUid = uid || "";
    if (!currentUid) {
      const existing = readJsonStorage(LOCK_STORAGE_KEY);
      if (existing && existing.tabId === tabId) {
        writeJsonStorage(LOCK_STORAGE_KEY, null);
        broadcast("LOCK_RELEASE");
      }
    }
    evaluateAndNotify();
  }

  function setLocation(screenName, lobbyStep = "login") {
    currentScreen = screenName || "auth";
    currentLobbyStep = lobbyStep || "login";
    touchActivity({ forceLock: !isOnLobbyRoot() });
  }

  async function runExclusive(fn) {
    actionInFlight = true;
    touchActivity({ forceLock: true });
    try {
      return await fn();
    } finally {
      actionInFlight = false;
      touchActivity({ forceLock: !isOnLobbyRoot() });
    }
  }

  function releaseOwnLock() {
    actionInFlight = false;
    const existing = readJsonStorage(LOCK_STORAGE_KEY);
    if (existing && existing.tabId === tabId) {
      writeJsonStorage(LOCK_STORAGE_KEY, null);
      broadcast("LOCK_RELEASE");
    }
    evaluateAndNotify();
  }

  function checkIdleTimeout() {
    if (!currentUid) return;
    const activity = readJsonStorage(ACTIVITY_STORAGE_KEY);
    const lastAt = Number(activity?.at || 0);
    if (!lastAt) {
      writeJsonStorage(ACTIVITY_STORAGE_KEY, { uid: currentUid, tabId, at: Date.now() });
      return;
    }
    if (Date.now() - lastAt >= AUTO_LOGOUT_IDLE_MS) {
      releaseOwnLock();
      broadcast("FORCE_LOGOUT");
      onIdleLogout?.();
    }
  }

  const onStorage = (e) => {
    if (e.key === LOCK_STORAGE_KEY) evaluateAndNotify();
  };
  const onMessage = (e) => {
    const data = e.data;
    if (!data || data.tabId === tabId) return;
    if (data.type === "FORCE_LOGOUT" && currentUid) {
      releaseOwnLock();
      onIdleLogout?.();
      return;
    }
    evaluateAndNotify();
  };
  const onActivityDom = () => touchActivity({ forceLock: actionInFlight || !isOnLobbyRoot() });
  const onPageHide = () => releaseOwnLock();

  window.addEventListener("storage", onStorage);
  channel?.addEventListener("message", onMessage);
  ["pointerdown", "keydown", "touchstart"].forEach((ev) =>
    window.addEventListener(ev, onActivityDom, { passive: true })
  );
  window.addEventListener("pagehide", onPageHide);

  const idleTimerId = setInterval(checkIdleTimeout, 5000);

  return {
    tabId,
    setUser,
    setLocation,
    touchActivity,
    runExclusive,
    releaseOwnLock,
    isLockedByOtherTab: () => evaluateAndNotify().locked,
    getLockState: () => evaluateAndNotify(),
    destroy() {
      clearInterval(idleTimerId);
      releaseOwnLock();
      window.removeEventListener("storage", onStorage);
      channel?.removeEventListener("message", onMessage);
      ["pointerdown", "keydown", "touchstart"].forEach((ev) =>
        window.removeEventListener(ev, onActivityDom)
      );
      window.removeEventListener("pagehide", onPageHide);
      channel?.close();
    }
  };
}

export async function claimRoomController(db, roomCode, uid, tabId, { forceTakeover = false } = {}) {
  if (!db || !roomCode || !uid || !tabId) return { ok: false, reason: "INVALID_ARGS" };
  const now = Date.now();
  const ctrlRef = ref(db, `rooms/${roomCode}/controller`);
  const tx = await runTransaction(ctrlRef, (curr) => {
    const stale = isControllerStale(curr, now, CONTROLLER_IDLE_MS);
    const sameOwner = curr && curr.uid === uid && curr.tabId === tabId;
    if (!curr || sameOwner || stale || forceTakeover) {
      return { uid, tabId, lastActionAt: now };
    }
    return curr;
  });
  const finalCtrl = tx.snapshot?.val() || null;
  return { ok: Boolean(tx.committed && finalCtrl?.tabId === tabId), controller: finalCtrl };
}