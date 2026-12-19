import test from "node:test";
import assert from "node:assert/strict";
import { makeAccessTokenGetter, type OAuthProviderConfig } from "../src/oauth.ts";

const CONFIG: OAuthProviderConfig = {
  label: "Strava",
  authorizeUrl: "https://www.strava.com/oauth/authorize",
  tokenUrl: "https://www.strava.com/oauth/token",
  scopes: "read,activity:read_all",
  scopeSeparator: ",",
  parseTokenResponse: () => ({
    accessToken: "x",
    refreshToken: "y",
    expiresAt: Date.now() + 3600_000,
  }),
  fetchIdentity: async () => ({ providerUserId: "1", displayName: "Test" }),
};

test("not-connected error without a settings URL keeps the short message", async () => {
  const get = makeAccessTokenGetter(
    CONFIG,
    "id",
    "secret",
    async () => null,
    async () => {},
    { pending: null },
  );
  await assert.rejects(
    get(),
    /Strava is not connected for this user\. Reconnect via \/settings\./,
  );
});

test("not-connected error with a settings URL names the full path and the session reconnect", async () => {
  const get = makeAccessTokenGetter(
    CONFIG,
    "id",
    "secret",
    async () => null,
    async () => {},
    { pending: null },
    "https://workoutcontext.fit",
  );
  await assert.rejects(
    get(),
    /Strava is not connected for this user\. Reconnect at https:\/\/workoutcontext\.fit\/settings, then reconnect this MCP session\./,
  );
});

test("stale load re-checks inside the lock and uses a sibling's fresh token", async () => {
  const stale = { accessToken: "old", refreshToken: "r1", expiresAt: Date.now() - 1000 };
  const fresh = { accessToken: "sibling", refreshToken: "r2", expiresAt: Date.now() + 3600_000 };
  let loads = 0;
  const get = makeAccessTokenGetter(
    CONFIG, "id", "secret",
    async () => (++loads === 1 ? stale : fresh),
    async () => { throw new Error("save must not be called"); },
    { pending: null },
  );
  assert.equal(await get(), "sibling");
});

test("Withings 601 on refresh polls for the sibling's saved token", async () => {
  const stale = { accessToken: "old", refreshToken: "r1", expiresAt: Date.now() - 1000 };
  const fresh = { accessToken: "sibling", refreshToken: "r2", expiresAt: Date.now() + 3600_000 };
  let loads = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ status: 601, error: "Same arguments in less than 10 seconds" }), { status: 200 });
  try {
    const config = {
      ...CONFIG,
      label: "Withings",
      parseTokenResponse: (body: unknown) => {
        const b = body as { status?: number };
        if (b.status !== 0) throw new Error(`Withings: status=${b.status} Same arguments in less than 10 seconds`);
        return fresh;
      },
    };
    const get = makeAccessTokenGetter(
      config, "id", "secret",
      async () => (++loads <= 2 ? stale : fresh),
      async () => {},
      { pending: null },
    );
    assert.equal(await get(), "sibling");
  } finally {
    globalThis.fetch = realFetch;
  }
});
