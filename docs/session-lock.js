import {
  get,
  onValue,
  ref,
  runTransaction,
  serverTimestamp,
  update
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

export const CONTROLLER_IDLE_MS = 0;
export const SESSION_HEARTBEAT_MS = 5000;
export const SESSION_EXPIRE_MS = 300000; // 5分：放置タブの失効ライン
export const SESSION_WARN_MS = 270000;   // 4分30秒：残り30秒カウントダウン通知開始
export const PROTECTED_LOCK_STATES = new Set(["creating", "joining", "waiting", "playing"]);

const TAB_ID_KEY = "lr_active_tab_id_v1";

export function createSessionId() {
  try {
    const existing = sessionStorage.getItem(TAB_ID_KEY);
    if (existing) return existing;
  } catch (_) {}
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `tab_${crypto.randomUUID()}`
      : `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    sessionStorage.setItem(TAB_ID_KEY, id);
  } catch (_) {}
  return id;
}

export const createTabId = createSessionId;

export function isControllerStale() {
  return false;
}

export function isSessionExpired(remote, expireMs = SESSION_EXPIRE_MS) {
  if (!remote || !remote.activeSessionId) return true;
  const st = String(remote.state || "").toLowerCase();
  const isProtected = PROTECTED_LOCK_STATES.has(st) || Boolean(remote.roomId);
  if (!isProtected) return false;
  const lastSeen = Number(remote.heartbeatAt || remote.updatedAt || 0);
  if (!lastSeen) return false;
  return Date.now() - lastSeen >= expireMs;
}

export function isRemoteSessionProtected(remote, mySessionId, expireMs = SESSION_EXPIRE_MS) {
  if (!remote || !remote.activeSessionId) return false;
  if (remote.activeSessionId === mySessionId) return false;
  if (isSessionExpired(remote, expireMs)) return false;
  const st = String(remote.state || "").toLowerCase();
  if (PROTECTED_LOCK_STATES.has(st)) return true;
  if (remote.roomId) return true;
  return false;
}

export function formatWaitDuration(ms) {
  const sec = Math.ceil(ms / 1000);
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60}分`;
  return `${sec}秒`;
}

export function getSessionLockMessage(mode = "default") {
  const waitText = formatWaitDuration(SESSION_EXPIRE_MS);
  if (mode === "in-game-wait") {
    return {
      title: "別タブでゲーム中です",
      desc: `現在、別のタブでゲームが進行中のためログインできません。そちらのゲームを終了するか、${waitText}程度待ってから下の「再読み込み」ボタンをクリックしてください。`
    };
  }
  if (mode === "expired-tab") {
    return {
      title: "このタブは操作権を失いました",
      desc: `一定時間（${waitText}）応答がなかったためセッションが無効化されました。復帰するには下の「再読み込み」ボタンをクリックしてください。`
    };
  }
  return {
    title: "セッションがロックされています",
    desc: "別の端末・タブでログインされたため、この端末の操作はすべて停止しています。"
  };
}

export function createSessionManager({
  db,
  sessionId = createSessionId(),
  onLock,
  onUnlock,
  onStateChange
} = {}) {
  let currentUid = "";
  let latestSession = null;
  let locked = false;
  let lockReason = "";
  let unsubSession = null;
  let channel = null;

  const sessionRef = (uid) => ref(db, `sessions/${uid}`);

  function getSnapshot() {
    const activeSessionId = latestSession?.activeSessionId || null;
    const isOwner = Boolean(currentUid && activeSessionId === sessionId);
    return {
      uid: currentUid,
      sessionId,
      activeSessionId,
      state: latestSession?.state || "lobby",
      roomId: latestSession?.roomId || null,
      isOwner,
      locked,
      lockReason
    };
  }

  function emitChange() {
    onStateChange?.(getSnapshot());
  }

  function closeChannel() {
    if (channel) {
      try { channel.close(); } catch (_) {}
      channel = null;
    }
  }

  function engageLock(reason) {
    if (!locked || lockReason !== reason) {
      locked = true;
      lockReason = reason;
      onLock?.(reason, getSnapshot());
    }
    emitChange();
  }

  function releaseLock() {
    if (locked) {
      locked = false;
      lockReason = "";
      onUnlock?.(getSnapshot());
    }
    emitChange();
  }

  function broadcastActive(uid) {
    if (!uid || typeof BroadcastChannel === "undefined") return;
    try {
      const ch = channel || new BroadcastChannel(`lr_tab_lock_${uid}`);
      channel = ch;
      ch.postMessage({ type: "TAB_ACTIVE", activeSessionId: sessionId, at: Date.now() });
    } catch (_) {}
  }

  function setupBroadcastChannel(uid) {
    closeChannel();
    if (!uid || typeof BroadcastChannel === "undefined") return;
    channel = new BroadcastChannel(`lr_tab_lock_${uid}`);
    channel.onmessage = (ev) => {
      const msg = ev?.data;
      if (msg?.type === "TAB_ACTIVE" && msg.activeSessionId && msg.activeSessionId !== sessionId) {
        latestSession = {
          ...(latestSession || {}),
          activeSessionId: msg.activeSessionId
        };
        engageLock("taken_over_by_other_session");
      }
    };
  }

  function bindUser(uid) {
    if (unsubSession) {
      unsubSession();
      unsubSession = null;
    }
    closeChannel();

    currentUid = uid || "";
    latestSession = null;
    locked = false;
    lockReason = "";

    if (!db || !currentUid) {
      emitChange();
      return;
    }

    setupBroadcastChannel(currentUid);

    unsubSession = onValue(sessionRef(currentUid), (snap) => {
      latestSession = snap.exists() ? snap.val() : null;
      const ownerId = latestSession?.activeSessionId || null;

      if (ownerId && ownerId !== sessionId) {
        engageLock("taken_over_by_other_session");
        return;
      }

      if (ownerId === sessionId) {
        releaseLock();
        return;
      }

      emitChange();
    });
  }

  async function claimSession({ uid = currentUid, requestedState = "lobby", requestedRoomId = null } = {}) {
    if (!db || !uid) return { ok: false, reason: "NO_UID" };
    if (currentUid !== uid) bindUser(uid);

    const now = Date.now();
    let blocked = false;
    const tx = await runTransaction(sessionRef(uid), (curr) => {
      if (isRemoteSessionProtected(curr, sessionId, SESSION_EXPIRE_MS)) {
        blocked = true;
        return;
      }
      const prevState = curr?.state || "lobby";
      const prevRoomId = curr?.roomId || null;
      return {
        ...(curr || {}),
        activeSessionId: sessionId,
        state: requestedState || prevState,
        roomId: requestedRoomId !== undefined ? requestedRoomId : prevRoomId,
        heartbeatAt: now,
        updatedAt: now,
        serverUpdatedAt: serverTimestamp()
      };
    });

    const val = tx.snapshot?.val() || null;
    if (blocked) {
      engageLock("blocked_by_active_session");
      return { ok: false, reason: "BLOCKED_BY_ACTIVE_SESSION", session: val };
    }
    const ok = Boolean(tx.committed && val?.activeSessionId === sessionId);
    if (ok) {
      latestSession = val;
      releaseLock();
      broadcastActive(uid);
    }
    return {
      ok,
      reason: ok ? "TAKEN_OVER" : "FAILED",
      session: val
    };
  }

  async function setState(state, roomId = null) {
    if (!db || !currentUid || locked || latestSession?.activeSessionId !== sessionId) return false;
    try {
      const now = Date.now();
      await update(sessionRef(currentUid), {
        state,
        roomId: roomId ?? null,
        heartbeatAt: now,
        updatedAt: now,
        serverUpdatedAt: serverTimestamp()
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  function canWrite() {
    if (!currentUid || locked) return false;
    return latestSession?.activeSessionId === sessionId;
  }

  return {
    sessionId,
    bindUser,
    claimSession,
    setState,
    canWrite,
    getSnapshot,
    engageLock,
    releaseLock,
    async getRemoteSession(uid = currentUid) {
      if (!db || !uid) return null;
      const snap = await get(sessionRef(uid));
      return snap.exists() ? snap.val() : null;
    },
    destroy() {
      closeChannel();
      if (unsubSession) {
        unsubSession();
        unsubSession = null;
      }
    }
  };
}

export async function claimRoomController(db, roomCode, uid, sessionId) {
  if (!db || !roomCode || !uid || !sessionId) return { ok: false };
  const ctrlRef = ref(db, `rooms/${roomCode}/controller`);
  const now = Date.now();
  const tx = await runTransaction(ctrlRef, () => ({
    uid,
    sessionId,
    lastActionAt: now
  }));
  return { ok: Boolean(tx.committed), controller: tx.snapshot?.val() || null };
}
