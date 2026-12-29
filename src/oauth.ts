// Reusable OAuth 2.0 client for upstream providers that issue access +
// refresh tokens (Strava, Withings, etc.). The MCP server's *own* OAuth
// provider — the one that issues bearer tokens to MCP clients — is the
// `@cloudflare/workers-oauth-provider` package; this module is a separate
// concern: outbound OAuth to external services.
//
// Per-provider config defines the endpoints, scopes, and identity probe.
// The shared OAuth flow: buildAuthorizeUrl → user consents → callback hands
// us a code → exchangeCode for tokens → fetchIdentity using access token →
// store cred. Refresh-on-demand happens at fetch time (see callers).

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  // ms epoch when accessToken expires; a small lead time (REFRESH_LEAD_MS)
  // is baked in so we never serve a token within seconds of expiry
  expiresAt: number;
}

export interface OAuthIdentity {
  providerUserId: string;
  displayName: string;
}

export interface OAuthProviderConfig {
  /** Display label, e.g. "Strava" */
  label: string;
  /** Authorization endpoint (where the user gets redirected to consent) */
  authorizeUrl: string;
  /** Token exchange / refresh endpoint */
  tokenUrl: string;
  /** Space- or comma-separated scopes string requested at authorize time */
  scopes: string;
  /** Scope separator the provider expects in the URL (Strava=","; Withings=" ") */
  scopeSeparator: string;
  /**
   * Parse a token-endpoint response into normalized {accessToken, refreshToken, expiresAt}.
   * Providers differ on whether expiry is `expires_at` (unix seconds) or `expires_in` (seconds-from-now).
   */
  parseTokenResponse: (body: unknown) => OAuthTokens;
  /**
   * Optional: parse identity directly from the token response if the provider
   * returns the user (Strava does — `athlete.id`, `athlete.firstname` etc).
   * If unset, the caller must follow up with fetchIdentity().
   */
  identityFromTokenResponse?: (body: unknown) => OAuthIdentity | null;
  /**
   * Fetch the upstream identity using a fresh access token. Required when
   * identityFromTokenResponse isn't enough (e.g., refresh responses don't
   * carry identity).
   */
  fetchIdentity: (accessToken: string) => Promise<OAuthIdentity>;
  /**
   * Extra form parameters added to every token endpoint request (both
   * authorization_code exchange and refresh_token rotation). Withings
   * requires `action=requesttoken`, for example.
   */
  extraTokenParams?: Record<string, string>;
}

const REFRESH_LEAD_MS = 60_000; // serve a fresh token if within 60s of expiry

export function buildAuthorizeUrl(
  provider: OAuthProviderConfig,
  clientId: string,
  redirectUri: string,
  state: string,
): string {
  const url = new URL(provider.authorizeUrl);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("approval_prompt", "auto");
  // Use the provider's preferred separator instead of letting URLSearchParams
  // encode each comma — Strava actually requires comma-separated scopes.
  url.searchParams.set("scope", provider.scopes.split(/[,\s]+/).join(provider.scopeSeparator));
  url.searchParams.set("state", state);
  return url.toString();
}

export async function exchangeCode(
  provider: OAuthProviderConfig,
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
): Promise<{ tokens: OAuthTokens; identity: OAuthIdentity | null }> {
  // redirect_uri is required per RFC 6749 §4.1.3 when it was used in the
  // authorization request — and it always was, in buildAuthorizeUrl. Strava
  // is lax about this, but Oura strictly enforces it (returns
  // invalid_request 400 if omitted).
  const body = new URLSearchParams({
    ...(provider.extraTokenParams ?? {}),
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
  const json = await tokenRequest(provider, body);
  return {
    tokens: provider.parseTokenResponse(json),
    identity: provider.identityFromTokenResponse?.(json) ?? null,
  };
}

export async function refreshTokens(
  provider: OAuthProviderConfig,
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    ...(provider.extraTokenParams ?? {}),
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  return provider.parseTokenResponse(await tokenRequest(provider, body));
}

async function tokenRequest(provider: OAuthProviderConfig, body: URLSearchParams): Promise<unknown> {
  const res = await fetch(provider.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${provider.label} token request failed: ${res.status} ${text}`);
  }
  return JSON.parse(text);
}

/** Returns whether the current access token is fresh enough to use as-is. */
export function tokenIsFresh(tokens: OAuthTokens): boolean {
  return Date.now() + REFRESH_LEAD_MS < tokens.expiresAt;
}

/**
 * Build a token-fetch closure suitable for use inside per-DO tool registrations.
 * Caller provides load/save functions for the cred (so the closure stays
 * decoupled from KV layout) and a per-instance lock map to dedupe concurrent
 * refreshes within the same Durable Object.
 *
 * settingsBaseUrl (e.g. env.PUBLIC_URL, no trailing slash) turns the
 * not-connected error into a clickable path with the reconnect-the-session
 * instruction. Only the MCP tool-call path passes it — the sync/webhook
 * callers leave it unset and keep the short message, since their errors
 * are log-only.
 */
export function makeAccessTokenGetter(
  provider: OAuthProviderConfig,
  clientId: string,
  clientSecret: string,
  load: () => Promise<OAuthTokens | null>,
  save: (tokens: OAuthTokens) => Promise<void>,
  lock: { pending: Promise<OAuthTokens> | null },
  settingsBaseUrl?: string,
): () => Promise<string> {
  return async () => {
    const tokens = await load();
    if (!tokens) {
      throw new Error(
        settingsBaseUrl
          ? `${provider.label} is not connected for this user. Reconnect at ${settingsBaseUrl.replace(/\/$/, "")}/settings, then reconnect this MCP session.`
          : `${provider.label} is not connected for this user. Reconnect via /settings.`,
      );
    }
    if (tokenIsFresh(tokens)) return tokens.accessToken;

    if (!lock.pending) {
      lock.pending = (async () => {
        try {
          // Re-load inside the lock: a sibling instance (another DO/session,
          // which this per-instance lock cannot see) may have refreshed and
          // saved while we were loading. Refreshing again with the same
          // refresh token trips Withings' status=601 ("same arguments in
          // less than 10 seconds") and, where tokens rotate, can invalidate
          // the sibling's fresh pair.
          let current = (await load()) ?? tokens;
          if (tokenIsFresh(current)) return current;
          try {
            const refreshed = await refreshTokens(provider, clientId, clientSecret, current.refreshToken);
            // Some providers (Strava) don't always echo the refresh_token on a
            // refresh call — fall back to the existing one so we don't lose it.
            if (!refreshed.refreshToken) refreshed.refreshToken = current.refreshToken;
            await save(refreshed);
            return refreshed;
          } catch (err) {
            // Withings 601 on the token endpoint means a sibling refresh with
            // identical arguments landed <10s ago. Poll for its saved result
            // instead of failing the tool call; only rethrow if nothing
            // fresh appears.
            if (!String(err).includes("601")) throw err;
            // Backoff poll ~15s total (Dec 29, 2026: the flat 5x1s poll
            // outlasted once — sibling save landed after 5s, consistent
            // with KV eventual consistency). Still bounded: a genuinely
            // dead refresh token surfaces within ~15s.
            for (const waitMs of [1000, 1000, 2000, 3000, 4000, 4000]) {
              await new Promise((r) => setTimeout(r, waitMs));
              current = (await load()) ?? current;
              if (tokenIsFresh(current)) return current;
            }
            throw err;
          }
        } finally {
          lock.pending = null;
        }
      })();
    }
    return (await lock.pending).accessToken;
  };
}
