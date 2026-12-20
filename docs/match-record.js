import {
  ref,
  runTransaction
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

/**
 * 試合終了時に最後まで残ったプレイヤーのみ完走回数（必要なら1位回数）を加算する。
 * 不正退出・切断したプレイヤーは呼び出さない。
 */
export async function recordCompletedMatchForUid(db, uid, matchId, rank) {
  const userRef = ref(db, `users/${uid}`);
  await runTransaction(userRef, (curr) => {
    const data = curr || {};
    const applied = data.appliedMatches || {};
    if (applied[matchId]) return curr;

    const stats = data.stats || {};
    const completedMatches = (stats.completedMatches || 0) + 1;
    const wins = (stats.wins || 0) + (rank === 1 ? 1 : 0);

    return {
      ...data,
      appliedMatches: { ...applied, [matchId]: true },
      stats: {
        completedMatches,
        wins
      }
    };
  });
}