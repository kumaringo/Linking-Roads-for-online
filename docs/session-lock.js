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

  const hasActiveOther = Boolean(
    current &&
      current.sessionId &&
      current.sessionId !== sessionId &&
      now - (current.updatedAt || 0) < STALE_MS
  );

  if (hasActiveOther && current.inGame) {
    onConflict?.("別タブでゲーム中のためログインできません。", { code: "IN_GAME_CONFLICT" });
    return false;
  }

  let currentInGame = false;
  let released = false;
  let initialized = false;

  await onDisconnect(presenceRef).remove();
  await set(presenceRef, {
    sessionId,
    updatedAt: now,
    inGame: false
  });
  initialized = true;

  const heartbeat = setInterval(() => {
    if (released) return;
    update(presenceRef, { updatedAt: Date.now() }).catch(() => {});
  }, 15000);

  const unsubscribe = onValue(presenceRef, (snapshot) => {
    if (released || !initialized) return;
    const val = snapshot.val();
    if (!val || !val.sessionId) return;

    if (val.sessionId !== sessionId && !currentInGame) {
      onConflict?.("別のタブで開かれたため、このタブをログアウトしました。", {
        code: "TAKEN_OVER_BY_OTHER_TAB"
      });
    }
  });

  return {
    sessionId,
    setInGame(flag) {
      currentInGame = Boolean(flag);
      if (released) return Promise.resolve();
      return update(presenceRef, {
        inGame: currentInGame,
        updatedAt: Date.now()
      }).catch(() => {});
    },
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      unsubscribe();
      remove(presenceRef).catch(() => {});
    }
  };
}