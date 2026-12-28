import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getDatabase, ref, get, update } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyB-5UboOtE79vkJ17djpHCJofJLcixCH_E",
  authDomain: "linking-roads-for-online.firebaseapp.com",
  databaseURL: "https://linking-roads-for-online-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "linking-roads-for-online",
  storageBucket: "linking-roads-for-online.firebasestorage.app",
  messagingSenderId: "571111065223",
  appId: "1:571111065223:web:b01182c79c53f85b35da22"
};

export const app = initializeApp(firebaseConfig);
export const db = getDatabase(app);
export const auth = getAuth(app);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export function userRef(uid) {
  return ref(db, `users/${uid}`);
}

export function getGoogleDefaultName(user) {
  if (!user) return "";
  return (user.displayName || user.email?.split("@")[0] || `User_${user.uid.slice(0, 6)}`).trim();
}

export async function loadOrSyncUserProfile(user, customName = "") {
  if (!user) return "";
  const snap = await get(userRef(user.uid));
  const existing = snap.exists() ? snap.val() : null;
  const existingName = typeof existing?.displayName === "string" ? existing.displayName.trim() : "";
  const googleName = getGoogleDefaultName(user);
  const displayName = (customName || existingName || googleName).trim();
  const now = Date.now();
  const firstLoginAt = typeof existing?.firstLoginAt === "number" ? existing.firstLoginAt : now;

  await update(userRef(user.uid), {
    uid: user.uid,
    googleDisplayName: googleName,
    displayName,
    email: user.email || "",
    photoURL: user.photoURL || "",
    firstLoginAt,
    lastLoginAt: now
  });

  return displayName;
}

export async function signInWithGoogle() {
  const cred = await signInWithPopup(auth, googleProvider);
  const displayName = await loadOrSyncUserProfile(cred.user);
  return { user: cred.user, displayName };
}

export async function signOutGoogle() {
  await signOut(auth);
}

export function subscribeAuthState(callback) {
  return onAuthStateChanged(auth, callback);
}
