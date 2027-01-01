// Stryd MCP client + OAuth (Jan 1, 2027).
//
// WorkoutContext acts as an MCP client to Stryd's official Endurance MCP
// server (https://mcp.endurance.stryd.com/mcp) to sync planned treadmill
// workouts onto the user's Stryd calendar for incline-adjusted execution
// in the Stryd app. Verified personally Jan 1, 2027: create/update/
// delete/reschedule workout tools, per-segment incline, surface enum,
// request_id idempotency, app rendering.
//
// Auth: OAuth 2.0 authorization code + PKCE against auth.stryd.com with
// dynamic client registration (RFC 7591) — there is no pre-registered
// client id/secret to configure; each deployment origin registers its
// own public client (token_endpoint_auth_method "none") and caches the
// client_id in KV. Scopes: offline_access (refresh) +
// endurance:workouts:write. A Stryd Membership is required server-side;
// without one every tool call is refused, which surfaces as a sync
// error in settings/setup_status.
//
// Every Stryd tool requires a `goal` sentence in the user's own words.
// For background sync the standing instruction is the settings toggle
// label itself (STRYD_SYNC_GOAL).

export const STRYD_MCP_URL = "https://mcp.endurance.stryd.com/mcp";
export const STRYD_AUTH_BASE = "https://auth.stryd.com";
export const STRYD_SCOPES = "offline_access endurance:workouts:write";
export const STRYD_SYNC_GOAL =
  "Sync my planned treadmill workouts from Intervals.icu to Stryd";

export interface StrydTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // ms epoch
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function randomUrlSafe(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64Url(buf);
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64Url(new Uint8Array(digest));
}

// Dynamic client registration. Cached by caller in KV per origin; the
// redirect URI is origin-bound, so staging and prod register separately.
export async function registerStrydClient(
  redirectUri: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchFn(`${STRYD_AUTH_BASE}/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "WorkoutContext",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: STRYD_SCOPES,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Stryd client registration failed: ${res.status} ${text.slice(0, 300)}`);
  }
  const body = JSON.parse(text) as { client_id?: string };
  if (!body.client_id) {
    throw new Error("Stryd client registration returned no client_id");
  }
  return body.client_id;
}

export async function buildStrydAuthorizeUrl(args: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
}): Promise<string> {
  const url = new URL(`${STRYD_AUTH_BASE}/oauth2/auth`);
  url.searchParams.set("client_id", args.clientId);
  url.searchParams.set("redirect_uri", args.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", STRYD_SCOPES);
  url.searchParams.set("state", args.state);
  url.searchParams.set("code_challenge", await pkceChallenge(args.codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", STRYD_MCP_URL);
  return url.toString();
}

function parseTokenResponse(body: unknown): StrydTokens {
  const j = body as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!j.access_token) throw new Error("Stryd token response has no access_token");
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token ?? "",
    expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000,
  };
}

async function tokenRequest(
  params: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<StrydTokens> {
  const res = await fetchFn(`${STRYD_AUTH_BASE}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, resource: STRYD_MCP_URL }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Stryd token request failed: ${res.status} ${text.slice(0, 300)}`);
  }
  return parseTokenResponse(JSON.parse(text));
}

export function exchangeStrydCode(
  args: {
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<StrydTokens> {
  return tokenRequest(
    {
      grant_type: "authorization_code",
      client_id: args.clientId,
      code: args.code,
      redirect_uri: args.redirectUri,
      code_verifier: args.codeVerifier,
    },
    fetchFn,
  );
}

export function refreshStrydTokens(
  args: { clientId: string; refreshToken: string },
  fetchFn: typeof fetch = fetch,
): Promise<StrydTokens> {
  return tokenRequest(
    {
      grant_type: "refresh_token",
      client_id: args.clientId,
      refresh_token: args.refreshToken,
    },
    fetchFn,
  );
}

// === MCP tools/call over Streamable HTTP ====================================

export class StrydMcpError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

let rpcId = 0;

export async function callStrydTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
  opts?: {
    fetchFn?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    maxRetries?: number;
  },
): Promise<Record<string, unknown>> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const sleep =
    opts?.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = opts?.maxRetries ?? 3;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetchFn(STRYD_MCP_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await res.text();
    if (res.status === 429 && attempt < maxRetries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 60_000)
          : 2 ** attempt * 1000;
      await sleep(delayMs);
      continue;
    }
    if (!res.ok) {
      throw new StrydMcpError(
        `Stryd MCP ${name} → ${res.status}: ${text.slice(0, 500)}`,
        res.status,
      );
    }
    // Streamable HTTP may answer JSON or SSE; take the last data: line.
    let payloadText = text.trim();
    if (payloadText.startsWith("event:") || payloadText.includes("\ndata:")) {
      const dataLines = payloadText
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      payloadText = dataLines[dataLines.length - 1] ?? "";
    }
    let rpc: {
      result?: {
        content?: Array<{ type: string; text?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      };
      error?: { message?: string };
    };
    try {
      rpc = JSON.parse(payloadText);
    } catch {
      throw new StrydMcpError(
        `Stryd MCP ${name}: unparseable response ${payloadText.slice(0, 300)}`,
      );
    }
    if (rpc.error) {
      throw new StrydMcpError(
        `Stryd MCP ${name}: ${rpc.error.message ?? JSON.stringify(rpc.error)}`,
      );
    }
    const result = rpc.result ?? {};
    if (result.isError) {
      const msg =
        result.content?.map((c) => c.text ?? "").join(" ") || "tool error";
      lastError = new StrydMcpError(`Stryd MCP ${name}: ${msg.slice(0, 500)}`);
      throw lastError;
    }
    if (result.structuredContent) return result.structuredContent;
    const textContent = result.content?.find((c) => c.text)?.text;
    if (textContent) {
      try {
        return JSON.parse(textContent) as Record<string, unknown>;
      } catch {
        return { text: textContent };
      }
    }
    return {};
  }
  throw lastError ?? new StrydMcpError(`Stryd MCP ${name}: retries exhausted`);
}

export const STRYD_MEMBERSHIP_MESSAGE =
  "Stryd sync requires a Stryd Membership. Your Stryd account doesn't have one (or it has lapsed), so Stryd refused the connection. Start a membership at stryd.com, then connect again.";

// Membership is enforced at Stryd's MCP tool layer, not OAuth: a
// non-member's tokens exchange fine, then every tool call is refused.
// Classify that refusal so connect/sync can say so plainly instead of
// surfacing a raw upstream error. Exact upstream wording is unverified
// (no non-member account to probe with), so match broadly on
// membership/subscription language and 402/403 refusals mentioning it.
export function isStrydMembershipError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return /membership|subscription|not a member|premium/i.test(message);
}

export async function fetchStrydIdentity(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ providerUserId: string; displayName: string }> {
  const who = await callStrydTool(accessToken, "whoami", {}, { fetchFn });
  const id = String(who.user_id ?? who.id ?? "");
  if (!id) throw new Error("Stryd whoami returned no user id");
  const name =
    typeof who.name === "string" && who.name
      ? who.name
      : typeof who.email === "string" && who.email
        ? who.email
        : `Stryd athlete ${id.slice(0, 8)}`;
  return { providerUserId: id, displayName: name };
}
