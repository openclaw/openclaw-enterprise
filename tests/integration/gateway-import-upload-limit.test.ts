import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { request } from "node:http";
import test, { type TestContext } from "node:test";

import { createFastifyApp } from "../../apps/controller/src/index.ts";
import {
  gatewayImportDestinationBinding,
  gatewayImportDestinationDigest,
  requireGatewayImportSource,
} from "../../packages/occ/src/gateway-import-destination.ts";
import { responseError } from "../conformance/occ-api-security-fixture.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { registerAndSelectDrivers } from "../helpers/development.ts";
import { previewBeforeUpload } from "../helpers/gateway-import-preview.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { modelAdmission } from "./sandbox-driver-installation-fixture.ts";
import {
  createInjectedControllerFixture,
  createProvisioningCapableComputeDriver,
  enrollStaticSource,
  injectedRequest,
  readyNamespaceFixture,
  type FixtureRequest,
} from "./occ-api-injected-fixture.ts";

type PreviewOptions = Pick<Parameters<typeof createInjectedControllerFixture>[0], "modelOptions">;

async function previewFixture(t: TestContext, namespaceName: string, options: PreviewOptions = {}) {
  const fixture = await createInjectedControllerFixture(
    { ...options, computeDriver: createProvisioningCapableComputeDriver() },
    {
      wrapPlatformState: (state) => state,
      invokeApplication(factory, { backendSummaries, ...options }) {
        return factory(backendSummaries === undefined ? options : { ...options, backendSummaries });
      },
    },
  );
  const api: FixtureRequest = (method, path, options) =>
    injectedRequest(fixture.app, method, path, options);
  const { namespace } = await readyNamespaceFixture({ fixture, request: api }, namespaceName);
  const { source } = await enrollStaticSource(
    fixture,
    namespace.id,
    "model",
    randomUUID(),
    "openai",
  );
  async function listener(maxBodyBytes?: number) {
    const app = fixture.createApp(undefined, (options) =>
      createFastifyApp({
        ...options,
        ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
      }),
    );
    t.after(() => app.close());
    return app.listen({ host: "127.0.0.1", port: 0 });
  }
  return { fixture, namespace, source, listener };
}

test("Gateway destination commitments round-trip the reviewed Source and Sandbox", async (t) => {
  const model = await modelAdmission(t);
  const { fixture, namespace, source } = await previewFixture(t, "preview-binding", {
    modelOptions: model.options,
  });
  const controller = fixture.controller;
  assert.ok(controller && fixture.platformState);
  model.install(controller);
  const sandbox = controller.selectedDriver("sandbox");
  const stored = await fixture.platformState.read((state) =>
    state.credentialSources.findCredentialSource(namespace.id, source.id),
  );
  assert.ok(stored?.state === "ready");
  const binding = gatewayImportDestinationBinding(
    namespace.id,
    requireGatewayImportSource(stored),
    sandbox,
  );
  const { id, implementation } = sandbox;
  assert.deepEqual(binding.sandbox, { id, implementation });
  assert.match(binding.sourceBindingDigest, /^[a-f0-9]{64}$/);

  // Independent portable encoding: UTF-8 JSON, sorted keys, no Compute reservation
  // fields or Driver methods. A consumer can verify the same commitment after transport.
  const registration = model.selection.credentialDeliveryRegistration.ref;
  assert.equal(model.selection.credentialDeliveryRegistration.require("sandbox"), sandbox);
  const encoded = JSON.stringify({
    registration: {
      configurationId: registration.configurationId,
      id: registration.id,
      implementation: registration.implementation,
    },
    sandbox: { id, implementation },
    sourceBindingDigest: binding.sourceBindingDigest,
  });
  const expected = createHash("sha256").update(encoded, "utf8").digest("hex");
  const transported = JSON.stringify({
    sourceBindingDigest: binding.sourceBindingDigest,
    sandbox: { implementation, id },
  });
  const received: typeof binding = JSON.parse(transported);
  assert.equal(gatewayImportDestinationDigest(binding, registration), expected);
  // Unspent previews from before the registration pin have a different encoding.
  const previous = JSON.stringify({
    sandbox: { id, implementation },
    sourceBindingDigest: binding.sourceBindingDigest,
  });
  assert.notEqual(expected, createHash("sha256").update(previous, "utf8").digest("hex"));
  assert.equal(gatewayImportDestinationDigest(received, registration), expected);
});

test(
  "Gateway import admits its gzip ceiling to the authorized pre-upload check",
  { timeout: 30_000 },
  async (t) => {
    const { fixture, namespace, source, listener } = await previewFixture(t, "gzip-limit");
    const session = fixture.session;
    const route = `/namespaces/${namespace.id}/agents/import-preview`;
    // Leave the body open and unwritten. A reserved hint or a wait for payload
    // fails the case; neither transport refusal nor unsupported staging needs bytes.
    function headersOnly(address: string, path: string, size: number) {
      return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
        const req = request(
          new URL(path, address),
          {
            method: "POST",
            agent: false,
            signal: AbortSignal.any([t.signal, AbortSignal.timeout(5000)]),
            headers: {
              ...authenticatedHeaders(session),
              host: new URL(session.origin).host,
              expect: "100-continue",
              "content-length": String(size),
              "content-type": path === route ? "application/gzip" : "application/json",
              "x-occ-import-metadata": Buffer.from(
                JSON.stringify({
                  name: "Reviewed Gateway",
                  model: "openai/gpt-5.1",
                  sourceId: source.id,
                }),
              ).toString("base64url"),
            },
          },
          async (res) => {
            try {
              let text = "";
              for await (const chunk of res) {
                text += String(chunk);
              }
              resolve({ status: res.statusCode, body: JSON.parse(text) as unknown });
            } catch (error) {
              reject(error);
            } finally {
              req.destroy();
            }
          },
        );
        req.once("error", reject);
        req.on("information", (info) => {
          if (info.statusCode === 103) {
            req.destroy(new Error("Unexpected upload acceptance"));
          }
        });
        req.flushHeaders();
      });
    }

    const limit = 64 * 1024 * 1024;
    const address = await listener();
    const atLimit = await headersOnly(address, route, limit);
    assert.equal(atLimit.status, 409);
    assert.equal(responseError(atLimit.body).details?.[0]?.message, "unavailable");
    const over = await headersOnly(address, route, limit + 1);
    assert.equal(over.status, 413);
    assert.equal(responseError(over.body).code, "PAYLOAD_TOO_LARGE");
    const ordinary = await headersOnly(address, "/namespaces", 64 * 1024 + 1);
    assert.equal(ordinary.status, 413);
    assert.equal(responseError(ordinary.body).code, "PAYLOAD_TOO_LARGE");

    // An explicit operator ceiling replaces, rather than clamps to, the route default.
    const override = await listener(limit + 1);
    const withinOverride = await headersOnly(override, route, limit + 1);
    assert.equal(withinOverride.status, 409);
    assert.equal(responseError(withinOverride.body).details?.[0]?.message, "unavailable");
    const aboveOverride = await headersOnly(override, route, limit + 2);
    assert.equal(aboveOverride.status, 413);
    assert.equal(responseError(aboveOverride.body).code, "PAYLOAD_TOO_LARGE");
  },
);

test(
  "Gateway import reports an unusable destination before upload",
  { timeout: 30_000 },
  async (t) => {
    const { fixture, namespace, source, listener } = await previewFixture(t, "preview-destination");
    const address = await listener();
    const preview = (sourceId = source.id) =>
      previewBeforeUpload({
        address,
        namespaceId: namespace.id,
        session: fixture.session,
        signal: t.signal,
        metadata: { name: "Reviewed Gateway", model: "openai/gpt-5.1", sourceId },
      });

    // A Source the owner can operate but cannot use for import keeps its own remedy.
    const { source: wrongPreset } = await enrollStaticSource(
      fixture,
      namespace.id,
      "other-model",
      randomUUID(),
      "codex-pat",
    );
    const preset = await preview(wrongPreset.id);
    assert.equal(preset.status, 409);
    assert.match(responseError(preset.body).message, /OpenAI provider preset/);

    // An authorized owner must not send an archive to a controller that cannot freeze its pins.
    const memory = await preview();
    assert.equal(memory.status, 409);
    assert.equal(
      responseError(memory.body).message,
      "Gateway import requires durable preview storage. Use a PostgreSQL-backed Installation.",
    );
    assert.equal(responseError(memory.body).details?.[0]?.message, "unavailable");

    // These stock Driver configurations validate the destination locally. Neither has a
    // protected staging provider; no synthetic reservation can accept the client's archive.
    const controller = fixture.controller;
    assert.ok(controller);
    const unmanaged = createTestKubernetesComputeDriver("compute-preview-unmanaged");
    registerAndSelectDrivers(controller, [unmanaged]);
    const managedMode = await preview();
    assert.equal(managedMode.status, 409);
    assert.equal(
      responseError(managedMode.body).message,
      "Agent setting gatewayManagedMode is not supported by the selected Compute Driver. Select a Compute Driver that supports Gateway managed mode.",
    );
    assert.equal(responseError(managedMode.body).details?.[0]?.message, "unavailable");

    // Runtime storage without Gateway routing is a provisioning failure in its own right.
    // Missing preview storage or staging must not replace the normal Compute diagnostic.
    const unrouted = createTestKubernetesComputeDriver("compute-preview-unrouted", {
      gatewayRuntime: true,
      routed: false,
    });
    registerAndSelectDrivers(controller, [unrouted]);
    const routing = await preview();
    assert.equal(routing.status, 409);
    assert.equal(
      responseError(routing.body).message,
      "The Compute Driver cannot provision this execution mode or gateway configuration.",
    );
  },
);

test(
  "Gateway import Fetch requires the HTTP listener without reading the backup",
  { timeout: 30_000 },
  async (t) => {
    const { fixture, namespace, source, listener } = await previewFixture(t, "preview-transport");
    const route = `/namespaces/${namespace.id}/agents/import-preview`;
    const metadata = { name: "Reviewed Gateway", model: "openai/gpt-5.1", sourceId: source.id };
    const encoded = Buffer.from(JSON.stringify(metadata)).toString("base64url");
    async function fetchPreview(path: string, headers: Record<string, string> = {}) {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const init = {
        method: "POST",
        duplex: "half",
        body,
        headers: {
          ...authenticatedHeaders(fixture.session),
          "content-type": "application/gzip",
          "x-occ-import-metadata": encoded,
          ...headers,
        },
      };
      const result = await fixture.app.fetch(
        new Request(new URL(path, fixture.session.origin), init),
      );
      assert.equal(pulls, 0, path);
      return { status: result.status, error: responseError(await result.json()) };
    }

    // Same session, Source and destination: Fetch needs the listener, while the listener
    // reaches the in-memory store's refusal without a reserved hint or an archive byte.
    const embedded = await fetchPreview(route, { "content-length": "1" });
    assert.equal(
      `${embedded.status} ${embedded.error.code}: ${embedded.error.message}`,
      "400 INVALID_REQUEST: This transport cannot deliver HTTP 103 Early Hints. Send the backup to the controller HTTP listener and wait for the reserved hint before uploading.",
    );
    const direct = await previewBeforeUpload({
      address: await listener(),
      namespaceId: namespace.id,
      session: fixture.session,
      signal: t.signal,
      metadata,
    });
    assert.equal(direct.status, 409);
    assert.equal(
      responseError(direct.body).message,
      "Gateway import requires durable preview storage. Use a PostgreSQL-backed Installation.",
    );

    // The router decodes both the literal and the parameter. A caller-supplied copy of
    // the readiness response header cannot turn a Fetch request into a listener request.
    const encodedRoute = route
      .replace("/ns_", "/%6es_")
      .replace("import-preview", "import-%70review");
    const variant = await fetchPreview(encodedRoute, { "x-occ-import-ready": "reserved" });
    assert.deepEqual(variant, embedded);

    const unexpectedQuery = await fetchPreview(`${encodedRoute}?extra=1`);
    assert.equal(unexpectedQuery.status, 400);
    assert.equal(unexpectedQuery.error.code, "INVALID_REQUEST");
    const malformed = await fetchPreview(route, { "x-occ-import-metadata": "bm90LWpzb24" });
    assert.equal(malformed.status, 400);
    assert.equal(
      malformed.error.message,
      "Supply the encoded Gateway import name, model and Source ID.",
    );

    const member = await fixture.createAuthPrincipal("preview-member");
    assert.ok(member.session);
    fixture.state.identities.push(member.principal);
    const denied = await fetchPreview(route, authenticatedHeaders(member.session));
    assert.equal(denied.status, 403);
    assert.equal(denied.error.code, "FORBIDDEN");

    // Both Namespace grants still do not authorize this member to operate the owner's Source.
    const roleId = "preview-reviewer";
    fixture.state.roles.push({
      id: roleId,
      namespaceId: namespace.id,
      permissions: [
        { action: "create", resourceKind: "agent" },
        { action: "create", resourceKind: "configuration" },
      ],
    });
    fixture.state.bindings.push({
      id: "preview-reviewer-binding",
      subjectKind: "identity",
      subjectId: member.principal.id,
      roleId,
      namespaceId: namespace.id,
    });
    const sourceDenied = await fetchPreview(route, authenticatedHeaders(member.session));
    assert.equal(sourceDenied.status, 403);
    assert.equal(
      sourceDenied.error.message,
      "Not authorized: this needs CredentialSource operate on a CredentialSource this request uses. Ask an Installation administrator to grant it.",
    );

    // A formerly authorized owner's cookie is not an alternative to a live session.
    const signedOut = await fixture.app.fetch(
      new Request(new URL("/api/auth/sign-out", fixture.session.origin), {
        method: "POST",
        headers: authenticatedHeaders(fixture.session),
      }),
    );
    assert.equal(signedOut.status, 200);
    const revoked = await fetchPreview(route);
    assert.equal(revoked.status, 401);
    assert.equal(revoked.error.code, "UNAUTHENTICATED");
  },
);
