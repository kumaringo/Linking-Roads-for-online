import {
  ref,
  set,
  get,
  onValue,
  onDisconnect,
  remove
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const STALE_MS = 45000;

export function createSessionId() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function claimSingleTabSession(db, uid, sessionId, onConflict) {
  const presenceRef = ref(db, `presence/${uid}/activeSession`);
  const snap = await get(presenceRef);
  const current = snap.val();
  const now = Date.now();

  if (
    current &&
    current.sessionId &&
    current.sessionId !== sessionId &&
    now - (current.updatedAt || 0) < STALE_MS
  ) {
    onConflict?.("別タブで開いています。");
    return false;
  }

  await set(presenceRef, { sessionId, updatedAt: now });
  await onDisconnect(presenceRef).remove();

  const heartbeat = setInterval(() => {
    set(ref(db, `presence/${uid}/activeSession`), {
      sessionId,
      updatedAt: Date.now()
    }).catch(() => {});
  }, 15000);

  const unsubscribe = onValue(presenceRef, (snapshot) => {
    const val = snapshot.val();
    if (val && val.sessionId && val.sessionId !== sessionId) {
      onConflict?.("別タブで開いています。");
    }
  });

  return () => {
    clearInterval(heartbeat);
    unsubscribe();
    remove(presenceRef).catch(() => {});
  };
}