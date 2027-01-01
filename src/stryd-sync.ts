// Intervals → Stryd planned-workout sync engine (Jan 1, 2027).
//
// Triggers: Intervals CALENDAR_UPDATED webhook (primary), hourly cron
// poll (backstop), and the stryd_sync_now MCP tool (manual). Each run
// diffs the next 14 days of planned run workouts against the stored
// mapping (KV stryd-sync:<userId>: eventId → {strydWorkoutId, hash,
// date}) and creates/updates/reschedules/deletes ONLY workouts this
// sync created. Past/done workouts are never touched: desired set is
// today-or-later only, and mapping entries whose date has passed are
// pruned without a delete call (Stryd refuses to delete done workouts).
//
// Scope: treadmill-surface workouts only by default
// (meta.surface === "treadmill"); settings.strydSyncAllRuns widens to
// all planned run workouts. Unmappable workouts (HR targets etc.) are
// skipped and reported in settings.strydSyncStatus — never silent.

import {
  getCred,
  getUserSettings,
  setCred,
  setUserSettings,
} from "./storage.js";
import { isSyncEnabled } from "./sync-registry.js";
import {
  extractWorkoutFromDescription,
  type StoredWorkoutJson,
} from "./workout-render.js";
import {
  mapWorkoutToStryd,
  strydContentHash,
  StrydMappingError,
} from "./stryd-workout.js";
import {
  runStrydSync,
  type StrydSyncResult,
} from "./stryd-sync-core.js";
export type { StrydSyncResult } from "./stryd-sync-core.js";
import {
  callStrydTool,
  isStrydMembershipError,
  refreshStrydTokens,
  STRYD_MEMBERSHIP_MESSAGE,
  STRYD_SYNC_GOAL,
} from "./stryd-client.js";
import { createIntervalsFetch, INTERVALS_OAUTH } from "./intervals.js";
import { makeAccessTokenGetter } from "./oauth.js";
import { createLogger } from "./logging.js";
import type { Env } from "./index.js";

// Production wiring: creds, token refresh, Intervals fetch, status write.
export async function syncStrydForUser(
  env: Env,
  userId: string,
): Promise<StrydSyncResult | null> {
  const log = createLogger(userId);
  const settings = await getUserSettings(env.OAUTH_KV, userId);
  if (!isSyncEnabled(settings.syncs, "intervals", "stryd")) return null;
  const [intervalsCred, strydCred] = await Promise.all([
    getCred(env.OAUTH_KV, userId, "intervals"),
    getCred(env.OAUTH_KV, userId, "stryd"),
  ]);
  if (!intervalsCred || !strydCred) return null;

  const recordStatus = async (result: StrydSyncResult) => {
    const current = await getUserSettings(env.OAUTH_KV, userId);
    await setUserSettings(env.OAUTH_KV, userId, {
      ...current,
      strydSyncStatus: {
        at: Date.now(),
        ok: result.ok,
        message: result.message,
        created: result.created,
        updated: result.updated,
        deleted: result.deleted,
        skipped: result.skipped,
      },
    });
  };

  try {
    const getIntervalsToken = makeAccessTokenGetter(
      INTERVALS_OAUTH,
      env.INTERVALS_CLIENT_ID,
      env.INTERVALS_CLIENT_SECRET,
      async () => {
        const c = await getCred(env.OAUTH_KV, userId, "intervals");
        return c && "tokens" in c ? c.tokens : null;
      },
      async (tokens) => {
        const c = await getCred(env.OAUTH_KV, userId, "intervals");
        if (c && "tokens" in c) {
          await setCred(env.OAUTH_KV, userId, "intervals", { ...c, tokens });
        }
      },
      { pending: null },
    );
    const intervalsFetch = createIntervalsFetch(getIntervalsToken);
    const athleteId = intervalsCred.providerUserId;

    // Stryd token with refresh-on-expiry (rotating refresh saved back).
    let strydTokens = strydCred.tokens;
    const getStrydToken = async (): Promise<string> => {
      if (Date.now() + 60_000 < strydTokens.expiresAt) {
        return strydTokens.accessToken;
      }
      const refreshed = await refreshStrydTokens({
        clientId: strydCred.clientId,
        refreshToken: strydTokens.refreshToken,
      });
      strydTokens = {
        ...refreshed,
        refreshToken: refreshed.refreshToken || strydTokens.refreshToken,
      };
      const c = await getCred(env.OAUTH_KV, userId, "stryd");
      if (c) {
        await setCred(env.OAUTH_KV, userId, "stryd", {
          ...c,
          tokens: strydTokens,
        });
      }
      return strydTokens.accessToken;
    };

    const today = new Date().toISOString().slice(0, 10);
    const result = await runStrydSync(
      env.OAUTH_KV,
      userId,
      settings.strydSyncAllRuns === true,
      {
        today,
        fetchEvents: async (oldest, newest) => {
          const data = await intervalsFetch(
            `/athlete/${athleteId}/events?oldest=${oldest}T00:00:00&newest=${newest}T23:59:59&category=WORKOUT`,
          );
          return Array.isArray(data)
            ? (data as Array<Record<string, unknown>>)
            : [];
        },
        callTool: async (name, args) =>
          callStrydTool(await getStrydToken(), name, args),
        extractWorkout: extractWorkoutFromDescription,
        mapWorkout: mapWorkoutToStryd,
        contentHash: strydContentHash,
        isMappingError: (e): e is StrydMappingError =>
          e instanceof StrydMappingError,
        goal: STRYD_SYNC_GOAL,
      },
    );
    await recordStatus(result);
    log.info("stryd/sync", { ...result });
    return result;
  } catch (e) {
    const rawMessage = e instanceof Error ? e.message : String(e);
    const message = isStrydMembershipError(e)
      ? STRYD_MEMBERSHIP_MESSAGE
      : rawMessage;
    const result: StrydSyncResult = {
      ok: false,
      message,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
    };
    await recordStatus(result).catch(() => undefined);
    log.info("stryd/sync", { error: message });
    return result;
  }
}

// Cron backstop: every user with the toggle on. Settings keys are
// scanned via KV list — fine at current scale (hundreds of users);
// revisit with an index if that changes.
export async function syncStrydForAllUsers(env: Env): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_KV.list({ prefix: "settings:", cursor });
    for (const key of page.keys) {
      const userId = key.name.slice("settings:".length);
      const settings = await getUserSettings(env.OAUTH_KV, userId);
      if (!isSyncEnabled(settings.syncs, "intervals", "stryd")) continue;
      await syncStrydForUser(env, userId);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}
