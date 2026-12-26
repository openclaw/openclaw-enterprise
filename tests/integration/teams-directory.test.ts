import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ChannelDirectoryLookupResponse } from "../../packages/contracts/src/api/resources.ts";
import { createChannelProviders } from "../../apps/controller/src/drivers/channel/index.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import type { PlatformStateStore } from "../../packages/occ/src/index.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { SLACK_ROUTE_NOT_CONFIGURED } from "../helpers/refusal-text.mjs";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  teamsDirectoryProvider,
  teamsDirectoryContext,
  teamsNativeId,
  teamsMemberId,
} from "../helpers/teams-directory.ts";

// The Console's API with OCC TokenService, which keeps channel credentials as Credential
// Sources, and the Teams Driver pointed at the local Microsoft protocol fixture.
async function teamsFixture(
  t: TestContext,
  provider: Awaited<ReturnType<typeof teamsDirectoryProvider>>,
  transport: Parameters<typeof createChannelProviders>[1] = { request: provider.request },
) {
  const secretDriver = createTestSecretDriver({ id: `teams-source-${randomUUID()}` });
  let state: PlatformStateStore | undefined;
  const fixture = await createConsoleAppFixture(t, {
    channelDrivers: createChannelProviders(undefined, transport),
    secretDriver,
    // The fixture's Compute stands in for Kubernetes Gateway delivery of Source values.
    gatewayStartupSourceDelivery: (compute: { id: string }, owner: unknown) =>
      compute.id === "console-compute" && owner instanceof OCCTokenServiceDriver,
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
  });
  await fixture.bootstrap();
  assert.ok(state);
  await installDeviceTokenService(fixture.controller, state, secretDriver);
  const createSource = async (namespaceId: string, name: string, secret: string) => {
    const response = await fixture.request(
      "POST",
      `/namespaces/${namespaceId}/credential-sources`,
      { body: { name, type: "static", secret } },
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.data as {
      id: string;
      ref: { kind: "credential_source"; namespaceId: string; id: string };
    };
  };
  // A successful lookup answers with the documented envelope; its body names any failure.
  const lookup = async (path: string, body: Record<string, unknown>) => {
    const response = await fixture.request("POST", path, { body });
    return fixture.fixtureResponse(
      response,
      200,
      ChannelDirectoryLookupResponse,
      `Teams directory lookup ${JSON.stringify(response.body)}`,
    ).data;
  };
  return { fixture, createSource, lookup };
}

test("Teams rejects an invalid bot password before the Agent deploys", async (t) => {
  const provider = await teamsDirectoryProvider(t);
  provider.routes.set(provider.tokenPath, {
    status: 401,
    body: { error: "invalid_client", error_description: "private Microsoft diagnostic" },
  });
  const { fixture, createSource } = await teamsFixture(t, provider);
  const namespace = await fixture.createNamespace("Teams deployment", { ready: true });
  const password = await createSource(namespace.id, "Teams bot password", "bad-test-password");
  const agent = await fixture.createAgent(
    namespace.id,
    "Teams credential check",
    {
      channels: {
        msteams: {
          enabled: true,
          appId: teamsDirectoryContext.appId,
          tenantId: teamsDirectoryContext.tenantId,
          appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
          authType: "secret",
        },
      },
    },
    {
      executionMode: "dedicated",
      secretBindings: { MSTEAMS_APP_PASSWORD: { source: password.ref, delivery: { type: "env" } } },
    },
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const rejected = await fixture.request("POST", `${path}/deploy`, {
    body: { development: true },
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, "CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED");
  assert.equal(rejected.body.error.details[0].path, "/channels/msteams/appPassword");
  assert.doesNotMatch(
    JSON.stringify(rejected.body),
    /bad-test-password|private Microsoft diagnostic/,
  );
  assert.equal(provider.calls.length, 1);
  const form = new URLSearchParams(provider.calls[0]!.body);
  assert.equal(form.get("scope"), "https://api.botframework.com/.default");
  assert.equal(form.get("client_secret"), "bad-test-password");
  assert.equal((await fixture.request("GET", `${path}/revisions`)).body.data.length, 0);
});

test("Teams deploy check without managed egress refuses before Microsoft", async (t) => {
  const provider = await teamsDirectoryProvider(t);
  // Production composition expects the managed OCC listener; the direct seam must stay unused.
  const { fixture, createSource } = await teamsFixture(t, provider, {
    expectProxy: true,
    request: provider.request,
  });
  const namespace = await fixture.createNamespace("Teams without egress", { ready: true });
  const password = await createSource(namespace.id, "Teams bot password", "synthetic-password");
  const agent = await fixture.createAgent(
    namespace.id,
    "Teams no route",
    {
      channels: {
        msteams: {
          enabled: true,
          appId: teamsDirectoryContext.appId,
          tenantId: teamsDirectoryContext.tenantId,
          appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
          authType: "secret",
        },
      },
    },
    {
      executionMode: "dedicated",
      secretBindings: { MSTEAMS_APP_PASSWORD: { source: password.ref, delivery: { type: "env" } } },
    },
  );
  // A missing route is an Installation conflict for the administrator, not a credential failure.
  const deploy = await fixture.request(
    "POST",
    `/namespaces/${namespace.id}/agents/${agent.id}/deploy`,
    { body: { development: true } },
  );
  assert.equal(deploy.status, 409, JSON.stringify(deploy.body));
  assert.equal(deploy.body.error.message, SLACK_ROUTE_NOT_CONFIGURED);
  assert.equal(provider.calls.length, 0);
});

test("Agent-scoped Teams lookup uses the authorized password and Team roster", async (t) => {
  const provider = await teamsDirectoryProvider(t);
  const { fixture, createSource, lookup } = await teamsFixture(t, provider);
  const namespace = await fixture.createNamespace("Teams lookup", { ready: true });
  // A credential pasted from a file often ends in a newline. The native Teams plugin trims the
  // password, and so do the deploy check and the lookup.
  const password = await createSource(
    namespace.id,
    "Teams app password",
    "synthetic-teams-app-password\n",
  );
  const agent = await fixture.createAgent(namespace.id, "Teams Agent");
  const path = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const body = {
    provider: "msteams",
    sourceId: password.id,
    agentId: agent.id,
    context: teamsDirectoryContext,
  };
  // The fixture serves Graph only with the Graph token it issued for this app, and returns only
  // the selected channel properties: a lookup that skips the token or stops selecting
  // membershipType finds no standard channel here.
  const channelsData = await lookup(path, { ...body, kind: "channels" });
  assert.equal(channelsData.workspaceId, teamsNativeId);
  assert.deepEqual(
    channelsData.candidates.map((candidate) => candidate.name),
    ["General", "Engineering"],
  );
  // The membership entry ID cannot be used as a bot sender allowlist ID.
  const membersData = await lookup(path, { ...body, kind: "users", query: "alex" });
  assert.deepEqual(membersData.candidates, [{ id: teamsMemberId, name: "Alex Chen" }]);
  const oauth = provider.calls.find((call) => call.method === "POST");
  assert.ok(oauth);
  const form = new URLSearchParams(oauth.body);
  assert.equal(form.get("client_secret"), "synthetic-teams-app-password");
  assert.doesNotMatch(
    JSON.stringify([channelsData, membersData]),
    /synthetic-teams-app-password|synthetic-graph-access-token|opaque-membership-id/,
  );
  // A foreign Source must be rejected before any provider credential or directory I/O.
  const other = await fixture.createNamespace("Other Team", { ready: true });
  const foreign = await createSource(other.id, "Foreign password", "synthetic-foreign-password");
  const before = provider.calls.length;
  const denied = await fixture.request("POST", path, {
    body: { ...body, sourceId: foreign.id, kind: "users" },
  });
  // Another Namespace's Source is hidden: the answer is the same as for an unknown Source ID.
  assert.equal(denied.status, 404, JSON.stringify(denied.body));
  assert.equal(denied.body.error.code, "NOT_FOUND");
  assert.equal(provider.calls.length, before);
  // Teams lookup needs the Team: OCC names the missing context field before any Microsoft request.
  const { teamId: _teamId, ...withoutTeam } = teamsDirectoryContext;
  const noTeam = await fixture.request("POST", path, {
    body: { ...body, kind: "users", context: withoutTeam },
  });
  assert.equal(noTeam.status, 400, JSON.stringify(noTeam.body));
  assert.deepEqual(noTeam.body.error.details, [{ path: "/context/teamId", code: "REQUIRED" }]);
  assert.equal(provider.calls.length, before);
});

test("Teams lookup bounds pagination, rejects foreign continuations, and reports missing consent without changing access", async (t) => {
  const provider = await teamsDirectoryProvider(t);
  const { fixture, createSource, lookup } = await teamsFixture(t, provider);
  const namespace = await fixture.createNamespace("Teams directory errors", { ready: true });
  const password = await createSource(
    namespace.id,
    "Teams app password",
    "synthetic-teams-password",
  );
  const agent = await fixture.createAgent(namespace.id, "Teams Agent");
  const path = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const body = {
    provider: "msteams",
    sourceId: password.id,
    configurationId: agent.configurationId,
    context: teamsDirectoryContext,
    kind: "users",
    query: "alex",
  };
  const next = (skip: string) =>
    `https://graph.microsoft.com${provider.path}/members?$skiptoken=${skip}`;
  // Three empty provider pages cannot establish absence. Continue with the same scope.
  provider.routes.set(`${provider.path}/members`, {
    body: { value: [], "@odata.nextLink": next("one") },
  });
  provider.routes.set(`${provider.path}/members?one`, {
    body: { value: [], "@odata.nextLink": next("two") },
  });
  provider.routes.set(`${provider.path}/members?two`, {
    body: { value: [], "@odata.nextLink": next("three") },
  });
  provider.routes.set(`${provider.path}/members?three`, {
    body: { value: [{ id: "membership", userId: teamsMemberId, displayName: "Alex Chen" }] },
  });
  const firstData = await lookup(path, body);
  assert.equal(firstData.complete, false);
  const continuedData = await lookup(path, { ...body, cursor: firstData.nextCursor });
  assert.deepEqual(continuedData.candidates, [{ id: teamsMemberId, name: "Alex Chen" }]);
  // Saved IDs can name people outside the Team. When the bounded pages do not find an ID, the
  // lookup still answers: that ID stays an exact ID without a name, not a directory failure.
  const { query: _query, ...hydrationBody } = body;
  const outsider = "77777777-7777-4777-8777-777777777777";
  const hydratedData = await lookup(path, { ...hydrationBody, ids: [outsider] });
  assert.deepEqual(hydratedData, {
    workspaceId: teamsNativeId,
    candidates: [],
    complete: true,
  });
  // Graph can return more channels than one API result page; continuation must lose none.
  const roster = Array.from({ length: 120 }, (_, index) => ({
    id: `19:channel-${index}@thread.tacv2`,
    displayName: `Channel ${index}`,
    membershipType: "standard",
  }));
  provider.routes.set(`${provider.path}/channels`, { body: { value: roster } });
  const channelBody = { ...body, kind: "channels", query: "" };
  const channelPageData = await lookup(path, channelBody);
  assert.equal(channelPageData.candidates.length, 100);
  const channelRemainderData = await lookup(path, {
    ...channelBody,
    cursor: channelPageData.nextCursor,
  });
  assert.equal(channelRemainderData.complete, true);
  assert.deepEqual(
    [...channelPageData.candidates, ...channelRemainderData.candidates].map(
      (candidate) => candidate.id,
    ),
    roster.map((channel) => channel.id),
  );
  // A full-length Unicode query and Graph skip token must still leave the first page usable.
  const query = "界".repeat(200);
  const skip = "a".repeat(800);
  const channels = `${provider.path}/channels`;
  provider.routes.set(channels, {
    body: {
      value: [{ id: teamsNativeId, displayName: query, membershipType: "standard" }],
      "@odata.nextLink": `https://graph.microsoft.com${channels}?$skiptoken=${skip}`,
    },
  });
  provider.routes.set(`${channels}?${skip}`, { body: { value: [] } });
  const search = { ...channelBody, query };
  const page = await lookup(path, search);
  assert.deepEqual(page.candidates, [{ id: teamsNativeId, name: query }]);
  assert.ok(page.nextCursor);
  const last = await lookup(path, { ...search, cursor: page.nextCursor });
  assert.equal(last.complete, true);
  const before = provider.calls.length;
  const changedQuery = await fixture.request("POST", path, {
    body: { ...channelBody, cursor: page.nextCursor },
  });
  assert.equal(changedQuery.status, 400);
  const changed = await fixture.request("POST", path, {
    body: {
      ...body,
      context: { ...teamsDirectoryContext, teamId: "55555555-5555-4555-8555-555555555555" },
      cursor: firstData.nextCursor,
    },
  });
  // A continuation cursor belongs to one Team; reusing it for another is caller error.
  assert.equal(changed.status, 400, JSON.stringify(changed.body));
  assert.equal(provider.calls.length, before);
  // Graph answers 404 for a Team ID that names no Team the app can see: the caller's teamId is
  // wrong, so the API names that field instead of reporting Microsoft unavailable.
  const unknownTeam = await fixture.request("POST", path, {
    body: {
      ...body,
      context: { ...teamsDirectoryContext, teamId: "55555555-5555-4555-8555-555555555555" },
    },
  });
  assert.equal(unknownTeam.status, 400, JSON.stringify(unknownTeam.body));
  assert.deepEqual(unknownTeam.body.error.details, [
    { path: "/context/teamId", code: "INVALID_VALUE" },
  ]);
  provider.routes.set(`${provider.path}/members`, {
    body: { value: [], "@odata.nextLink": "https://example.com/steal?$skiptoken=one" },
  });
  const foreign = await fixture.request("POST", path, { body });
  assert.equal(foreign.body.error.code, "CHANNEL_DIRECTORY_INVALID_RESPONSE");
  provider.routes.set(`${provider.path}/members`, {
    status: 403,
    body: { error: { message: "synthetic-provider-detail" } },
  });
  const missing = await fixture.request("POST", path, { body });
  assert.equal(missing.body.error.code, "CHANNEL_DIRECTORY_MISSING_SCOPE");
  assert.doesNotMatch(
    JSON.stringify(missing.body),
    /synthetic-provider-detail|synthetic-teams-password/,
  );
  const configuration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(configuration.data.generation, 1);
});
