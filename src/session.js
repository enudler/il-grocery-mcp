import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage();

export function runWithUserSession(ctx, fn) {
  return storage.run(ctx ?? { data: {} }, fn);
}

export function getUserSession() {
  return storage.getStore()?.data ?? {};
}

export function getSessionId() {
  return storage.getStore()?.sessionId ?? "local";
}

export function getConnectLink() {
  const ctx = storage.getStore();
  return typeof ctx?.createConnectUrl === "function" ? ctx.createConnectUrl() : null;
}
