import {
  get,
  onValue,
  ref,
  runTransaction,
  update
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

export const CONTROLLER_IDLE_MS = 3 * 60 * 1000;
export const AUTO_LOGOUT_IDLE_MS = 5 * 60 * 1000; // 自端末5分無操作で解除＆ログアウト
export const SESSION_TTL_MS = 90 * 1000; // 電源落ち復旧用リース期限
export const SESSION_HEARTBEAT_MS = 25 * 1000;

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

export function isSessionLeaseExpired(lease, now = Date.now()) {
  if (!lease || !lease.sessionId) return true;
  const expiresAt = Number(lease.expiresAt || 0);
  if (!expiresAt) return true;
  return expiresAt < now;
}

export function createRemoteSessionCoordinator({
  db,
  tabId,
  ttlMs = SESSION_TTL_MS,
  heartbeatMs = SESSION_HEARTBEAT_MS,
  idleTimeoutMs = AUTO_LOGOUT_IDLE_MS,
  onStateChange,
  onAutoNavigate,
  onIdleLogout,
  confirmTakeover
}) {
  let currentUid = "";
  let currentRoute = "auth";
  let currentRoomCode = null;
  let latestLease = null;
  let unsubLease = null;
  let heartbeatId = null;
  let idleTimerId = null;
  let lastActivityAt = Date.now();
  let isSyncing = false;
  let isSigningOut = false;
  let lastNavigatedKey = "";
  let lastSnapshotKey = "";

  const deviceLabel = (() => {
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    if (/iPhone|iPad|iPod/i.test(ua)) return "iOS";
    if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
    if (/Android/i.test(ua)) return "Android";
    if (/Windows/i.test(ua)) return "Windows";
    return "Browser";
  })();

  function leaseRef(uid) {
    return ref(db, `userSessions/${uid}`);
  }

  function computeSnapshot() {
    if (!currentUid) {
      return {
        locked: false,
        canOperate: false,
        canTakeover: false,
        reason: "signed_out",
        ownerSessionId: "",
        ownerDevice: "",
        route: "auth",
        roomCode: null,
        epoch: 0,
        lease: null,
        isSyncing
      };
    }
    if (!latestLease || !latestLease.sessionId) {
      return {
        locked: false,
        canOperate: !isSyncing,
        canTakeover: false,
        reason: isSyncing ? "syncing" : "unclaimed",
        ownerSessionId: "",
        ownerDevice: "",
        route: currentRoute,
        roomCode: currentRoomCode,
        epoch: 0,
        lease: null,
        isSyncing
      };
    }
    const isOwner = latestLease.sessionId === tabId;
    const expired = isSessionLeaseExpired(latestLease);
    const locked = !isOwner && !expired;
    return {
      locked,
      canOperate: isOwner && !isSyncing,
      canTakeover: !isOwner,
      reason: isOwner ? (isSyncing ? "syncing" : "owner") : expired ? "expired" : "locked_by_other",
      ownerSessionId: latestLease.sessionId,
      ownerDevice: latestLease.deviceLabel || "他端末",
      route: latestLease.route || "lobby",
      roomCode: latestLease.roomCode || null,
      epoch: Number(latestLease.epoch || 0),
      lease: latestLease,
      isSyncing
    };
  }

  function emitSnapshot() {
    const snap = computeSnapshot();
    const key = JSON.stringify({
      uid: currentUid,
      locked: snap.locked,
      canOperate: snap.canOperate,
      canTakeover: snap.canTakeover,
      reason: snap.reason,
      ownerSessionId: snap.ownerSessionId,
      route: snap.route,
      roomCode: snap.roomCode,
      epoch: snap.epoch,
      isSyncing: snap.isSyncing
    });
    if (key !== lastSnapshotKey) {
      lastSnapshotKey = key;
      onStateChange?.(snap);
    }
    return snap;
  }

  function clearTimers() {
    if (heartbeatId) {
      clearInterval(heartbeatId);
      heartbeatId = null;
    }
    if (idleTimerId) {
      clearTimeout(idleTimerId);
      idleTimerId = null;
    }
  }

  async function releaseOwnLease(uid = currentUid) {
    if (!uid) return;
    try {
      await runTransaction(leaseRef(uid), (curr) => {
        if (!curr) return null;
        if (curr.sessionId === tabId) return null;
        return curr;
      });
    } catch (_) {}
  }

  async function triggerIdleLogout() {
    if (!currentUid || isSigningOut) return;
    isSigningOut = true;
    clearTimers();
    const uid = currentUid;
    await releaseOwnLease(uid);
    try {
      await onIdleLogout?.();
    } finally {
      isSigningOut = false;
      latestLease = null;
      emitSnapshot();
    }
  }

  function scheduleIdleLogout() {
    if (idleTimerId) {
      clearTimeout(idleTimerId);
      idleTimerId = null;
    }
    if (!currentUid || isSigningOut) return;
    const remaining = idleTimeoutMs - (Date.now() - lastActivityAt);
    if (remaining <= 0) {
      void triggerIdleLogout();
      return;
    }
    idleTimerId = setTimeout(() => {
      void triggerIdleLogout();
    }, remaining);
  }

  function startHeartbeat() {
    if (heartbeatId) clearInterval(heartbeatId);
    heartbeatId = setInterval(async () => {
      if (!currentUid || isSigningOut) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (Date.now() - lastActivityAt >= idleTimeoutMs) {
        await triggerIdleLogout();
        return;
      }
      const now = Date.now();
      try {
        await runTransaction(leaseRef(currentUid), (curr) => {
          if (!curr || curr.sessionId !== tabId) return curr;
          return {
            ...curr,
            updatedAt: now,
            expiresAt: now + ttlMs
          };
        });
      } catch (_) {}
    }, heartbeatMs);
  }

  async function touchActivity({ route, roomCode } = {}) {
    lastActivityAt = Date.now();
    if (route) currentRoute = route;
    if (roomCode !== undefined) currentRoomCode = roomCode;
    scheduleIdleLogout();

    if (!currentUid || isSigningOut) return;
    if (!latestLease || latestLease.sessionId !== tabId) return;

    const now = Date.now();
    try {
      await update(leaseRef(currentUid), {
        route: currentRoute,
        roomCode: currentRoomCode ?? null,
        updatedAt: now,
        expiresAt: now + ttlMs
      });
    } catch (_) {}
  }

  async function claimOrTakeover({ force = false, route, roomCode } = {}) {
    if (!currentUid) return { ok: false, reason: "signed_out" };
    const targetRoute = route || currentRoute || "lobby";
    const targetRoomCode = roomCode !== undefined ? roomCode : currentRoomCode ?? null;

    let existing = latestLease;
    try {
      const snap = await get(leaseRef(currentUid));
      if (snap.exists()) existing = snap.val();
    } catch (_) {}

    const now = Date.now();
    const isOwner = existing && existing.sessionId === tabId;
    const expired = isSessionLeaseExpired(existing, now);

    if (!isOwner && !expired && !force && typeof confirmTakeover === "function") {
      const ok = await confirmTakeover(existing);
      if (!ok) return { ok: false, reason: "cancelled" };
    }

    isSyncing = true;
    emitSnapshot();
    let nextEpoch = 1;
    let committed = false;

    try {
      const tx = await runTransaction(leaseRef(currentUid), (curr) => {
        const t = Date.now();
        if (!curr) {
          nextEpoch = 1;
          return {
            sessionId: tabId,
            deviceLabel,
            epoch: 1,
            route: targetRoute,
            roomCode: targetRoomCode,
            updatedAt: t,
            expiresAt: t + ttlMs
          };
        }
        if (curr.sessionId === tabId) {
          nextEpoch = Number(curr.epoch || 1);
          return {
            ...curr,
            deviceLabel,
            route: targetRoute,
            roomCode: targetRoomCode,
            updatedAt: t,
            expiresAt: t + ttlMs
          };
        }
        nextEpoch = Number(curr.epoch || 0) + 1;
        return {
          sessionId: tabId,
          deviceLabel,
          epoch: nextEpoch,
          route: curr.route || targetRoute,
          roomCode: curr.roomCode ?? targetRoomCode,
          updatedAt: t,
          expiresAt: t + ttlMs
        };
      });
      committed = Boolean(tx.committed && tx.snapshot?.val()?.sessionId === tabId);
      if (committed) {
        const committedLease = tx.snapshot.val();
        latestLease = committedLease;
        currentRoute = committedLease.route || targetRoute;
        currentRoomCode = committedLease.roomCode ?? null;
        lastActivityAt = Date.now();
        scheduleIdleLogout();
      }
    } finally {
      isSyncing = false;
      emitSnapshot();
    }

    return {
      ok: committed,
      epoch: nextEpoch,
      lease: latestLease,
      reason: committed ? "acquired" : "conflict"
    };
  }

  async function syncRoute(route, roomCode = null) {
    currentRoute = route || "lobby";
    currentRoomCode = roomCode ?? null;
    if (!currentUid || isSigningOut) return false;
    if (!latestLease || latestLease.sessionId !== tabId) return false;
    const now = Date.now();
    try {
      await update(leaseRef(currentUid), {
        route: currentRoute,
        roomCode: currentRoomCode,
        updatedAt: now,
        expiresAt: now + ttlMs
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function assertCanWrite() {
    if (!currentUid) return { ok: false, reason: "signed_out" };
    try {
      const snap = await get(leaseRef(currentUid));
      const lease = snap.exists() ? snap.val() : null;
      latestLease = lease;
      if (!lease || lease.sessionId !== tabId) {
        emitSnapshot();
        return { ok: false, reason: "not_owner", lease };
      }
      if (isSessionLeaseExpired(lease)) {
        emitSnapshot();
        return { ok: false, reason: "expired", lease };
      }
      lastActivityAt = Date.now();
      scheduleIdleLogout();
      return { ok: true, epoch: Number(lease.epoch || 0), lease };
    } catch (_) {
      return { ok: false, reason: "network_error", lease: latestLease };
    }
  }

  function bindUser(uid) {
    if (unsubLease) {
      unsubLease();
      unsubLease = null;
    }
    clearTimers();
    currentUid = uid || "";
    latestLease = null;
    lastNavigatedKey = "";
    lastSnapshotKey = "";

    if (!currentUid) {
      emitSnapshot();
      return;
    }

    lastActivityAt = Date.now();
    scheduleIdleLogout();
    startHeartbeat();

    unsubLease = onValue(leaseRef(currentUid), (snap) => {
      latestLease = snap.exists() ? snap.val() : null;
      const snapshot = emitSnapshot();

      if (latestLease && latestLease.sessionId) {
        const route = latestLease.route || "lobby";
        const roomCode = latestLease.roomCode ? String(latestLease.roomCode) : null;
        const navKey = `${currentUid}:${latestLease.epoch || 0}:${route}:${roomCode || ""}:${latestLease.sessionId}`;
        if (navKey !== lastNavigatedKey) {
          lastNavigatedKey = navKey;
          onAutoNavigate?.({
            uid: currentUid,
            route,
            roomCode,
            epoch: Number(latestLease.epoch || 0),
            isOwner: latestLease.sessionId === tabId,
            snapshot
          });
        }
      }
    });
  }

  const onActivityDom = () => {
    lastActivityAt = Date.now();
    scheduleIdleLogout();
  };
  const onOnline = () => {
    isSyncing = true;
    emitSnapshot();
    if (!currentUid) {
      isSyncing = false;
      emitSnapshot();
      return;
    }
    void get(leaseRef(currentUid))
      .then((snap) => {
        latestLease = snap.exists() ? snap.val() : null;
      })
      .finally(() => {
        isSyncing = false;
        emitSnapshot();
      });
  };
  const onOffline = () => {
    isSyncing = true;
    emitSnapshot();
  };
  const onPageHide = () => {
    if (currentUid && latestLease?.sessionId === tabId) {
      void update(leaseRef(currentUid), { updatedAt: Date.now() }).catch(() => {});
    }
  };

  const events = ["pointerdown", "keydown", "touchstart"];
  events.forEach((ev) => window.addEventListener(ev, onActivityDom, { passive: true }));
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  window.addEventListener("pagehide", onPageHide);

  return {
    tabId,
    deviceLabel,
    bindUser,
    claimOrTakeover,
    syncRoute,
    touchActivity,
    releaseOwnLease,
    assertCanWrite,
    getSnapshot: computeSnapshot,
    destroy() {
      clearTimers();
      if (unsubLease) {
        unsubLease();
        unsubLease = null;
      }
      events.forEach((ev) => window.removeEventListener(ev, onActivityDom));
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pagehide", onPageHide);
    }
  };
}

export async function claimRoomController(
  db,
  roomCode,
  uid,
  tabId,
  { forceTakeover = false, epoch = 1 } = {}
) {
  if (!db || !roomCode || !uid || !tabId) return { ok: false, reason: "INVALID_ARGS" };
  const now = Date.now();
  const ctrlRef = ref(db, `rooms/${roomCode}/controller`);
  const tx = await runTransaction(ctrlRef, (curr) => {
    const stale = isControllerStale(curr, now, CONTROLLER_IDLE_MS);
    const sameOwner = curr && curr.uid === uid && curr.tabId === tabId;
    if (!curr || sameOwner || stale || forceTakeover) {
      return { uid, tabId, epoch: Number(epoch || curr?.epoch || 1), lastActionAt: now };
    }
    return curr;
  });
  const finalCtrl = tx.snapshot?.val() || null;
  return { ok: Boolean(tx.committed && finalCtrl?.tabId === tabId), controller: finalCtrl };
}
