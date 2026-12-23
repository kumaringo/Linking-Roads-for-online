import {
  get,
  onDisconnect,
  onValue,
  ref,
  runTransaction,
  serverTimestamp,
  update
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

export const HEARTBEAT_INTERVAL_MS = 12 * 1000; // 10〜15秒間隔
export const SESSION_TIMEOUT_MS = 45 * 1000;    // 45秒タイムアウト
export const CONTROLLER_IDLE_MS = 45 * 1000;

const SESSION_ID_KEY = "lr_active_session_id_v2";

export function createSessionId() {
  try {
    const existing = sessionStorage.getItem(SESSION_ID_KEY);
    if (existing) return existing;
  } catch (_) {}
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `sess_${crypto.randomUUID()}`
      : `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    sessionStorage.setItem(SESSION_ID_KEY, id);
  } catch (_) {}
  return id;
}

// 既存呼び出し互換用エイリアス
export const createTabId = createSessionId;

export function createServerClock(db) {
  let offsetMs = 0;
  let unsub = null;
  try {
    unsub = onValue(ref(db, ".info/serverTimeOffset"), (snap) => {
      offsetMs = Number(snap.val() || 0);
    });
  } catch (_) {}
  return {
    now: () => Date.now() + offsetMs,
    getOffset: () => offsetMs,
    destroy: () => {
      if (unsub) {
        unsub();
        unsub = null;
      }
    }
  };
}

export function isSessionActive(session, nowServer) {
  if (!session || !session.activeSessionId) return false;
  if (session.online === false) return false;
  const last = Number(session.lastHeartbeat || 0);
  if (!last) return false;
  return nowServer - last <= SESSION_TIMEOUT_MS;
}

export function isControllerStale(controller, now = Date.now(), idleMs = CONTROLLER_IDLE_MS) {
  if (!controller || !controller.sessionId) return true;
  const last = Number(controller.lastActionAt || 0);
  if (!last) return true;
  return now - last > idleMs;
}

export function createSessionManager({
  db,
  sessionId = createSessionId(),
  onLock,
  onUnlock,
  onStateChange
}) {
  const clock = createServerClock(db);
  let currentUid = "";
  let latestSession = null;
  let locked = false;
  let lockReason = "";
  let unsubSession = null;
  let heartbeatTimer = null;
  let watchdogTimer = null;
  let disconnectRef = null;
  let channel = null;

  const sessionRef = (uid) => ref(db, `sessions/${uid}`);

  function getSnapshot() {
    const nowServer = clock.now();
    const active = isSessionActive(latestSession, nowServer);
    const isOwner = Boolean(currentUid && latestSession?.activeSessionId === sessionId);
    const state = latestSession?.state || "lobby";
    const roomId = latestSession?.roomId || null;
    const canTakeover = Boolean(currentUid && !isOwner && (state === "lobby" || !active));

    return {
      uid: currentUid,
      sessionId,
      activeSessionId: latestSession?.activeSessionId || null,
      state,
      roomId,
      online: Boolean(latestSession?.online),
      lastHeartbeat: Number(latestSession?.lastHeartbeat || 0),
      isOwner,
      active,
      locked,
      lockReason,
      canTakeover
    };
  }

  function emitChange() {
    onStateChange?.(getSnapshot());
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function stopWatchdog() {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function cancelDisconnect() {
    if (disconnectRef) {
      try { void disconnectRef.cancel(); } catch (_) {}
      disconnectRef = null;
    }
  }

  function closeChannel() {
    if (channel) {
      try { channel.close(); } catch (_) {}
      channel = null;
    }
  }

  // 旧タブの即時自己ロック（UI遮断・書き込み停止・ハートビート停止）
  function engageSelfLock(reason) {
    stopHeartbeat();
    stopWatchdog();
    cancelDisconnect();
    if (!locked || lockReason !== reason) {
      locked = true;
      lockReason = reason;
      onLock?.(reason, getSnapshot());
    }
    emitChange();
  }

  function releaseSelfLock() {
    if (locked) {
      locked = false;
      lockReason = "";
      onUnlock?.(getSnapshot());
    }
    emitChange();
  }

  function resetWatchdog() {
    stopWatchdog();
    if (!currentUid || locked) return;
    watchdogTimer = setTimeout(() => {
      // ハートビート途絶が45秒続いた場合は自己ロック
      engageSelfLock("heartbeat_timeout");
    }, SESSION_TIMEOUT_MS);
  }

  function bindDisconnect(uid) {
    cancelDisconnect();
    if (!uid || locked) return;
    // onDisconnect は online: false のみ（activeSessionId や state は丸ごと消さない）
    disconnectRef = onDisconnect(sessionRef(uid));
    void disconnectRef.update({ online: false });
  }

  function startHeartbeat(uid) {
    stopHeartbeat();
    heartbeatTimer = setInterval(async () => {
      if (!uid || locked) return;
      if (latestSession?.activeSessionId !== sessionId) {
        engageSelfLock("session_mismatch");
        return;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const nowServer = clock.now();
      try {
        await update(sessionRef(uid), {
          online: true,
          lastHeartbeat: nowServer,
          updatedAt: serverTimestamp()
        });
        resetWatchdog();
      } catch (_) {
        // 書き込み失敗（ルール拒否・オフライン）時はそのままウォッチドッグでロック
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  function setupBroadcastChannel(uid) {
    closeChannel();
    if (!uid || typeof BroadcastChannel === "undefined") return;
    channel = new BroadcastChannel(`lr_session_${uid}`);
    channel.onmessage = (ev) => {
      const msg = ev?.data;
      if (msg?.type === "SESSION_CLAIMED" && msg.activeSessionId !== sessionId) {
        if (latestSession) {
          latestSession = { ...latestSession, activeSessionId: msg.activeSessionId };
        }
        engageSelfLock("taken_over_by_new_tab");
      }
    };
  }

  function bindUser(uid) {
    if (unsubSession) {
      unsubSession();
      unsubSession = null;
    }
    stopHeartbeat();
    stopWatchdog();
    cancelDisconnect();
    closeChannel();

    currentUid = uid || "";
    latestSession = null;
    locked = false;
    lockReason = "";

    if (!currentUid) {
      emitChange();
      return;
    }

    setupBroadcastChannel(currentUid);

    unsubSession = onValue(sessionRef(currentUid), (snap) => {
      latestSession = snap.exists() ? snap.val() : null;
      const ownerId = latestSession?.activeSessionId || null;

      if (ownerId && ownerId !== sessionId) {
        const nowServer = clock.now();
        if (isSessionActive(latestSession, nowServer) || locked) {
          engageSelfLock("session_mismatch");
        } else {
          // 期限切れの場合はロックは維持しつつ奪取可能状態へ
          stopHeartbeat();
          stopWatchdog();
          cancelDisconnect();
          locked = true;
          lockReason = "expired_other_tab";
          emitChange();
        }
        return;
      }

      if (ownerId === sessionId) {
        releaseSelfLock();
        bindDisconnect(currentUid);
        startHeartbeat(currentUid);
        resetWatchdog();
        return;
      }

      emitChange();
    });
  }

  /**
   * runTransaction による奪取・ログイン判定
   * - lobby: 新タブのログインを許可し activeSessionId を上書きして旧タブをロック
   * - waiting / playing / result: 45秒以内なら拒否、45秒経過後なら奪取許可
   * - 同一タブ再読み込み（F5）: sessionId 一致のため自己ロックせずに継続
   */
  async function claimSession({ uid = currentUid, requestedState = "lobby", requestedRoomId = null } = {}) {
    if (!uid) return { ok: false, reason: "NO_UID" };
    if (currentUid !== uid) bindUser(uid);

    let outcome = "REJECTED";
    let previousState = "lobby";
    let previousRoomId = null;

    const tx = await runTransaction(sessionRef(uid), (curr) => {
      const nowServer = clock.now();
      if (!curr || !curr.activeSessionId) {
        outcome = "NEW_SESSION";
        return {
          activeSessionId: sessionId,
          state: requestedState,
          roomId: requestedRoomId,
          online: true,
          lastHeartbeat: nowServer,
          updatedAt: serverTimestamp()
        };
      }

      previousState = curr.state || "lobby";
      previousRoomId = curr.roomId || null;

      // 1. 同一タブ（F5再読み込み含む）
      if (curr.activeSessionId === sessionId) {
        outcome = "SAME_TAB_RESUME";
        return {
          ...curr,
          online: true,
          lastHeartbeat: nowServer,
          updatedAt: serverTimestamp()
        };
      }

      const active = isSessionActive(curr, nowServer);

      // 2. ロビーなら新タブが上書きして旧タブをロック
      if (previousState === "lobby") {
        outcome = "TAKEOVER_LOBBY";
        return {
          ...curr,
          activeSessionId: sessionId,
          state: requestedState,
          roomId: requestedRoomId,
          online: true,
          lastHeartbeat: nowServer,
          updatedAt: serverTimestamp()
        };
      }

      // 3. waiting / playing / result で 45秒以内なら別タブを拒否
      if (active) {
        outcome = "LOCKED_IN_MATCH";
        return; // abort
      }

      // 4. 45秒経過で期限切れ → 奪取を許可（元部屋情報は previousRoomId に保持）
      outcome = "TAKEOVER_EXPIRED";
      return {
        ...curr,
        activeSessionId: sessionId,
        state: previousState,
        roomId: previousRoomId,
        online: true,
        lastHeartbeat: nowServer,
        updatedAt: serverTimestamp()
      };
    });

    const val = tx.snapshot?.val() || null;
    const ok = Boolean(tx.committed && val?.activeSessionId === sessionId);

    if (ok) {
      latestSession = val;
      releaseSelfLock();
      bindDisconnect(uid);
      startHeartbeat(uid);
      resetWatchdog();
      try {
        channel?.postMessage({ type: "SESSION_CLAIMED", activeSessionId: sessionId });
      } catch (_) {}
    } else if (outcome === "LOCKED_IN_MATCH") {
      engageSelfLock("locked_in_match");
    }

    return {
      ok,
      reason: outcome,
      session: val,
      previousState,
      previousRoomId
    };
  }

  async function setState(state, roomId = null) {
    if (!currentUid || locked || latestSession?.activeSessionId !== sessionId) return false;
    const nowServer = clock.now();
    try {
      await update(sessionRef(currentUid), {
        state,
        roomId: roomId ?? null,
        online: true,
        lastHeartbeat: nowServer,
        updatedAt: serverTimestamp()
      });
      resetWatchdog();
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
    clock,
    bindUser,
    claimSession,
    setState,
    canWrite,
    getSnapshot,
    engageSelfLock,
    destroy() {
      stopHeartbeat();
      stopWatchdog();
      cancelDisconnect();
      closeChannel();
      clock.destroy();
      if (unsubSession) {
        unsubSession();
        unsubSession = null;
      }
    }
  };
}

export async function claimRoomController(db, roomCode, uid, sessionId, { forceTakeover = false } = {}) {
  if (!db || !roomCode || !uid || !sessionId) return { ok: false };
  const now = Date.now();
  const ctrlRef = ref(db, `rooms/${roomCode}/controller`);
  const tx = await runTransaction(ctrlRef, (curr) => {
    const stale = isControllerStale(curr, now, CONTROLLER_IDLE_MS);
    const sameOwner = curr && curr.uid === uid && curr.sessionId === sessionId;
    if (!curr || sameOwner || stale || forceTakeover) {
      return { uid, sessionId, lastActionAt: now };
    }
    return curr;
  });
  const finalCtrl = tx.snapshot?.val() || null;
  return { ok: Boolean(tx.committed && finalCtrl?.sessionId === sessionId), controller: finalCtrl };
}
