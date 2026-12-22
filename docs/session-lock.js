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

  // 別タブがゲーム中なら、このタブからの上書き・ログインを拒否する
  if (hasActiveOther && current.inGame) {
    onConflict?.("別タブでゲーム中のためログインできません。", { code: "IN_GAME_CONFLICT" });
    return false;
  }

  let currentInGame = false;

  await set(presenceRef, {
    sessionId,
    updatedAt: now,
    inGame: false
  });
  await onDisconnect(presenceRef).remove();

  const heartbeat = setInterval(() => {
    update(presenceRef, { updatedAt: Date.now() }).catch(() => {});
  }, 15000);

  let released = false;

  const unsubscribe = onValue(presenceRef, (snapshot) => {
    if (released) return;
    const val = snapshot.val();
    if (!val || !val.sessionId) return;

    if (val.sessionId !== sessionId) {
      // 自分がゲーム中でないときだけ別タブへの引き継ぎ通知を出す
      if (!currentInGame) {
        onConflict?.("別のタブで開かれたため、このタブをログアウトしました。", {
          code: "TAKEN_OVER_BY_OTHER_TAB"
        });
      }
    }
  });

  return {
    setInGame(flag) {
      currentInGame = Boolean(flag);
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