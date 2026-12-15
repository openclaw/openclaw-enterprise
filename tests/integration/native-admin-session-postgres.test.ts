import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Check } from "typebox/value";

import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { NamespaceSchema } from "../../packages/contracts/src/index.ts";
import { asRecord, isNonEmptyString } from "../../packages/utils/src/index.ts";

import { injectJson as inject } from "../helpers/inject-json.ts";
import {
  publicOrigin,
  nativeBrowserCredential,
  nativeGatewayApiKey,
  requiresPostgres,
  ensureBootstrap,
  startNativeHttpsUpstream,
  trustLocalUpstreamCertificate,
  createApi,
  signIn,
  createNativeAgent,
  nativeGet,
  createAgentPermissionSession,
  listen,
  openNativeWebSocket,
  assertNativeWebSocketRejected,
  assertSocketClosesAfterMutation,
} from "../helpers/native-admin-postgres.ts";
import {
  type LeaseDependencies,
  assertSocketAuditCloseReason,
  parentSessionRow,
  registerLeaseDependencyCases,
  registerLeaseIndependentCookieCase,
  registerLeaseParentAndRestrictionCases,
  registerLeaseReplacementAndRevocationCases,
  registerLeaseStopCase,
  waitForAuditActions,
  waitForAuthorizationDenialAudit,
} from "./native-admin-session-lease-cases.ts";

type ScenarioOptions = NonNullable<
  Parameters<LeaseDependencies["openNativeAdminSocketScenario"]>[2]
>;
type RawNativeAgent = Pick<
  Awaited<ReturnType<typeof createNativeAgent>>,
  "agent" | "revision" | "principal"
> & {
  namespace: unknown;
  native: unknown;
};
type SessionOperator = Omit<Awaited<ReturnType<typeof createAgentPermissionSession>>, "account"> & {
  account: unknown;
};

function isNativeAccess(value: unknown): value is Record<string, unknown> & { origin: string } {
  const access = asRecord(value);
  return access !== undefined && isNonEmptyString(access.origin);
}

async function createSessionTarget(
  api: Awaited<ReturnType<typeof createApi>>,
  session: Awaited<ReturnType<typeof signIn>>,
  upstream: Awaited<ReturnType<typeof startNativeHttpsUpstream>>,
  options: Parameters<typeof createNativeAgent>[3] = {},
) {
  const { namespace, agent, revision, native, principal }: RawNativeAgent = await createNativeAgent(
    api,
    session,
    upstream,
    options,
  );
  assert.ok(Check(NamespaceSchema, namespace), "the fixture must create a Namespace");
  assert.ok(isNativeAccess(native), "native access must return an origin");
  return { namespace, agent, revision, native, principal };
}

async function openNativeAdminSocketScenario(
  t: TestContext,
  label: string,
  options: ScenarioOptions = {},
) {
  await ensureBootstrap(t);
  const upstream = await startNativeHttpsUpstream(t);
  trustLocalUpstreamCertificate(t, upstream.cert);
  const [apiA, apiB] = await Promise.all([
    createApi(t, `${label}-a`, upstream.port),
    createApi(t, `${label}-b`, upstream.port, options),
  ]);
  t.after(() => Promise.allSettled([apiA.app.close(), apiB.app.close()]));
  let session = await signIn(apiA.app);
  let parentSession = await parentSessionRow(apiA);
  const {
    namespace,
    agent,
    revision,
    native,
    principal: administrator,
  } = await createSessionTarget(apiA, session, upstream);
  let principal = administrator;
  let operator: SessionOperator | undefined;
  if (options.mode === "chat") {
    operator = await createAgentPermissionSession(apiA, namespace.id, agent.id, label, ["operate"]);
    session = operator.session;
    principal = operator.principal;
    parentSession = await parentSessionRow(apiA, operator.credentials.email);
  }
  const nativeCookie = session.cookie;
  const port = await listen(apiB.app);
  const socket = await openNativeWebSocket(port, native, nativeCookie);
  t.after(() => socket.destroy());
  assert.equal(upstream.upgrades.length, 1);
  const [upgrade] = upstream.upgrades;
  assert.ok(upgrade, "the upstream must record the socket upgrade");
  assert.equal(
    upgrade.url,
    `/native-browser/namespaces/${namespace.id}/agents/${agent.id}/session/socket`,
  );
  assert.equal(upgrade.headers.origin, native.origin);
  assert.equal(upgrade.headers["x-api-key"], nativeGatewayApiKey);
  assert.equal(
    upgrade.headers["x-openclaw-scopes"],
    options.mode === "chat" ? "operator.sessions.write" : "operator.admin",
  );
  assert.equal(upgrade.headers["x-occ-browser-key"], "server-browser-credential");
  await waitForAuditActions(apiA.pool, namespace.id, agent.id, [
    "openclaw.agents.native_admin.websocket.connect",
  ]);
  return {
    upstream,
    apiA,
    apiB,
    session,
    parentSession,
    namespace,
    agent,
    revision,
    native,
    nativeCookie,
    operator,
    mode: options.mode ?? "admin",
    principal,
    port,
    socket,
  };
}

test(
  "PostgreSQL native admin shared session and HTTP proxy work across two OCC API replicas",
  { ...requiresPostgres, timeout: 30_000 },
  async (t) => {
    await ensureBootstrap(t);
    const upstream = await startNativeHttpsUpstream(t);
    trustLocalUpstreamCertificate(t, upstream.cert);
    const [apiA, apiB] = await Promise.all([
      createApi(t, "a", upstream.port),
      createApi(t, "b", upstream.port),
    ]);
    t.after(() => Promise.allSettled([apiA.app.close(), apiB.app.close()]));
    const session = await signIn(apiA.app);
    const { namespace, agent, revision, native, principal } = await createSessionTarget(
      apiA,
      session,
      upstream,
      { gitCoauthor: true, gatewayManagedMode: true },
    );
    assert.equal(revision.gatewayManagedMode, true);
    assert.equal(native.activeRevisionId, revision.id);
    assert.ok(isNonEmptyString(native.url), "native access must return a URL");
    assert.equal(new URL(native.url).origin, native.origin);
    assert.equal(native.bootstrapUrl, undefined);
    const nativeCookie = session.cookie;
    const proxied = await nativeGet(apiB, native, nativeCookie);
    assert.equal(proxied.statusCode, 200, proxied.body);
    assert.equal(proxied.headers["x-native-upstream"], "reached");
    assert.equal(proxied.headers["set-cookie"], undefined);
    assert.equal(upstream.requests.length, 1);
    const [request] = upstream.requests;
    assert.ok(request, "the upstream must record the proxied request");
    assert.equal(
      request.url,
      `/native-browser/namespaces/${namespace.id}/agents/${agent.id}/settings/profile?tab=devices`,
    );
    assert.equal(request.headers.origin, native.origin);
    assert.equal(request.headers["x-api-key"], nativeGatewayApiKey);
    assert.equal(request.headers.cookie, undefined);

    const contributor = await createAgentPermissionSession(
      apiA,
      namespace.id,
      agent.id,
      "git-credit",
      ["operate"],
    );
    const browserHeaders = {
      host: new URL(native.origin).host,
      origin: native.origin,
      cookie: contributor.session.cookie,
      "x-occ-git-coauthor-name": "Forged Name",
      "x-occ-git-coauthor-email": "forged@example.test",
      "x-occ-git-coauthor-email-verified": "true",
      "x-occ-git-coauthor-assertion": "untrusted",
    };
    const assertCredit = async (expected?: { name: string; email: string }) => {
      const response = await inject(apiB.app, "GET", "/settings/profile", {
        headers: browserHeaders,
      });
      assert.equal(response.statusCode, 200, response.body);
      const received = upstream.requests.at(-1)?.headers;
      assert.ok(received);
      assert.equal(received["x-occ-git-coauthor-name"], undefined);
      assert.equal(received["x-occ-git-coauthor-email"], undefined);
      assert.equal(received["x-occ-git-coauthor-email-verified"], undefined);
      const assertion = received["x-occ-git-coauthor-assertion"];
      if (!expected) {
        assert.equal(assertion, undefined);
        return;
      }
      assert.ok(typeof assertion === "string");
      const envelope = /^v1\.([\w-]+)\.([0-9a-f]{64})$/u.exec(assertion);
      assert.ok(envelope);
      const [, payload, mac] = envelope;
      assert.ok(payload);
      assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")), [
        expected.name,
        expected.email,
      ]);
      assert.equal(
        mac,
        createHmac("sha256", Buffer.from(nativeBrowserCredential, "hex"))
          .update(JSON.stringify(["oce-git-coauthor:v1", received["x-occ-identity"], payload]))
          .digest("hex"),
      );
    };

    // Exercise both states explicitly because the account fixture provisions
    // verified users. The same browser values must never supply either pair.
    const unverified = await apiA.pool.query(
      'UPDATE occ."user" SET email_verified = false WHERE email = $1',
      [contributor.credentials.email],
    );
    assert.equal(unverified.rowCount, 1);
    await assertCredit();
    const contributorName = "José 山田";
    const verified = await apiA.pool.query(
      'UPDATE occ."user" SET name = $1, email_verified = true WHERE email = $2',
      [contributorName, contributor.credentials.email],
    );
    assert.equal(verified.rowCount, 1);
    await assertCredit({ name: contributorName, email: contributor.credentials.email });

    const keyOnly = await inject(apiB.app, "GET", "/", {
      headers: {
        host: new URL(native.origin).host,
        origin: native.origin,
        "x-api-key": "occ_not-a-human-session",
      },
    });
    assert.equal(keyOnly.statusCode, 403, keyOnly.body);

    const port = await listen(apiB.app);
    const upgradesBeforeOriginChecks = upstream.upgrades.length;
    await assertNativeWebSocketRejected(port, native, nativeCookie, { origin: undefined });
    await assertNativeWebSocketRejected(port, native, nativeCookie, { origin: "null" });
    await assertNativeWebSocketRejected(port, native, nativeCookie, { origin: publicOrigin });
    assert.equal(upstream.upgrades.length, upgradesBeforeOriginChecks);

    // Signed account details work in both modes with the saved import mapping.
    const modeChange = await inject(
      apiA.app,
      "PATCH",
      `/namespaces/${namespace.id}/agents/${agent.id}`,
      { session, body: { gatewayManagedMode: false } },
    );
    assert.equal(modeChange.statusCode, 200, modeChange.body);
    await assertCredit({ name: contributorName, email: contributor.credentials.email });
    const unmanaged = await apiA.controller.deployAgent(
      principal.id,
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedHarness,
    );
    assert.equal(unmanaged.gatewayManagedMode, false);
    await apiA.state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(namespace.id, agent.id, revision.id, unmanaged.id),
    );
    await assertCredit({ name: contributorName, email: contributor.credentials.email });

    const limited: SessionOperator = await createAgentPermissionSession(
      apiA,
      namespace.id,
      agent.id,
      "native-admin-read-only",
    );
    const deniedStatus = await inject(
      apiA.app,
      "GET",
      `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
      { session: limited.session },
    );
    assert.equal(deniedStatus.statusCode, 403, deniedStatus.body);
    await waitForAuthorizationDenialAudit(
      apiA.pool,
      namespace.id,
      agent.id,
      "openclaw.agents.native_admin.read",
      limited.principal.id,
    );
  },
);

const leaseDependencies = { openNativeAdminSocketScenario } satisfies LeaseDependencies;

registerLeaseParentAndRestrictionCases(leaseDependencies);
registerLeaseDependencyCases(leaseDependencies);
registerLeaseStopCase(leaseDependencies);

registerLeaseReplacementAndRevocationCases(leaseDependencies);

test(
  "PostgreSQL admin downgrade closes the old socket and reconnects only through chat",
  { ...requiresPostgres, timeout: 30_000 },
  async (t) => {
    const scenario = await openNativeAdminSocketScenario(t, "admin-downgrade");
    const [initialUpgrade] = scenario.upstream.upgrades;
    assert.ok(initialUpgrade, "the upstream must record the initial socket upgrade");
    const nativeSubject = initialUpgrade.headers["x-occ-identity"];
    await assertSocketClosesAfterMutation(scenario.socket, () =>
      scenario.apiA.pool.query<Record<string, unknown>, string[]>(
        `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id, effect)
     VALUES ($1, $2, 'administer', 'agent', $3, 'deny')`,
        [`restriction-${randomUUID()}`, scenario.namespace.id, scenario.agent.id],
      ),
    );
    await assertSocketAuditCloseReason(scenario, "authorization_denied");
    const socket = await openNativeWebSocket(scenario.port, scenario.native, scenario.nativeCookie);
    t.after(() => socket.destroy());
    const reconnected = scenario.upstream.upgrades.at(-1);
    assert.ok(reconnected, "the upstream must record the reconnected socket upgrade");
    assert.equal(
      reconnected.url,
      `/native-browser/namespaces/${scenario.namespace.id}/agents/${scenario.agent.id}/session/socket`,
    );
    assert.equal(reconnected.headers["x-openclaw-scopes"], "operator.sessions.write");
    assert.equal(
      reconnected.headers["x-occ-identity"],
      nativeSubject,
      "downgrade changes authority, not the native identity",
    );
  },
);

registerLeaseIndependentCookieCase(leaseDependencies);
