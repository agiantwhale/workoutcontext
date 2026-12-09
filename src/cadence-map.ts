// Runtime loader for the canonical Hevy → Cadence map.
//
// The map lives upstream (Marvin Nazari / Cadence, CC BY-SA 4.0):
//   https://wavio.co/exercises/mappings/hevy.json   (template → id)
//   https://wavio.co/exercises/exercises.json       (name/measure/…)
// WorkoutContext reads it from there instead of shipping its own copy,
// so new exercises and corrections land without a deploy. Resolution
// order, freshest first:
//   1. isolate memo (24h)
//   2. KV cache (24h fresh; kept 7 days so a stale copy can serve as
//      fallback during a wavio.co outage)
//   3. live fetch of both files, extracted via buildCadenceMap
//   4. stale KV cache
//   5. bundled snapshot (src/cadence-map-snapshot.ts)
// loadCadenceMap never throws: Cadence rendering is an enrichment, and
// a wavio.co outage must degrade to a slightly older map, never break
// a sync or a create.

import {
  buildCadenceMap,
  type CadenceMap,
} from "./cadence-strength.js";
import { CADENCE_MAP_SNAPSHOT } from "./cadence-map-snapshot.js";
import type { Logger } from "./logging.js";

export const CADENCE_MAP_KV_KEY = "cadence-map:v1";
const MAPPING_URL = "https://wavio.co/exercises/mappings/hevy.json";
const EXERCISES_URL = "https://wavio.co/exercises/exercises.json";
const FRESH_MS = 24 * 60 * 60 * 1000;
// After a failed fetch, serve stale/snapshot without retrying for this
// long — a wavio.co outage must not add a fetch timeout to every
// Cadence render.
const FAILURE_BACKOFF_MS = 10 * 60 * 1000;
const KV_TTL_SECONDS = 7 * 24 * 60 * 60;
const FETCH_TIMEOUT_MS = 5000;

// Minimal KV surface (OAUTH_KV satisfies it) so tests can fake it.
export interface CadenceMapKv {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    opts?: { expirationTtl?: number },
  ): Promise<void>;
}

interface CachedMap {
  fetchedAt: number;
  exercisesRevision: number | null;
  map: CadenceMap;
}

function parseCached(raw: string | null): CachedMap | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CachedMap>;
    if (
      typeof v.fetchedAt !== "number" ||
      !v.map ||
      typeof v.map !== "object" ||
      Object.keys(v.map).length < 100
    ) {
      return null;
    }
    return {
      fetchedAt: v.fetchedAt,
      exercisesRevision:
        typeof v.exercisesRevision === "number" ? v.exercisesRevision : null,
      map: v.map,
    };
  } catch {
    return null;
  }
}

export interface CadenceMapLoaderDeps {
  fetchFn?: typeof fetch;
  now?: () => number;
}

// Factory so tests get isolated memo state; production uses the shared
// instance below (one memo per isolate).
export function createCadenceMapLoader(deps: CadenceMapLoaderDeps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? Date.now;
  let memo: CachedMap | null = null;
  let lastFailureAt = 0;
  let inFlight: Promise<CadenceMap> | null = null;

  async function fetchFresh(): Promise<CachedMap> {
    const get = async (url: string): Promise<unknown> => {
      const res = await fetchFn(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return res.json();
    };
    const [mapping, exercises] = await Promise.all([
      get(MAPPING_URL),
      get(EXERCISES_URL),
    ]);
    const { map, exercisesRevision } = buildCadenceMap(mapping, exercises);
    return { fetchedAt: now(), exercisesRevision, map };
  }

  async function load(kv: CadenceMapKv, log?: Logger): Promise<CadenceMap> {
    if (memo && now() - memo.fetchedAt < FRESH_MS) return memo.map;

    const cached = parseCached(
      await kv.get(CADENCE_MAP_KV_KEY).catch(() => null),
    );
    if (cached && now() - cached.fetchedAt < FRESH_MS) {
      memo = cached;
      return cached.map;
    }
    if (now() - lastFailureAt < FAILURE_BACKOFF_MS) {
      return cached?.map ?? memo?.map ?? CADENCE_MAP_SNAPSHOT;
    }

    try {
      const fresh = await fetchFresh();
      memo = fresh;
      // Best-effort cache write; a KV failure must not fail the load.
      await kv
        .put(CADENCE_MAP_KV_KEY, JSON.stringify(fresh), {
          expirationTtl: KV_TTL_SECONDS,
        })
        .catch(() => undefined);
      log?.info(
        "cadence-map",
        {
          source: "fetch",
          mapped: Object.keys(fresh.map).length,
          exercisesRevision: fresh.exercisesRevision,
        },
        "Cadence map refreshed from wavio.co",
      );
      return fresh.map;
    } catch (e) {
      lastFailureAt = now();
      const msg = e instanceof Error ? e.message : String(e);
      if (cached) {
        memo = cached;
        log?.info(
          "cadence-map",
          { source: "stale-kv", error: msg.slice(0, 200) },
          "Cadence map fetch failed; serving stale KV cache",
        );
        return cached.map;
      }
      log?.info(
        "cadence-map",
        { source: "snapshot", error: msg.slice(0, 200) },
        "Cadence map fetch failed and no KV cache; serving bundled snapshot",
      );
      return CADENCE_MAP_SNAPSHOT;
    }
  }

  return (kv: CadenceMapKv, log?: Logger): Promise<CadenceMap> => {
    if (!inFlight) {
      inFlight = load(kv, log).finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
}

const sharedLoader = createCadenceMapLoader();

export function loadCadenceMap(
  kv: CadenceMapKv,
  log?: Logger,
): Promise<CadenceMap> {
  return sharedLoader(kv, log);
}
