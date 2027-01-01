// `workoutcontext_feature_flags` MCP tool — get/set the per-user feature
// flags shown on the /settings page (sync toggles + automation booleans).
//
// One tool, two modes: call with no arguments to read every flag (label,
// description, current value, provider requirements, connected providers);
// pass one or more flag booleans to flip them. Updates are validated as a
// batch — if any guard refuses, nothing is written — and the response is
// the full updated state, so the client never needs a follow-up read.
//
// Descriptors + guard logic live in src/sync-registry.ts (pure, unit-
// tested); descriptions there feed both the Zod field describes (seen at
// tool-load time) and the response metadata (current even if the
// client's tool list is stale). This module is only the registration +
// KV/connection plumbing.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getCred,
  getUserSettings,
  setUserSettings,
  type ProviderName,
  type UserSettings,
} from "./storage.js";
import {
  FEATURE_FLAGS,
  applyFeatureFlagUpdates,
  type FeatureFlagUpdates,
} from "./sync-registry.js";
import { ok } from "./util.js";
import type { Env, Props } from "./index.js";

function flagState(settings: UserSettings, connected: ReadonlySet<ProviderName>) {
  return {
    flags: FEATURE_FLAGS.map((flag) => ({
      key: flag.key,
      label: flag.label,
      description: flag.description,
      enabled: flag.read(settings),
      requires: flag.requires,
    })),
    connected: [...connected],
  };
}

export interface FeatureFlagDeps {
  // True/false/null (couldn't check) — see athleteHasCadenceStrengthField
  // in auth-handler.ts. Injected so this module stays import-light.
  hasCadenceField: (env: Env, userId: string) => Promise<boolean | null>;
  isProviderEnabled: (env: Env, name: ProviderName) => boolean;
}

export function registerFeatureFlagsTool(
  server: McpServer,
  env: Env,
  props: Props,
  deps: FeatureFlagDeps,
): void {
  const shape: Record<string, z.ZodOptional<z.ZodBoolean>> = {};
  for (const flag of FEATURE_FLAGS) {
    shape[flag.key] = z
      .boolean()
      .optional()
      .describe(`${flag.label}. ${flag.description}`);
  }

  server.tool(
    "workoutcontext_feature_flags",
    "Read or change the user's WorkoutContext feature flags — the sync and automation toggles from the /settings page (auto-label, gear auto-tag, strength load from RPE, Cadence stamp, provider syncs). Call with no arguments to read every flag with its description, current value, and required providers. Pass flag booleans (e.g. {\"autoTagGear\": true}) to flip them; the batch is all-or-nothing and the response is the full updated state. Enabling requires the flag's providers connected; disabling always works. A flip may take a few seconds to reach the webhook path (KV eventual consistency).",
    shape,
    async (rawArgs) => {
      const args = rawArgs as FeatureFlagUpdates;
      const userId = props.userId;
      const providers: ProviderName[] = ["intervals", "hevy", "withings", "strava", "oura", "stryd"];
      const creds = await Promise.all(
        providers.map(async (name) => {
          if (!deps.isProviderEnabled(env, name)) return null;
          return (await getCred(env.OAUTH_KV, userId, name)) ? name : null;
        }),
      );
      const connected = new Set(creds.filter((n): n is ProviderName => n !== null));
      const settings = await getUserSettings(env.OAUTH_KV, userId);

      const updates: FeatureFlagUpdates = {};
      for (const flag of FEATURE_FLAGS) {
        if (args[flag.key] !== undefined) updates[flag.key] = args[flag.key];
      }
      if (Object.keys(updates).length === 0) {
        return ok(flagState(settings, connected));
      }

      // Only pay the Intervals round-trip when the Cadence stamp is
      // actually being enabled.
      const cadenceField =
        updates.cadenceStrengthSync === true
          ? await deps.hasCadenceField(env, userId)
          : null;
      const { settings: next, changed } = applyFeatureFlagUpdates(
        settings,
        updates,
        connected,
        cadenceField,
      );
      if (changed.length > 0) {
        await setUserSettings(env.OAUTH_KV, userId, next);
      }
      return ok({ changed, ...flagState(next, connected) });
    },
  );
}
