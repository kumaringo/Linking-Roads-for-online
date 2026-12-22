export const CONTROLLER_IDLE_MS = 3 * 60 * 1000; // 3分操作がなければ放置扱い

export function createTabId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `tab_${crypto.randomUUID()}`;
  }
  return `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

// 既存互換用（ログインロック廃止のためID生成のみ）
export const createSessionId = createTabId;

export function isControllerStale(controller, now = Date.now(), idleMs = CONTROLLER_IDLE_MS) {
  if (!controller || !controller.tabId) return true;
  const lastAction = Number(controller.lastActionAt || 0);
  if (!lastAction) return true;
  return now - lastAction >= idleMs;
}