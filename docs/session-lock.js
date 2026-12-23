import { ref, runTransaction } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

export const CONTROLLER_IDLE_MS = 0;

export function createSessionId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `sess_${crypto.randomUUID()}`;
  }
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export const createTabId = createSessionId;

export function isControllerStale() {
  return false;
}

export function createSessionManager({ sessionId = createSessionId(), onStateChange } = {}) {
  const getSnapshot = () => ({
    sessionId,
    locked: false,
    lockReason: "",
    canTakeover: false
  });
  return {
    sessionId,
    bindUser() {},
    async claimSession() {
      onStateChange?.(getSnapshot());
      return { ok: true, reason: "DISABLED" };
    },
    async setState() {
      return true;
    },
    canWrite() {
      return true;
    },
    getSnapshot,
    engageSelfLock() {},
    destroy() {}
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
