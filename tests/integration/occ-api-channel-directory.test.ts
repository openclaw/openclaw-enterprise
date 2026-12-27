import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import {
  AgentResponse,
  ChannelDirectoryLookupResponse,
  ErrorResponse,
  CredentialSourceResponse,
  type ChannelDirectoryLookupInput,
  type ChannelDirectoryResult,
  type ChannelDriver,
  type Restriction,
} from "../../packages/contracts/src/index.ts";
import { ChannelDirectoryError, DriverSelectionError } from "../../packages/occ/src/index.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  bootstrapInstallation,
  checkedInjectedBody,
  createConfiguration,
  createInjectedControllerFixture,
  createNamespace,
  injectedRequest,
  readyNamespaceFixture,
  type FixtureRequest,
} from "./occ-api-injected-fixture.ts";

type ProviderResult = Omit<ChannelDirectoryResult, "candidates"> & {
  readonly token?: string;
  readonly candidates: readonly (ChannelDirectoryResult["candidates"][number] & {
    readonly token?: string;
  })[];
};

async function configuredController(
  secretDriver: ReturnType<typeof createTestSecretDriver>,
  qualified: () => boolean = () => true,
) {
  const fixture = await createInjectedControllerFixture(
    {
      secretDriver,
      gatewayStartupSourceDelivery: (compute, owner) =>
        compute.id === "compute-integration" &&
        owner instanceof OCCTokenServiceDriver &&
        qualified(),
    },
    {
      wrapPlatformState: (state) => state,
      invokeApplication(factory, { backendSummaries, ...options }) {
        assert.equal(backendSummaries, undefined);
        return factory(options);
      },
    },
  );
  const request: FixtureRequest = (method, path, options) =>
    injectedRequest(fixture.app, method, path, options);
  return { fixture, request };
}

async function createDirectorySource(
  controller: Awaited<ReturnType<typeof configuredController>>,
  namespaceId: string,
  secretDriver: ReturnType<typeof createTestSecretDriver>,
  token: string,
) {
  const ownerController = controller.fixture.controller;
  const state = controller.fixture.platformState;
  assert(ownerController && state);
  const instanceId = await ownerController.activateTokenServiceInstance(
    "directory-owner",
    randomUUID(),
  );
  const owner = new OCCTokenServiceDriver(
    "directory-owner",
    ownerController.installation.id,
    secretDriver,
    instanceId,
    state,
  );
  ownerController.registerDriver(owner);
  ownerController.selectDriver("token_service", owner.id);
  const created = await controller.request(
    "POST",
    `/namespaces/${namespaceId}/credential-sources`,
    {
      body: {
        name: "directory-bot",
        type: "static",
        secret: token,
      },
    },
  );
  return checkedInjectedBody(created, 201, CredentialSourceResponse).data;
}

test("Channel directory accepts Slack's null terminal cursor without losing prior matches", async () => {
  const secretDriver = createTestSecretDriver();
  const { controller, fixture, namespace } = await readyNamespaceFixture(
    await configuredController(secretDriver),
    "slack-terminal-cursor",
  );
  const source = await createDirectorySource(
    controller,
    namespace.id,
    secretDriver,
    "xoxb-directory-fixture",
  );
  let terminalCursor: null | number = null;
  const listCursors: (string | null)[] = [];
  const listReplies: Response[] = [];
  const driver = new SlackChannelDriver(async (url) => {
    const request = new URL(url instanceof Request ? url.url : url);
    if (request.pathname === "/api/auth.test") {
      return Response.json({ ok: true, bot_id: "BFIXTURE", team_id: "TWORKSPACE" });
    }
    assert.equal(request.pathname, "/api/conversations.list");
    const cursor = request.searchParams.get("cursor");
    listCursors.push(cursor);
    const reply = listReplies.shift();
    if (reply) {
      return reply;
    }
    const secondPage = cursor !== null;
    if (secondPage) {
      assert.equal(cursor, "page-two");
    }
    return Response.json({
      ok: true,
      channels: [
        secondPage ? { id: "CSECOND", name: "ann-second" } : { id: "CFIRST", name: "ann-first" },
      ],
      response_metadata: { next_cursor: secondPage ? terminalCursor : "page-two" },
    });
  });
  assert(fixture.controller, "bootstrap must create the controller");
  fixture.controller.installChannelDrivers([{ provider: "slack", driver }]);
  const path = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const browse = { provider: "slack", sourceId: source.id, kind: "channels" };
  const body = { ...browse, query: "ann" };
  const found = await controller.request("POST", path, { body });
  assert.deepEqual(checkedInjectedBody(found, 200, ChannelDirectoryLookupResponse).data, {
    workspaceId: "TWORKSPACE",
    candidates: [
      { id: "CFIRST", name: "ann-first" },
      { id: "CSECOND", name: "ann-second" },
    ],
    complete: true,
  });
  // Accepting the documented null sentinel must not accept arbitrary cursor types.
  terminalCursor = 7;
  const invalid = await controller.request("POST", path, { body });
  assert.equal(
    checkedInjectedBody(invalid, 503, ErrorResponse).error.code,
    "CHANNEL_DIRECTORY_INVALID_RESPONSE",
  );

  // Browsing returns the cursor to the caller. Only Slack's rejection of that cursor
  // requires a new search; a temporary failure still permits retrying the same page.
  const first = await controller.request("POST", path, { body: browse });
  const { nextCursor } = checkedInjectedBody(first, 200, ChannelDirectoryLookupResponse).data;
  assert.equal(nextCursor, "page-two");
  const continuation = { ...browse, cursor: nextCursor };
  const invalidCursor = () => Response.json({ ok: false, error: "invalid_cursor" });
  listCursors.length = 0;
  listReplies.push(Response.json({ ok: false, error: "internal_error" }), invalidCursor());
  const unavailable = await controller.request("POST", path, { body: continuation });
  assert.equal(
    checkedInjectedBody(unavailable, 503, ErrorResponse).error.code,
    "CHANNEL_DIRECTORY_UNAVAILABLE",
  );
  const expired = await controller.request("POST", path, { body: continuation });
  const error = checkedInjectedBody(expired, 400, ErrorResponse).error;
  assert.equal(error.code, "INVALID_REQUEST");
  assert.deepEqual(error.details, [{ path: "/cursor", code: "INVALID_VALUE" }]);
  assert.deepEqual(listCursors, [nextCursor, nextCursor]);

  // A name search follows Slack's next_cursor within one API request. Its rejection is
  // a provider failure, even when Slack returns the exact cursor it just accepted.
  for (const submitted of [undefined, "page-one", nextCursor]) {
    listCursors.length = 0;
    listReplies.push(
      Response.json({ ok: true, channels: [], response_metadata: { next_cursor: nextCursor } }),
      invalidCursor(),
    );
    const scan = await controller.request("POST", path, {
      body: submitted ? { ...body, cursor: submitted } : body,
    });
    const failure = checkedInjectedBody(scan, 503, ErrorResponse).error;
    assert.equal(failure.code, "CHANNEL_DIRECTORY_UNAVAILABLE");
    assert.deepEqual(failure.details ?? [], []);
    assert.deepEqual(listCursors, [submitted ?? null, nextCursor]);
  }
});

test("Channel directory lookup reaches only the named provider's Driver", async (t) => {
  // Count credential reads: refused lookups must not resolve the Source at all.
  const secretDriver = createTestSecretDriver();
  const reads = t.mock.method(secretDriver, "withValue");
  const { controller, fixture, namespace } = await readyNamespaceFixture(
    await configuredController(secretDriver),
    "channel-provider-dispatch",
  );
  const source = await createDirectorySource(
    controller,
    namespace.id,
    secretDriver,
    "xoxb-provider-dispatch",
  );
  const slackCalls: string[] = [];
  const slack = new SlackChannelDriver(async (url) => {
    const request = new URL(url instanceof Request ? url.url : url);
    slackCalls.push(request.pathname);
    if (request.pathname === "/api/auth.test") {
      return Response.json({ ok: true, bot_id: "BFIXTURE", team_id: "TWORKSPACE" });
    }
    return Response.json({
      ok: true,
      members: [{ id: "U123", name: "member", profile: { display_name: "Member" } }],
      response_metadata: { next_cursor: "" },
    });
  });
  // A second provider's Driver defines its own lookup field: a required `team`.
  const otherInputs: ChannelDirectoryLookupInput[] = [];
  const other: ChannelDriver = {
    id: "other-channel",
    capability: "channel",
    implementation: "test/other-channel",
    enableRouting: () => [],
    directoryContextSchema: () => ({
      type: "object",
      additionalProperties: false,
      required: ["team"],
      properties: { team: { type: "string", pattern: "^T-[A-Z]+$" } },
    }),
    async lookupDirectory(input) {
      otherInputs.push(input);
      if (input.cursor === "foreign") {
        // A rule no schema can express: a cursor issued for another lookup.
        throw new ChannelDirectoryError("invalid_request", [
          { path: "/cursor", code: "INVALID_VALUE", message: "Issued for another Team." },
        ]);
      }
      return { workspaceId: input.context?.team ?? "", candidates: [], complete: true };
    },
  };
  assert(fixture.controller, "bootstrap must create the controller");
  // OCC refuses a lookup schema that is open or that Driver configuration schemas would refuse
  // (malformed keywords, unknown formats, bad patterns) when it installs the set, not per request.
  const closed = { type: "object", additionalProperties: false };
  for (const directoryContextSchema of [
    () => ({ type: "object" }),
    () => ({ ...closed, properties: { team: { type: "string", pattern: "(" } } }),
    () => ({ ...closed, required: "team", properties: { team: { type: "string" } } }),
    () => ({ ...closed, properties: { team: { type: "string", format: "team-reference" } } }),
  ]) {
    assert.throws(
      () =>
        fixture.controller!.installChannelDrivers([
          { provider: "other", driver: { ...other, directoryContextSchema } },
        ]),
      DriverSelectionError,
    );
  }
  fixture.controller.installChannelDrivers([
    { provider: "slack", driver: slack },
    { provider: "other", driver: other },
  ]);
  const path = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const lookup = (body: Record<string, unknown>) =>
    controller.request("POST", path, { body: { sourceId: source.id, kind: "users", ...body } });

  // Clients written before provider selection send no provider; they keep reaching Slack.
  const legacy = await lookup({ query: "mem" });
  assert.deepEqual(checkedInjectedBody(legacy, 200, ChannelDirectoryLookupResponse).data, {
    workspaceId: "TWORKSPACE",
    candidates: [{ id: "U123", name: "member", displayName: "Member" }],
    complete: true,
  });
  assert.deepEqual(slackCalls, ["/api/auth.test", "/api/users.list"]);
  const legacyHydration = await lookup({ ids: ["U123"] });
  assert.equal(legacyHydration.status, 200, JSON.stringify(legacyHydration.body));
  assert.equal(otherInputs.length, 0);
  const readsBeforeRefusals = reads.mock.callCount();

  // A named provider reaches only its own Driver, with the context that Driver defines.
  slackCalls.length = 0;
  const routed = await lookup({ provider: "other", context: { team: "T-OTHER" }, query: "a" });
  assert.equal(
    checkedInjectedBody(routed, 200, ChannelDirectoryLookupResponse).data.workspaceId,
    "T-OTHER",
  );
  assert.deepEqual(
    otherInputs.map(({ context }) => context),
    [{ team: "T-OTHER" }],
  );
  assert.deepEqual(slackCalls, []);

  // OCC checks context against the schema the provider's Driver declares, before any
  // credential resolution or provider call, and names the refused field.
  const refused = async (body: Record<string, unknown>, details: unknown) => {
    const error = checkedInjectedBody(await lookup(body), 400, ErrorResponse).error;
    assert.equal(error.code, "INVALID_REQUEST");
    assert.deepEqual(error.details, details);
  };
  await refused({ provider: "other", query: "a" }, [{ path: "/context/team", code: "REQUIRED" }]);
  await refused({ provider: "other", context: { team: "lowercase" } }, [
    { path: "/context/team", code: "INVALID_FORMAT" },
  ]);
  // Slack declares no lookup fields, with or without an explicit provider.
  for (const provider of [{ provider: "slack" }, {}]) {
    await refused({ ...provider, context: { team: "T-OTHER" }, query: "a" }, [
      { path: "/context", code: "UNKNOWN_FIELD" },
    ]);
  }
  // The API contract refuses a malformed key before OCC or a Driver sees it.
  const malformed = checkedInjectedBody(
    await lookup({ provider: "other", context: { "tenant-id": "x", team: "T-OTHER" } }),
    400,
    ErrorResponse,
  ).error;
  assert.equal(malformed.code, "INVALID_REQUEST");
  assert.equal(otherInputs.length, 1);
  assert.deepEqual(slackCalls, []);
  // One successful routed lookup resolved the Source; no refusal did.
  assert.equal(reads.mock.callCount(), readsBeforeRefusals + 1);

  // A Driver's own refusal keeps its field path and code, never its message.
  const foreign = checkedInjectedBody(
    await lookup({
      provider: "other",
      context: { team: "T-OTHER" },
      query: "a",
      cursor: "foreign",
    }),
    400,
    ErrorResponse,
  ).error;
  assert.equal(foreign.code, "INVALID_REQUEST");
  assert.deepEqual(foreign.details, [{ path: "/cursor", code: "INVALID_VALUE" }]);

  // A provider without an installed Driver is unavailable, not a provider failure.
  const uninstalled = await lookup({ provider: "discord", query: "a" });
  assert.equal(checkedInjectedBody(uninstalled, 501, ErrorResponse).error.code, "NOT_IMPLEMENTED");
  assert.equal(otherInputs.length, 2);
});

test("Slack directory refuses a non-bot Source before sending its value to Slack", async () => {
  const secretDriver = createTestSecretDriver();
  const { controller, fixture, namespace } = await readyNamespaceFixture(
    await configuredController(secretDriver),
    "slack-directory-token-role",
  );
  const unrelatedValue = `unrelated-static-credential-${randomUUID()}`;
  const source = await createDirectorySource(
    controller,
    namespace.id,
    secretDriver,
    unrelatedValue,
  );
  let transportRequests = 0;
  const driver = new SlackChannelDriver(async () => {
    transportRequests += 1;
    return Response.json({ ok: false, error: "invalid_auth" });
  });
  assert(fixture.controller, "bootstrap must create the controller");
  fixture.controller.installChannelDrivers([{ provider: "slack", driver }]);

  // Exact Source authorization permits its use, but does not identify it as a Slack bot token.
  const refused = await controller.request(
    "POST",
    `/namespaces/${namespace.id}/channel-directory/lookup`,
    { body: { sourceId: source.id, kind: "users", query: "member" } },
  );
  const error = checkedInjectedBody(refused, 400, ErrorResponse).error;
  assert.equal(error.code, "CHANNEL_DIRECTORY_CREDENTIALS_REJECTED");
  assert.equal(
    error.message,
    "The channel provider rejected the selected credential. Check it and retry.",
  );
  assert.equal(JSON.stringify(refused.body).includes(unrelatedValue), false);
  assert.equal(transportRequests, 0, "an unrelated credential must never reach Slack transport");
});

test("Channel directory lookup checks the exact edit target and Source before and after resolution", async () => {
  const token = "synthetic-channel-directory-token";
  const secretDriver = createTestSecretDriver({ id: "secret-directory-integration" });
  const originalWithValue = secretDriver.withValue.bind(secretDriver);
  let revokeOnRead: Restriction | undefined;
  let qualified = true;
  const controller = await configuredController(secretDriver, () => qualified);
  const fixture = controller.fixture;
  let custodyReads = 0;
  secretDriver.withValue = (ref, use) =>
    originalWithValue(ref, (value) => {
      custodyReads += 1;
      if (revokeOnRead !== undefined) {
        fixture.state.restrictions.push(revokeOnRead);
        revokeOnRead = undefined;
      }
      return use(value);
    });
  await bootstrapInstallation(controller);
  const namespace = await createNamespace(controller, "channel-directory-api");
  const configuration = await createConfiguration(controller, namespace.id);
  await fixture.markNamespaceReady(namespace.id);
  const source = await createDirectorySource(controller, namespace.id, secretDriver, token);
  const agent = await controller.request("POST", `/namespaces/${namespace.id}/agents`, {
    body: { name: "directory-agent", configurationId: configuration.id },
  });
  const { data: agentData } = checkedInjectedBody(agent, 201, AgentResponse);

  const path = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const body = { provider: "slack", sourceId: source.id, kind: "users", query: "mem" };
  const obsoleteBody = await controller.request("POST", path, {
    body: { secretId: source.id, kind: "users", query: "mem" },
  });
  assert.equal(obsoleteBody.status, 400);
  const secretId = await controller.request("POST", path, {
    body: { ...body, sourceId: "sec_00000000-0000-4000-8000-000000000000" },
  });
  assert.equal(secretId.status, 400, "sourceId accepts only Credential Source IDs");
  const unavailable = await controller.request("POST", path, { body });
  assert.equal(checkedInjectedBody(unavailable, 501, ErrorResponse).error.code, "NOT_IMPLEMENTED");

  let providerCalls = 0;
  let lastProviderInput: ChannelDirectoryLookupInput | undefined;
  let providerResult: ProviderResult = {
    workspaceId: "T123",
    workspaceName: "Example workspace",
    candidates: [{ id: "U123", name: "member", displayName: "Member", token }],
    complete: true,
    token,
  };
  const channelDriver: ChannelDriver = {
    id: "channel-directory-integration",
    capability: "channel",
    enableRouting: () => [],
    implementation: "test-directory",
    directoryContextSchema: () => ({ type: "object", additionalProperties: false, properties: {} }),
    async lookupDirectory(input) {
      providerCalls += 1;
      lastProviderInput = input;
      assert.equal(input.token, token);
      return providerResult;
    },
  };
  assert(fixture.controller, "bootstrap must create the controller");
  fixture.controller.installChannelDrivers([{ provider: "slack", driver: channelDriver }]);
  const expected = {
    workspaceId: "T123",
    workspaceName: "Example workspace",
    candidates: [{ id: "U123", name: "member", displayName: "Member" }],
    complete: true,
  };
  const created = await controller.request("POST", path, { body });
  assert.deepEqual(
    checkedInjectedBody(created, 200, ChannelDirectoryLookupResponse).data,
    expected,
  );
  assert.equal(JSON.stringify(created.body).includes(token), false);
  assert.equal(providerCalls, 1);
  const hydrated = await controller.request("POST", path, {
    body: { provider: "slack", sourceId: source.id, kind: "users", ids: ["U123", "U999"] },
  });
  assert.deepEqual(
    checkedInjectedBody(hydrated, 200, ChannelDirectoryLookupResponse).data,
    expected,
  );
  assert(lastProviderInput);
  assert.deepEqual(lastProviderInput.ids, ["U123", "U999"]);
  const mixed = await controller.request("POST", path, {
    body: { ...body, ids: ["U123"] },
  });
  assert.equal(mixed.status, 400);
  // The body is a union of lookup and hydration shapes. A lookup whose query is too long
  // names only that field, not the fields other shapes require, and only the lookup shape
  // fits, so the message names its bound.
  const longQuery = await controller.request("POST", path, {
    body: { ...body, query: "q".repeat(201) },
  });
  const longQueryError = checkedInjectedBody(longQuery, 400, ErrorResponse).error;
  assert.equal(
    longQueryError.message,
    "The request does not match the operation contract: body /query is too long (expected at most 200 characters).",
  );
  assert.deepEqual(longQueryError.details, [{ path: "/query", code: "TOO_LONG" }]);
  // A string array declared uniqueItems names the rule, not just an unsupported value.
  const repeatedIds = await controller.request("POST", path, {
    body: { provider: "slack", sourceId: source.id, kind: "users", ids: ["U123", "U123"] },
  });
  const repeatedIdsError = checkedInjectedBody(repeatedIds, 400, ErrorResponse).error;
  assert.equal(
    repeatedIdsError.message,
    "The request does not match the operation contract: body /ids has an unsupported value (expected no duplicate items).",
  );
  assert.deepEqual(repeatedIdsError.details, [{ path: "/ids", code: "INVALID_VALUE" }]);
  // At most 20 IDs are hydrated in one request.
  const tooManyIds = await controller.request("POST", path, {
    body: {
      provider: "slack",
      sourceId: source.id,
      kind: "users",
      ids: Array.from({ length: 21 }, (_, index) => `U${index}`),
    },
  });
  const tooManyIdsError = checkedInjectedBody(tooManyIds, 400, ErrorResponse).error;
  assert.equal(
    tooManyIdsError.message,
    "The request does not match the operation contract: body /ids has an unsupported value (expected at most 20 items).",
  );
  assert.deepEqual(tooManyIdsError.details, [{ path: "/ids", code: "INVALID_VALUE" }]);
  // An unknown kind fits no shape, so every shape's problem stays, but the three hydration
  // shapes' identical missing /ids is listed once.
  const unknownKind = await controller.request("POST", path, {
    body: { ...body, kind: "groups" },
  });
  const unknownKindError = checkedInjectedBody(unknownKind, 400, ErrorResponse).error;
  assert.deepEqual(unknownKindError.details, [
    { path: "/kind", code: "INVALID_VALUE" },
    { path: "/agentId", code: "REQUIRED" },
    { path: "/configurationId", code: "REQUIRED" },
    { path: "/ids", code: "REQUIRED" },
    { path: "", code: "INVALID_VALUE" },
  ]);
  assert.deepEqual(
    checkedInjectedBody(
      await controller.request("POST", path, { body: { ...body, agentId: agentData.id } }),
      200,
      ChannelDirectoryLookupResponse,
    ).data,
    expected,
  );
  assert.deepEqual(
    checkedInjectedBody(
      await controller.request("POST", path, {
        body: { ...body, configurationId: configuration.id },
      }),
      200,
      ChannelDirectoryLookupResponse,
    ).data,
    expected,
  );

  // Authorization denials must occur before resolving the selected Source or calling the provider.
  for (const [resourceKind, resourceId, action, editTarget] of [
    ["agent", namespace.id, "create", {}],
    ["agent", agentData.id, "update", { agentId: agentData.id }],
    ["configuration", configuration.id, "update", { configurationId: configuration.id }],
    ["credential_source", source.id, "operate", {}],
  ] as const) {
    const restriction: Restriction = {
      id: `deny-directory-${resourceKind}-${action}`,
      namespaceId: namespace.id,
      resourceKind,
      resourceId,
      action,
      effect: "deny",
    };
    fixture.state.restrictions.push(restriction);
    const readsBefore = custodyReads;
    const callsBefore: number = providerCalls;
    const denied = await controller.request("POST", path, { body: { ...body, ...editTarget } });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(custodyReads, readsBefore);
    assert.equal(providerCalls, callsBefore);
    fixture.state.restrictions.pop();
  }

  // A restriction installed during TokenService custody resolution must still block the provider.
  for (const [resourceKind, resourceId, action, editTarget] of [
    ["agent", agentData.id, "update", { agentId: agentData.id }],
    ["credential_source", source.id, "operate", {}],
  ] as const) {
    revokeOnRead = {
      id: `revoke-directory-after-read-${resourceKind}`,
      namespaceId: namespace.id,
      resourceKind,
      resourceId,
      action,
      effect: "deny",
    };
    const readsBefore = custodyReads;
    const callsBefore: number = providerCalls;
    const denied = await controller.request("POST", path, { body: { ...body, ...editTarget } });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(custodyReads, readsBefore + 1);
    assert.equal(providerCalls, callsBefore);
    fixture.state.restrictions.pop();
  }

  // An unqualified owner/Compute pair is refused before usable Source custody is read.
  qualified = false;
  const beforeQualification = { custodyReads, providerCalls };
  const unqualified = await controller.request("POST", path, { body });
  assert.equal(unqualified.status, 409, JSON.stringify(unqualified.body));
  assert.deepEqual({ custodyReads, providerCalls }, beforeQualification);
  qualified = true;

  providerResult = { workspaceId: "T123", candidates: [], complete: false, nextCursor: "more" };
  const incompleteHydration = await controller.request("POST", path, {
    body: { provider: "slack", sourceId: source.id, kind: "users", ids: ["U123"] },
  });
  assert.equal(
    checkedInjectedBody(incompleteHydration, 503, ErrorResponse).error.code,
    "CHANNEL_DIRECTORY_INVALID_RESPONSE",
  );

  providerResult = { workspaceId: "T123", workspaceName: token, candidates: [], complete: true };
  const echoed = await controller.request("POST", path, { body });
  assert.equal(
    checkedInjectedBody(echoed, 503, ErrorResponse).error.code,
    "CHANNEL_DIRECTORY_INVALID_RESPONSE",
  );
  assert.equal(JSON.stringify(echoed.body).includes(token), false);

  providerResult = { workspaceId: "T123", candidates: [], complete: true, token };
  // Simulate a malformed external Driver reply that omits its required workspace identity.
  Reflect.deleteProperty(providerResult, "workspaceId");
  const invalid = await controller.request("POST", path, { body });
  assert.equal(
    checkedInjectedBody(invalid, 503, ErrorResponse).error.code,
    "CHANNEL_DIRECTORY_INVALID_RESPONSE",
  );
  assert.equal(JSON.stringify(invalid.body).includes(token), false);
});
