import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuthHandler } from "./auth-handler.js";
import { registerIntervalsTools, registerWorkoutJsonSchemaTool, INTERVALS_OAUTH, mapCoachCallError } from "./intervals.js";
import { registerHevyTools } from "./hevy.js";
import { syncHevyWorkoutToIntervals } from "./hevy-intervals-sync.js";
import { registerStravaTools, STRAVA_OAUTH } from "./strava.js";
import { registerOuraTools, OURA_OAUTH } from "./oura.js";
import { registerWithingsTools, WITHINGS_OAUTH } from "./withings.js";
import { createOnboardToken, getCred, getUserSettings, setCred, type ProviderName } from "./storage.js";
import { makeAccessTokenGetter, type OAuthProviderConfig } from "./oauth.js";
import { athleteHasCadenceStrengthField, isProviderEnabled, PROVIDER_UIS } from "./auth-handler.js";
import { isCadenceSyncEnabled } from "./sync-registry.js";
import { loadCadenceMap } from "./cadence-map.js";
import { connectShimDescription, connectShimSteps } from "./connect-shim-text.js";
import { registerDebugTraceTool } from "./debug-trace.js";
import { createLogger, toolCallErrorNote } from "./logging.js";
import { withClampedKvExpiration } from "./kv-clamp.js";
import { registerServerVersionTool } from "./server-version.js";
import { toolAnnotations } from "./tool-annotations.js";
import { registerSetupStatusTool } from "./setup-status.js";
import { appendNotices, pendingNotices } from "./user-notices.js";
import { registerFeatureFlagsTool } from "./feature-flags.js";
import { GIT_COMMIT_SHORT } from "./generated/commit.js";
import { syncStrydForAllUsers, syncStrydForUser } from "./stryd-sync.js";
import { ok } from "./util.js";

export type Props = {
  userId: string;
  displayName: string;
};

export interface Env {
  INVITE_CODE: string;
  PUBLIC_URL: string;
  // userId (UUID) whose session unlocks /admin. If unset, /admin is 404 for
  // everyone. Find your userId by signing in and checking /settings — it's
  // the short hex shown next to your display name.
  ADMIN_USER_ID: string;
  // Intervals.icu OAuth app credentials. When unset, Intervals is hidden
  // from the UI and /intervals/callback returns 503.
  INTERVALS_CLIENT_ID: string;
  INTERVALS_CLIENT_SECRET: string;
  // Shared secret echoed back as the `Authorization` header on every
  // intervals.icu webhook POST. Configured in intervals.icu → Settings →
  // Manage App (per OAuth app, NOT per user). When unset, /webhooks/intervals
  // returns 503 and no events are accepted. Generate a random value and
  // paste the SAME value into both intervals.icu's Manage App page and the
  // Cloudflare secret store (one each for staging + prod).
  INTERVALS_WEBHOOK_TOKEN: string;
  // Strava OAuth app credentials. When unset, Strava is hidden from the UI
  // and /strava/callback returns 503 — Strava simply isn't available on that
  // environment. Add via `wrangler secret put STRAVA_CLIENT_ID --env <env>`.
  STRAVA_CLIENT_ID: string;
  STRAVA_CLIENT_SECRET: string;
  // Oura OAuth app credentials. Same env-gated visibility pattern as Strava.
  OURA_CLIENT_ID: string;
  OURA_CLIENT_SECRET: string;
  // Withings OAuth app credentials. Same env-gated visibility pattern.
  WITHINGS_CLIENT_ID: string;
  WITHINGS_CLIENT_SECRET: string;
  // IANA TZ name used to bucket Withings measurements into daily wellness
  // rows when the /measure response itself doesn't carry a `timezone` field.
  // Optional — falls back to "America/New_York" inside withings-sync.ts.
  WITHINGS_DEFAULT_TZ: string;
  // Per-provider on/off toggles. Override the in-code defaults defined in
  // PROVIDER_DEFAULT_ENABLED (auth-handler.ts). Set to "1"/"true" to enable,
  // "0"/"false" to disable. Unset → use code default. Toggles control UI
  // visibility, auth-handler refusals, and MCP tool registration uniformly.
  INTERVALS_ENABLED: string;
  HEVY_ENABLED: string;
  STRAVA_ENABLED: string;
  OURA_ENABLED: string;
  WITHINGS_ENABLED: string;
  STRYD_ENABLED: string;
  // Dev-only escape hatch. When truthy ("1" / "true"), the intervals + hevy
  // validators accept sentinel keys (DEV_INTERVALS_<id>, DEV_HEVY_<id>) without
  // contacting the upstream API, so you can stage multi-account scenarios
  // locally. NEVER set this in production — it lets anyone create accounts
  // with arbitrary provider identities.
  // Per-provider registration pause. When truthy ("1" / "true"), the /settings
  // page greys out the connect button for that provider and the POST/OAuth
  // handlers refuse new connections. Existing connections are unaffected.
  // Use during API rate-limit windows.
  INTERVALS_REGISTRATION_PAUSED: string;
  HEVY_REGISTRATION_PAUSED: string;
  STRAVA_REGISTRATION_PAUSED: string;
  OURA_REGISTRATION_PAUSED: string;
  WITHINGS_REGISTRATION_PAUSED: string;
  STRYD_REGISTRATION_PAUSED: string;
  DEV_ALLOW_FAKE_KEYS: string;
  // GitHub Issues integration for the `debug_trace` MCP tool. Both optional —
  // when either is unset, the tool returns a clear "not configured" message
  // instead of throwing. GITHUB_ISSUE_REPO is "<owner>/<repo>" (e.g.
  // "agiantwhale/workoutcontext-feedback"). GITHUB_ISSUE_TOKEN is a
  // fine-grained PAT scoped to that repo with `Issues: write` only.
  GITHUB_ISSUE_TOKEN: string;
  GITHUB_ISSUE_REPO: string;
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
}

interface ProviderRegistration {
  name: ProviderName;
  label: string;
  register: (server: McpServer, getKey: () => Promise<string>) => void;
}

// API-key providers only — intervals migrated to OAuth, wired via
// registerOAuthProvider below alongside Strava/Oura/Withings.
const PROVIDERS: ProviderRegistration[] = [
  { name: "hevy", label: "Hevy", register: registerHevyTools },
];

// Session-level instructions surfaced to the LLM client during the MCP
// initialization handshake. Clients that respect them (Claude.ai, Claude
// Desktop) treat the string as additional context — comparable to a per-
// session system prompt. Use sparingly: only put things here that every
// session should know, regardless of which providers the user has connected
// or which tools end up registered. Right now this is just a nudge to use
// debug_trace proactively when the user is stuck — without it the LLM tends
// to reserve the tool for explicit user requests.
const SERVER_INSTRUCTIONS = [
  "This server connects athletes' training ecosystem — Intervals.icu (calendar, structured workouts, training load), Hevy (strength routines and logging), Oura (sleep, readiness, HRV), and Withings (body composition, weight) — so the assistant can plan, track, and adjust training with real data. Tools are registered per-user based on which providers they've connected.",
  "",
  "Setup vs. connected — do not conflate these. \"WorkoutContext appears in the user's MCP connector list\" only means the user authenticated to this server. It does NOT mean any providers (Intervals.icu, Hevy, Strava, Oura, Withings) are linked, and the server is not usable until at least one is. When the user asks about setup, onboarding, \"is this working\", \"what's connected\", or \"help me get started\", call `setup_status` first and ground your reply in the result. Never assert the user is \"fully set up\" from tool-list inference alone — a brand-new account still has `debug_trace`, `check_server_version`, `setup_status`, and `connect_<provider>` shims registered. For each provider in `setup_status`'s `needs_connection` list, the corresponding `connect_<name>` tool mints a single-use onboarding link the user opens in a browser to connect that provider (Hevy takes a pasted API key; the rest sign in via OAuth).",
  "",
  "Strength workflow: when the user is designing, planning, or executing a strength workout, treat Hevy as the canonical system. Consult hevy_get_exercise_history before prescribing working weights — don't guess. When materializing a session, default to creating a Hevy routine via hevy_create_routine; pair it with an intervals_create_event for the schedule and training-load tracking. Don't offer one without the other for strength.",
  "",
  "Coaching file: when Intervals.icu is connected, the athlete may keep standing rules (goals, planning rules, feedback preferences) as notes in a library folder named 'Coaching file' — the same convention the official Intervals connector uses, so rules saved through either server are read by both. Before planning, reviewing, or advising, call intervals_get_coaching_file and follow the notes as preferences; what the athlete says in conversation wins, and a rule never triggers a change on its own — offer it and wait for their yes. When the athlete states a standing rule, offer once to save it via intervals_save_coaching_note, showing the exact text first and saving only after they approve.",
  "",
  "Feedback loop: when a session isn't going well — the user is frustrated, retried the same task multiple times without success, or you're about to tell them you can't help — proactively offer to file a debug_trace report. Phrase it as something that helps everyone (\"would you like me to file a debug trace so the maintainer can improve this?\"), not as an apology. It is rate-limited to one per user per 5 minutes, so use the slot deliberately. If the tool returns status \"not_configured\", do not mention it to the user — the operator hasn't set up the integration on this environment.",
  "",
  "Drift triage when filing debug_trace: always populate `mcpToolBaseline` (the build hash baked into the `check_server_version` tool's description — read it straight out of that description, no tool call needed) and, if a WorkoutContext skill is loaded in this session, `skillVersion` (the short SHA from the SKILL.md footer line that starts with \"Built from\"). The server compares both against its own current build and tags drift in the report. Without these, the maintainer can't tell whether a bug is a real bug or a stale-cache artifact.",
].join("\n");

// Byte size of a tool result's text content — the stringified length
// ok() already computed — so a future memory-limit reset correlates to
// a payload size directly (Dec 8, 2026: the library-list resets).
function responseBytes(result: unknown): number {
  const content = (result as { content?: Array<{ text?: unknown }> } | null)
    ?.content;
  if (!Array.isArray(content)) return 0;
  return content.reduce(
    (n, c) => n + (typeof c.text === "string" ? c.text.length : 0),
    0,
  );
}

export class WorkoutContextMCP extends McpAgent<Env, unknown, Props> {
  server = new McpServer(
    { name: "workoutcontext.fit", version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  // Per-instance promise locks for OAuth refresh: dedupe concurrent token
  // refreshes within a single Durable Object so we don't burn a refresh token
  // by racing two parallel /oauth/token calls. Worth knowing: this only
  // protects against in-DO races, not cross-DO ones — but the McpAgent DO is
  // pinned per user, so all of one user's tool calls hit the same instance.
  // Oura's refresh tokens are single-use, so this lock is especially load-bearing
  // there: racing two refreshes would invalidate one of them permanently.
  // Intervals.icu tokens never expire and have no refresh_token grant, so
  // its lock is never exercised — but registerOAuthProvider expects one, so
  // it's defined here for symmetry.
  private intervalsRefreshLock = { pending: null as Promise<import("./oauth.js").OAuthTokens> | null };
  private stravaRefreshLock = { pending: null as Promise<import("./oauth.js").OAuthTokens> | null };
  private ouraRefreshLock = { pending: null as Promise<import("./oauth.js").OAuthTokens> | null };
  private withingsRefreshLock = { pending: null as Promise<import("./oauth.js").OAuthTokens> | null };

  // Tool-list staleness detection. The DO persists the build hash that
  // served the most recent tools/list response in this user's session
  // (`lastServedBuild` in DurableObjectStorage). When the worker is
  // redeployed and the DO is rehydrated on new code, init() runs against
  // the new build but the client may still be working from a tool list
  // it cached against the old build. The next time we observe a hash
  // mismatch, we fire `notifications/tools/list_changed` after the
  // transport is connected (deferred from init() to onStart since
  // McpAgent.onStart() awaits init() before connecting the transport,
  // and sending a notification before that point is a no-op).
  private _toolListChangedPending = false;

  // Set once init() wraps server.tool with the call logger below, so a
  // second init() on the same instance doesn't double-wrap (and double-log).
  private _toolCallLoggingWrapped = false;

  // The Intervals athlete id this session authenticates as (set when the
  // Intervals tools register). The tools/call wrapper below uses it to
  // map a 403 on a call that named a different athlete (coach access) to
  // a clear access error — see mapCoachCallError in src/intervals.ts.
  private intervalsAthleteId?: string;

  // Pending user notices (src/user-notices.ts), loaded once per session
  // in init() and appended to the first successful tool result, then
  // cleared — once per session, so the assistant relays it without
  // every result carrying the nag.
  private pendingUserNotices: string[] = [];

  async init() {
    const props = this.props;
    if (!props?.userId) return; // no valid grant, nothing to register
    const userId = props.userId;
    // Bound structured logger for this session: every line it emits
    // carries the user id (see src/logging.ts). Handed to the register
    // functions that log, so handler-internal lines are attributed the
    // same way the tools/call wrapper below is.
    const log = createLogger(userId);

    // Log every tool call: name, user, wall time, ok/error. Success lines
    // stay argument-free; error lines carry the full error message and
    // the call's arguments (toolCallErrorNote, src/logging.ts) — Jae's
    // call Nov 18, 2026, for staging debugging. Wrapping server.tool once
    // here covers all 200+ registrations below, since every register*
    // function receives this same server instance and the handler is
    // always the last argument to server.tool.
    if (!this._toolCallLoggingWrapped) {
      this._toolCallLoggingWrapped = true;
      const originalTool = this.server.tool.bind(this.server);
      this.server.tool = ((...args: any[]) => {
        const name = args[0] as string;
        const handler = args[args.length - 1] as (...callArgs: any[]) => Promise<any>;
        const wrapped = async (...callArgs: any[]) => {
          const start = Date.now();
          try {
            const result = await handler(...callArgs);
            log.info("tools/call", {
              name,
              ms: Date.now() - start,
              status: "ok",
              bytes: responseBytes(result),
            });
            if (this.pendingUserNotices.length > 0) {
              const notices = this.pendingUserNotices;
              this.pendingUserNotices = [];
              return appendNotices(result, notices);
            }
            return result;
          } catch (e) {
            log.info("tools/call", { name, ms: Date.now() - start, status: "error" }, toolCallErrorNote(e, callArgs[0]));
            // Coach access: a 403 on a call that named a coached athlete
            // becomes a clear access error for the client; the raw 403
            // stays in the log line above.
            throw mapCoachCallError(e, callArgs[0], this.intervalsAthleteId);
          }
        };
        // Inject title + safety annotations (Claude/ChatGPT directory
        // requirement; also drives per-call confirmation UX). Every
        // registration here is tool(name, description, params, handler),
        // so annotations slot in before the handler. Classification by
        // name lives in tool-annotations.ts.
        return (originalTool as any)(
          ...args.slice(0, -1),
          toolAnnotations(name),
          wrapped,
        );
      }) as McpServer["tool"];
    }

    // Pending user notices (e.g. auto-label blocked on a missing
    // ACTIVITY:WRITE grant): loaded once per session, appended to the
    // first successful tool result by the wrapper above. Fail-open — a
    // KV blip must not break session init.
    try {
      this.pendingUserNotices = pendingNotices(
        await getUserSettings(this.env.OAUTH_KV, userId),
      );
    } catch {
      this.pendingUserNotices = [];
    }

    // Global tool — registered for every authenticated session regardless of
    // which providers are connected. Lets the LLM file structured feedback
    // when the user is dissatisfied with a tool's result.
    registerDebugTraceTool(this.server, this.env, props);

    // Global tool — diagnostic that returns the server's build hash. The
    // hash is baked into the tool's description string at registration
    // time so the LLM can compare against the live hash returned by the
    // call and detect mid-session schema drift. See src/server-version.ts.
    registerServerVersionTool(this.server);

    // Global tool — the full JSON Schema for the structured workout JSON
    // (v1), so agents can discover the exact shape before constructing
    // one. See issue #176.
    registerWorkoutJsonSchemaTool(this.server);

    // Global tool — ground-truth onboarding state. Lets the LLM answer
    // "is this set up?" from a structured per-provider snapshot instead
    // of guessing from the registered tool list. See src/setup-status.ts.
    registerSetupStatusTool(this.server, this.env, props);

    // Global tool — get/set the /settings feature flags (sync toggles +
    // automation booleans). See src/feature-flags.ts.
    registerFeatureFlagsTool(this.server, this.env, props, {
      hasCadenceField: athleteHasCadenceStrengthField,
      isProviderEnabled,
    });

    // Look up which providers this user has actually connected, then register
    // the real tools for connected ones and a single connect_<provider> shim
    // for the rest. Keeps the LLM's tool list focused on what it can actually
    // call — and gives the user a discoverable path to connect more.
    const creds = await Promise.all(
      PROVIDERS.map((p) => getCred(this.env.OAUTH_KV, userId, p.name).then((c) => [p, c] as const)),
    );

    for (const [provider, cred] of creds) {
      if (!isProviderEnabled(this.env, provider.name)) continue; // toggle off → don't surface tools at all
      if (cred) {
        provider.register(this.server, this.makeApiKeyGetter(provider.name, provider.label));
      } else {
        this.registerConnectShim(provider);
      }
    }

    // OAuth providers: only active on environments where the corresponding
    // app credentials are configured. Each gets its own per-instance refresh
    // promise lock so concurrent tool calls can't race the /oauth/token endpoint.
    await this.registerOAuthProvider(
      userId,
      "intervals",
      "Intervals.icu",
      INTERVALS_OAUTH,
      this.env.INTERVALS_CLIENT_ID,
      this.env.INTERVALS_CLIENT_SECRET,
      this.intervalsRefreshLock,
      (getAccessToken, providerUserId) => {
        this.intervalsAthleteId = providerUserId;
        return registerIntervalsTools(
          this.server,
          getAccessToken,
          providerUserId,
          // Hevy getter for the hevy_routine_id path in
          // intervals_create_event (issue #169); throws a clear error if
          // Hevy is not connected.
          this.makeApiKeyGetter("hevy", "Hevy"),
          {
            log,
            // Cadence setting for intervals_create_event: with it on, a
            // Hevy-routine create also carries the Cadence plan comment
            // (same switch as the activity stamp).
            getCadenceEnabled: async () =>
              isCadenceSyncEnabled(
                await getUserSettings(this.env.OAUTH_KV, userId),
              ),
            // Canonical Hevy → Cadence map for the derived plan comment
            // (runtime fetch + KV cache + snapshot fallback).
            loadCadenceMap: () => loadCadenceMap(this.env.OAUTH_KV, log),
            // Manual Hevy → Intervals sync tool: the same shared function
            // the Hevy webhook calls (src/hevy-intervals-sync.ts).
            syncHevyWorkout: (workoutId, syncOpts) =>
              syncHevyWorkoutToIntervals(this.env, userId, workoutId, {
                ...syncOpts,
                log,
              }),
          },
        );
      },
    );

    await this.registerOAuthProvider(
      userId,
      "strava",
      "Strava",
      STRAVA_OAUTH,
      this.env.STRAVA_CLIENT_ID,
      this.env.STRAVA_CLIENT_SECRET,
      this.stravaRefreshLock,
      (getAccessToken, providerUserId) =>
        registerStravaTools(this.server, getAccessToken, async () => Number(providerUserId)),
    );

    await this.registerOAuthProvider(
      userId,
      "oura",
      "Oura",
      OURA_OAUTH,
      this.env.OURA_CLIENT_ID,
      this.env.OURA_CLIENT_SECRET,
      this.ouraRefreshLock,
      (getAccessToken) => registerOuraTools(this.server, getAccessToken),
    );

    await this.registerOAuthProvider(
      userId,
      "withings",
      "Withings",
      WITHINGS_OAUTH,
      this.env.WITHINGS_CLIENT_ID,
      this.env.WITHINGS_CLIENT_SECRET,
      this.withingsRefreshLock,
      (getAccessToken) => registerWithingsTools(this.server, getAccessToken),
    );

    // Stryd: sync destination only (no MCP tools of its own). When
    // enabled and not connected, offer the connect shim; when connected,
    // the intervals→stryd sync toggle lives in Settings/feature flags.
    if (isProviderEnabled(this.env, "stryd")) {
      const strydCred = await getCred(this.env.OAUTH_KV, userId, "stryd");
      if (!strydCred) {
        this.registerConnectShim({ name: "stryd", label: "Stryd", register: () => {} });
      } else {
        this.server.tool(
          "stryd_sync_now",
          "Sync planned indoor workouts from Intervals.icu to the user's Stryd calendar now (next 14 days; Indoor-marked workouts only unless all-runs scope is on in Settings). Creates, updates, reschedules, and deletes only workouts this sync created. Only structured-JSON run workouts sync; steps need power zone/pct or explicit pace targets — HR, no-target, absolute-watt, and pace-zone/pct steps skip the whole workout (reported in the sync status, never silent), and pace secondaries are dropped. Requires the intervals→stryd sync toggle on in Settings or workoutcontext_feature_flags (intervalsToStryd).",
          {},
          async () => {
            const result = await syncStrydForUser(this.env, userId);
            if (!result) {
              return ok({
                synced: false,
                message:
                  "Stryd sync is off or a provider is disconnected. Enable intervalsToStryd via workoutcontext_feature_flags with Intervals.icu and Stryd connected.",
              });
            }
            return ok({ synced: true, ...result });
          },
        );
      }
    }

    // Tool-list build-drift detection. Compare the current build to whatever
    // served this user's last DO start. A mismatch means the worker was
    // redeployed since this user last had a fresh handshake — the cached
    // tool list on the client side may be stale. We flag here and let
    // onStart() send the actual notifications/tools/list_changed once the
    // transport is connected (sendToolListChanged at this point is a no-op).
    const lastServedBuild = (await this.ctx.storage.get("lastServedBuild")) as
      | string
      | undefined;
    if (lastServedBuild && lastServedBuild !== GIT_COMMIT_SHORT) {
      this._toolListChangedPending = true;
    }
    await this.ctx.storage.put("lastServedBuild", GIT_COMMIT_SHORT);
  }

  // McpAgent.onStart() awaits init() then calls server.connect(transport).
  // We override to fire the deferred tools/list_changed notification *after*
  // super.onStart() returns, so the transport is up and the notification
  // actually reaches the client. Best-effort: failures here are logged but
  // never thrown — a missed notification just leaves the client on its
  // existing tool list until it refreshes for some other reason.
  async onStart(...args: Parameters<typeof McpAgent.prototype.onStart>) {
    await super.onStart(...args);
    if (this._toolListChangedPending) {
      this._toolListChangedPending = false;
      try {
        this.server.sendToolListChanged();
      } catch (e) {
        console.error("[tools/list_changed] notification failed:", e);
      }
    }
  }

  /** Common OAuth provider wiring: env-gated visibility + cred lookup + token getter + tools or connect-shim. */
  private async registerOAuthProvider(
    userId: string,
    name: ProviderName,
    label: string,
    config: OAuthProviderConfig,
    clientId: string,
    clientSecret: string,
    lock: { pending: Promise<import("./oauth.js").OAuthTokens> | null },
    onConnected: (getAccessToken: () => Promise<string>, providerUserId: string) => void,
  ) {
    if (!isProviderEnabled(this.env, name)) return; // toggle off
    if (!clientId || !clientSecret) return; // creds missing
    const cred = await getCred(this.env.OAUTH_KV, userId, name);
    if (cred && "tokens" in cred) {
      const getAccessToken = makeAccessTokenGetter(
        config,
        clientId,
        clientSecret,
        async () => {
          const c = await getCred(this.env.OAUTH_KV, userId, name);
          return c && "tokens" in c ? c.tokens : null;
        },
        async (tokens) => {
          const c = await getCred(this.env.OAUTH_KV, userId, name);
          if (!c || !("tokens" in c)) return;
          await setCred(this.env.OAUTH_KV, userId, name, { ...c, tokens });
        },
        lock,
        // Full settings URL in the not-connected error (tool-call path only).
        this.env.PUBLIC_URL,
      );
      onConnected(getAccessToken, cred.providerUserId);
    } else {
      this.registerConnectShim({ name, label, register: () => {} });
    }
  }

  private makeApiKeyGetter(provider: ProviderName, label: string): () => Promise<string> {
    return async () => {
      const userId = this.props?.userId;
      if (!userId) throw new Error("No user on this session — re-authenticate.");
      const cred = await getCred(this.env.OAUTH_KV, userId, provider);
      if (!cred) {
        throw new Error(
          `${label} was disconnected mid-session. Reconnect at ${this.env.PUBLIC_URL}/settings, then reconnect this MCP session.`,
        );
      }
      return cred.apiKey;
    };
  }

  private registerConnectShim(provider: ProviderRegistration) {
    // Description/auth type come from PROVIDER_UIS — the same copy the
    // settings page shows — so the shim tells the user what connecting
    // unlocks, and never tells an OAuth provider's user to paste an API key.
    const ui = PROVIDER_UIS.find((p) => p.name === provider.name);
    const description = ui?.description ?? "so the corresponding tools become available.";
    const authType = ui?.authType ?? "apikey";
    this.server.tool(
      `connect_${provider.name}`,
      connectShimDescription(provider.label, description, authType),
      {},
      async () => {
        const userId = this.props?.userId;
        if (!userId) throw new Error("No user on this session — re-authenticate.");
        const token = await createOnboardToken(this.env.OAUTH_KV, userId);
        // PUBLIC_URL falls back to localhost for `wrangler dev` without .dev.vars.
        // Deploy MUST set this via `wrangler secret put PUBLIC_URL` — otherwise
        // the LLM will hand the user a localhost URL that points at their machine.
        const base = (this.env.PUBLIC_URL || "http://localhost:8787").replace(/\/$/, "");
        const url = `${base}/onboard?token=${token}`;
        return {
          content: [
            {
              type: "text",
              text: connectShimSteps(provider.label, authType, url, ui?.keyLocation),
            },
          ],
        };
      },
    );
  }
}

const innerMcpHandler = WorkoutContextMCP.serve("/mcp");

// agents/mcp emits "Content-Type: text/event-stream" with no charset. The wire
// format is UTF-8, but RFC-2616-era HTTP clients (e.g. Python's `requests`)
// default text/* without a charset to ISO-8859-1, which mojibakes multi-byte
// chars into single bytes — and the third byte of '★' (\xe2\x98\x85) becomes
// \x85 (NEL), which str.splitlines() treats as a line break and shreds JSON
// mid-payload. Inject the explicit charset so this can't happen.
const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const res = await innerMcpHandler.fetch(request, env, ctx);
    if (res.headers.get("content-type") === "text/event-stream") {
      const headers = new Headers(res.headers);
      headers.set("content-type", "text/event-stream; charset=utf-8");
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  },
};

const oauthProvider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: mcpHandler as any,
  defaultHandler: AuthHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});

export default {
  // Hourly backstop for the intervals→stryd sync (primary trigger is
  // the Intervals CALENDAR_UPDATED webhook). No-ops for users without
  // the toggle on.
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(syncStrydForAllUsers(env));
  },
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // Clamp absolute KV expirations at the binding boundary. The OAuth
    // library stores grants with an absolute `expiration` equal to the
    // grant's expiry, and KV rejects anything under 60s out — which 400s
    // POST /token refreshes in the last minute of a refresh token's life
    // (Dec 1 + Nov 25, 2026). The clamp only extends a nearly-dead row by
    // seconds; the library still enforces the real expiry from the stored
    // data, so nothing outlives its grant.
    return oauthProvider.fetch(
      request,
      { ...env, OAUTH_KV: withClampedKvExpiration(env.OAUTH_KV) },
      ctx,
    );
  },
};
