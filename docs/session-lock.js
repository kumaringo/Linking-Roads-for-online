import {
  ref,
  set,
  get,
  update,
  onValue,
  onDisconnect,
  remove
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";

const STALE_MS = 45000;

export function createSessionId() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function claimSingleTabSession(db, uid, sessionId, onConflict) {
  const presenceRef = ref(db, `presence/${uid}/activeSession`);
  const snap = await get(presenceRef);
  const current = snap.val();
  const now = Date.now();

  const hasActiveOther =
    current &&
    current.sessionId &&
    current.sessionId !== sessionId &&
    now - (current.updatedAt || 0) < STALE_MS;

  if (hasActiveOther && current.inGame) {
    onConflict?.("別タブでゲーム中のためログインできません。");
    return false;
  }

  await set(presenceRef, {
    sessionId,
    updatedAt: now,
    inGame: false
  });
  await onDisconnect(presenceRef).remove();

  const heartbeat = setInterval(() => {
    update(presenceRef, { updatedAt: Date.now() }).catch(() => {});
  }, 15000);

  const unsubscribe = onValue(presenceRef, (snapshot) => {
    const val = snapshot.val();
    if (val && val.sessionId && val.sessionId !== sessionId) {
      onConflict?.("別のタブで開かれたため、このタブをログアウトしました。");
    }
  });

  return {
    setInGame(flag) {
      return update(presenceRef, {
        inGame: Boolean(flag),
        updatedAt: Date.now()
      }).catch(() => {});
    },
    release() {
      clearInterval(heartbeat);
      unsubscribe();
      remove(presenceRef).catch(() => {});
    }
  };
}