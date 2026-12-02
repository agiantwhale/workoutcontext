// Cloudflare KV rejects a put whose absolute `expiration` is less than 60
// seconds in the future (and likewise an `expirationTtl` under 60). The
// OAuth library (@cloudflare/workers-oauth-provider) stores grants with an
// absolute `expiration` equal to the grant's expiry
// (saveGrantWithTTL), so a POST /token refresh in the last minute of a
// refresh token's life 400s — observed Dec 1, 2026 (3 attempts, 21:22 ET)
// and Nov 25, 2026. Clamping only extends a nearly-dead row by seconds;
// the library still enforces the real expiry from the stored data on read,
// so a grant kept alive a few seconds past its logical expiry is still
// rejected — the clamp only lets the write succeed instead of 500ing the
// exchange.

export const KV_MIN_LEAD_SECONDS = 60;
export const KV_CLAMPED_LEAD_SECONDS = 61;

export interface KvPutOptions {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown;
}

// Return put options with any sub-minimum expiry clamped to just over the
// KV minimum. Returns the input unchanged (same reference) when nothing
// needs clamping, and never mutates the input. `nowSeconds` is injectable
// for tests; defaults to the current epoch second.
export function clampKvPutOptions(
  options: KvPutOptions | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): KvPutOptions | undefined {
  if (options === undefined) return undefined;
  const next: KvPutOptions = { ...options };
  let changed = false;
  if (
    next.expiration !== undefined &&
    next.expiration - nowSeconds < KV_CLAMPED_LEAD_SECONDS
  ) {
    next.expiration = nowSeconds + KV_CLAMPED_LEAD_SECONDS;
    changed = true;
  }
  if (
    next.expirationTtl !== undefined &&
    next.expirationTtl < KV_CLAMPED_LEAD_SECONDS
  ) {
    next.expirationTtl = KV_CLAMPED_LEAD_SECONDS;
    changed = true;
  }
  return changed ? next : options;
}

// Minimal structural surface of a KV namespace: only what the wrapper
// forwards. The real KVNamespace (and the library's uses of it) satisfy
// this; callers keep the full type via the generic below.
export interface KvNamespaceLike {
  get(key: string, options?: unknown): Promise<unknown>;
  getWithMetadata(key: string, options?: unknown): Promise<unknown>;
  put(key: string, value: unknown, options?: KvPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: unknown): Promise<unknown>;
}

// Wrap a KV namespace so every put goes through the clamp. Reads, deletes
// and lists pass straight through. Returns the same type it was given, so
// existing call sites keep working unchanged.
export function withClampedKvExpiration<T extends KvNamespaceLike>(kv: T): T {
  const wrapped: KvNamespaceLike = {
    get: (key, options) => kv.get(key, options),
    getWithMetadata: (key, options) => kv.getWithMetadata(key, options),
    put: (key, value, options) => kv.put(key, value, clampKvPutOptions(options)),
    delete: (key) => kv.delete(key),
    list: (options) => kv.list(options),
  };
  return wrapped as T;
}
