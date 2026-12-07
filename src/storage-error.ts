/* Recognises a browser storage-quota failure, from IndexedDB, localStorage or the Cache API. Pure. */

export function isQuotaError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name: unknown = "name" in err ? err.name : undefined;
  const code: unknown = "code" in err ? err.code : undefined;
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22 || code === 1014;
}
