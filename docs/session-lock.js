import {
  get,
  onValue,
  ref,
  runTransaction,
  serverTimestamp,
  update
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

export const CONTROLLER_IDLE_MS = 0;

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
      lockReason,
      canTakeover: Boolean(currentUid && !isOwner)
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
    const tx = await runTransaction(sessionRef(uid), (curr) => {
      const prevState = curr?.state || "lobby";
      const prevRoomId = curr?.roomId || null;
      return {
        ...(curr || {}),
        activeSessionId: sessionId,
        state: requestedState || prevState,
        roomId: requestedRoomId !== undefined ? requestedRoomId : prevRoomId,
        updatedAt: now,
        serverUpdatedAt: serverTimestamp()
      };
    });

    const val = tx.snapshot?.val() || null;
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
      await update(sessionRef(currentUid), {
        state,
        roomId: roomId ?? null,
        updatedAt: Date.now(),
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
