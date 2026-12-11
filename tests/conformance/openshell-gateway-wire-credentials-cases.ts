import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { OpenShellBackendConfiguration } from "../../packages/contracts/src/index.ts";
import {
  createOpenShellBackend,
  openShellProviderName,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { certificateAuthority, signedLeaf } from "../helpers/certificates.ts";
import { loader, openShellService, type Grpc } from "../helpers/openshell-grpc-sdk.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import {
  addWireService,
  bindWireServer,
  grpc,
  shutdownWireServer,
  type WireRequest,
} from "./openshell-gateway-wire-fixture.ts";
import {
  GrpcOpenShellGatewayClient,
  OpenShellSecretCreateRefusedError,
  OpenShellSecretEndpointUpdateRefusedError,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";

type WireTime = { seconds?: string; nanos?: number };
type CredentialValues = Record<string, { value?: string; expiration_time?: WireTime }>;
type CredentialExportRequest = {
  workspace_scope?: { workspace?: string };
  name?: string;
  credential_keys?: string[];
};

async function operatorExportWireCertificates(t: TestContext) {
  const directory = await temporaryDirectory(t, "openshell-provider-credentials-wire-");
  const ca = await certificateAuthority(directory, { caName: "OpenShell wire test CA", days: 1 });
  const server = await signedLeaf(directory, ca, {
    name: "server",
    commonName: "localhost",
    subjectAltName: "DNS:localhost,IP:127.0.0.1",
    days: 1,
  });
  const operator = await signedLeaf(directory, ca, {
    name: "operator",
    subject: "/CN=wire-client/OU=operator",
    usage: "clientAuth",
    days: 1,
  });
  const provider = new grpc.experimental.FileWatcherCertificateProvider({
    caCertificateFile: ca.caPath,
    certificateFile: server.certPath,
    privateKeyFile: server.keyPath,
    refreshIntervalMs: 60_000,
  });
  return {
    rootCertificatePath: ca.caPath,
    operatorTls: { certificatePath: operator.certPath, privateKeyPath: operator.keyPath },
    serverCredentials: grpc.experimental.createCertificateProviderServerCredentials(
      provider,
      provider,
      false,
    ),
    bearerPath: join(directory, "bearer"),
  };
}

export function registerCredentialsCases(): void {
  test("only the pinned pre-write Secret refusal can release a Client reservation", async () => {
    // Exercise the transport status boundary. The stock Gateway suite covers
    // the request schema and custody side effects.
    const server = new grpc.Server();
    let details =
      "workspace secrets are not enabled; set enable_workspace_secrets after every gateway supports them";
    const refuse: Grpc.handleUnaryCall<Buffer, Buffer> = (_call, callback) => {
      callback({ code: grpc.status.FAILED_PRECONDITION, details });
    };
    server.register<Buffer, Buffer>(
      "/openshell.v1.OpenShell/CreateSecret",
      refuse,
      (bytes) => bytes,
      (bytes) => bytes,
      "unary",
    );
    const port = await bindWireServer(server);
    const client = new GrpcOpenShellGatewayClient({
      endpoint: `http://127.0.0.1:${port}`,
      auth: { mode: "unauthenticated" },
    });
    const create = () =>
      client.createSecret(
        "workspace",
        "client",
        "synthetic",
        ["https://issuer.example/token"],
        {},
        AbortSignal.timeout(2_000),
      );
    try {
      await assert.rejects(create(), OpenShellSecretCreateRefusedError);
      details += " synthetic-private-error";
      await assert.rejects(create(), (error) => {
        assert.ok(error instanceof Error && "grpcStatus" in error);
        assert.equal(error.grpcStatus, grpc.status.FAILED_PRECONDITION);
        assert.ok(!(error instanceof OpenShellSecretCreateRefusedError));
        assert.ok(!error.message.includes("synthetic-private-error"));
        return true;
      });
    } finally {
      client.close();
      await shutdownWireServer(server);
    }
  });

  test("OpenShell distinguishes endpoint refusals from an uncertain mutation without exposing Gateway details", async (t) => {
    const server = new grpc.Server();
    let response = { code: grpc.status.PERMISSION_DENIED, details: "private operator error" };
    const refuse: Grpc.handleUnaryCall<Buffer, Buffer> = (_call, callback) => callback(response);
    server.register<Buffer, Buffer>(
      "/openshell.v1.OpenShell/SetSecretRefreshUse",
      refuse,
      (bytes) => bytes,
      (bytes) => bytes,
      "unary",
    );
    const port = await bindWireServer(server);
    const client = new GrpcOpenShellGatewayClient({
      endpoint: `http://127.0.0.1:${port}`,
      auth: { mode: "unauthenticated" },
    });
    t.after(async () => {
      client.close();
      await shutdownWireServer(server);
    });
    const clear = () =>
      client.setSecretRefreshUse("ws", "client", "secret-id", "5", [], AbortSignal.timeout(2_000));
    await assert.rejects(clear(), new OpenShellSecretEndpointUpdateRefusedError("unauthorized"));

    // The previous Gateway denies an unknown method before gRPC dispatch.
    response.details = "operators may not call supervisor, peer, or unknown methods";
    await assert.rejects(clear(), new OpenShellSecretEndpointUpdateRefusedError("unsupported"));
    response = {
      code: grpc.status.FAILED_PRECONDITION,
      details: "secret endpoint updates are not enabled; set enable_secret_endpoint_updates",
    };
    await assert.rejects(clear(), new OpenShellSecretEndpointUpdateRefusedError("disabled"));
    response.details = "secret resource version is 6, not 5";
    await assert.rejects(clear(), new OpenShellSecretEndpointUpdateRefusedError("stale"));

    // A replay refusal can carry the same status as a version conflict.
    response.details = "request is admitted but has no confirmed replayable success";
    await assert.rejects(clear(), (error) => {
      assert.ok(error instanceof Error && "grpcStatus" in error);
      assert.equal(error.grpcStatus, grpc.status.FAILED_PRECONDITION);
      assert.ok(!(error instanceof OpenShellSecretEndpointUpdateRefusedError));
      assert.ok(!error.message.includes(response.details));
      return true;
    });
  });

  test("OpenShell client serializes v0.1.5 provider updates and detach receipts", async () => {
    const requests: {
      updates: WireRequest<"UpdateProvider">[];
      detaches: WireRequest<"DetachSandboxProvider">[];
      statuses: WireRequest<"GetSandboxProviderStatus">[];
    } = { updates: [], detaches: [], statuses: [] };
    const server = new grpc.Server();
    addWireService(server, {
      UpdateProvider(call, callback) {
        requests.updates.push(call.request);
        const provider = call.request.provider;
        const config = provider?.config;
        callback(null, {
          provider: {
            metadata: {
              name: provider?.metadata?.name,
              labels: { "app.kubernetes.io/managed-by": "openclaw-enterprise" },
              resource_version: "8",
            },
            type: config === undefined ? "oce-openai" : "oce-codex-runtime",
            ...(config === undefined ? {} : { config }),
          },
        });
      },
      DetachSandboxProvider(call, callback) {
        requests.detaches.push(call.request);
        callback(null, {
          detached: true,
          receipt: { receipt_id: "receipt-detach", kind: "PROVIDER_MUTATION_KIND_DETACH" },
        });
      },
      GetSandboxProviderStatus(call, callback) {
        requests.statuses.push(call.request);
        callback(null, {
          status: {
            receipt: { receipt_id: call.request.receipt_id },
            state: "PROVIDER_READINESS_STATE_REVOKED",
            reason: "PROVIDER_READINESS_REASON_UNSPECIFIED",
          },
        });
      },
    });
    const port = await bindWireServer(server);
    const client = new GrpcOpenShellGatewayClient({
      endpoint: `http://127.0.0.1:${port}`,
      auth: { mode: "unauthenticated" },
    });
    try {
      const updated = await client.updateProviderConfig(
        "tenant-workspace",
        "oce-runtime-0000000000000000",
        { node_setup_json: '{"bootstrapToken":"renewed"}' },
        "7",
        AbortSignal.timeout(2_000),
      );
      await client.updateProviderCredentials(
        "tenant-workspace",
        "oce-cs-000000000000000000000000",
        { OPENAI_API_KEY: "wire-rotated-value" },
        AbortSignal.timeout(2_000),
        { OPENAI_API_KEY: "2026-10-01T18:00:00Z" },
      );
      const detached = await client.detachSandboxProvider(
        "tenant-workspace",
        "sandbox-wire",
        "oce-cs-000000000000000000000000",
        AbortSignal.timeout(2_000),
        { expectedResourceVersion: "17", requestId: "expiry-detach-wire" },
      );
      assert.ok(detached);
      const status = await client.getSandboxProviderStatus(
        "tenant-workspace",
        "sandbox-wire",
        "oce-cs-000000000000000000000000",
        AbortSignal.timeout(2_000),
        detached.receiptId,
      );

      // Config reconciliation fences the exact provider version and merges only
      // the renewed setup field.
      const [configUpdate, credentialUpdate] = requests.updates;
      assert.equal(configUpdate?.workspace_scope?.workspace, "tenant-workspace");
      assert.equal(configUpdate?.provider?.metadata?.name, "oce-runtime-0000000000000000");
      assert.equal(configUpdate?.provider?.metadata?.resource_version, "7");
      assert.deepEqual(configUpdate?.provider?.config, {
        node_setup_json: '{"bootstrapToken":"renewed"}',
      });
      assert.ok(configUpdate?.request_id);
      assert.match(configUpdate.request_id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(updated, {
        name: "oce-runtime-0000000000000000",
        type: "oce-codex-runtime",
        labels: { "app.kubernetes.io/managed-by": "openclaw-enterprise" },
        config: { node_setup_json: '{"bootstrapToken":"renewed"}' },
        resourceVersion: "8",
      });
      // Credential rotation retains the existing merge-only request.
      assert.equal(credentialUpdate?.workspace_scope?.workspace, "tenant-workspace");
      assert.equal(credentialUpdate?.provider?.metadata?.name, "oce-cs-000000000000000000000000");
      assert.deepEqual(credentialUpdate?.provider?.credentials, {
        OPENAI_API_KEY: "wire-rotated-value",
      });
      assert.deepEqual(credentialUpdate?.credential_expiration_times, {
        OPENAI_API_KEY: { seconds: "1790877600", nanos: 0 },
      });
      assert.ok(credentialUpdate?.request_id);
      assert.match(credentialUpdate.request_id, /^[0-9a-f-]{36}$/);
      // Detach names the exact Sandbox and provider; status then follows the detach receipt.
      assert.equal(requests.detaches[0]?.workspace_scope?.workspace, "tenant-workspace");
      assert.equal(requests.detaches[0]?.sandbox, "sandbox-wire");
      assert.equal(requests.detaches[0]?.provider, "oce-cs-000000000000000000000000");
      assert.equal(requests.detaches[0]?.expected_resource_version, "17");
      assert.equal(requests.detaches[0]?.request_id, "expiry-detach-wire");
      assert.deepEqual(detached, { receiptId: "receipt-detach", detached: true });
      assert.equal(requests.statuses[0]?.receipt_id, "receipt-detach");
      assert.equal(status.state, "PROVIDER_READINESS_STATE_REVOKED");
      // An empty value would leave the old credential in place, so the client refuses it.
      await assert.rejects(
        client.updateProviderCredentials(
          "tenant-workspace",
          "oce-cs-000000000000000000000000",
          { OPENAI_API_KEY: "" },
          AbortSignal.timeout(2_000),
        ),
        /must be nonempty/,
      );
    } finally {
      client.close();
      await shutdownWireServer(server);
    }
  });

  test(
    "OpenShell operator credential reads isolate mTLS identity, fail closed, and cancel",
    { timeout: 20_000 },
    async (t) => {
      const certificates = await operatorExportWireCertificates(t);
      await writeFile(certificates.bearerPath, "synthetic-bearer");
      const proto = await loader.load(
        join(import.meta.dirname, "../fixtures/openshell-provider-credentials-wire.proto"),
        {
          keepCase: true,
          longs: String,
          enums: String,
          defaults: false,
          oneofs: true,
        },
      );
      const service = openShellService(grpc.loadPackageDefinition(proto));
      const workspace = "credential-export";
      const provider = openShellProviderName("source-fixture");
      const key = "CODEX_ACCESS_TOKEN";
      const expiry = new Date(Date.now() + 3_600_000);
      const expiryWire = { seconds: String(Math.floor(expiry.getTime() / 1000)), nanos: 0 };
      let current = "synthetic-access-first";
      let denyRead = false;
      let readResponse: CredentialValues | undefined;
      let pendingRead = false;
      const received = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      const server = new grpc.Server();
      const handlers: {
        GetProviderCredentials: Grpc.handleUnaryCall<
          CredentialExportRequest,
          { credentials?: CredentialValues }
        >;
      } = {
        GetProviderCredentials(call, callback) {
          assert.equal(call.getAuthContext().sslPeerCertificate?.subject.OU, "operator");
          assert.deepEqual(call.metadata.get("authorization"), []);
          assert.deepEqual(call.request, {
            workspace_scope: { workspace },
            name: provider,
            credential_keys: [key],
          });
          if (pendingRead) {
            call.once("cancelled", () => cancelled.resolve());
            received.resolve();
            return;
          }
          if (denyRead) {
            callback({
              code: grpc.status.PERMISSION_DENIED,
              details: "synthetic-private-provider-error",
            });
          } else {
            callback(null, {
              credentials: readResponse ?? {
                [key]: { value: current, expiration_time: expiryWire },
              },
            });
          }
        },
      };
      server.addService(service, handlers);
      const port = await new Promise<number>((resolve, reject) =>
        server.bindAsync("127.0.0.1:0", certificates.serverCredentials, (error, value) =>
          error ? reject(error) : resolve(value),
        ),
      );
      t.after(() => server.forceShutdown());
      const configuration = {
        endpoint: `https://localhost:${port}`,
        auth: { mode: "bearerTokenFile", path: certificates.bearerPath },
        rootCertificatePath: certificates.rootCertificatePath,
        operatorTls: certificates.operatorTls,
      } satisfies OpenShellBackendConfiguration;
      const signal = AbortSignal.timeout(10_000);
      const backend = createOpenShellBackend({
        id: "openshell",
        type: "openshell",
        configuration,
        drivers: { sandbox: "sandbox" },
      });
      t.after(() => backend.client.close());
      assert.deepEqual(
        await backend.client
          .credentialClientForNamespace(workspace)
          .getProviderCredential(workspace, provider, key, signal),
        { value: current, expirationTime: `${expiry.toISOString().slice(0, 19)}.000000000Z` },
      );
      // Incoming IP-SAN transport must also carry the operator identity without SNI or bearer headers.
      const ipBackend = createOpenShellBackend({
        id: "openshell-ip",
        type: "openshell",
        configuration: { ...configuration, endpoint: `https://127.0.0.1:${port}` },
        drivers: { sandbox: "sandbox" },
      });
      t.after(() => ipBackend.client.close());
      const readCredential = (operationSignal: AbortSignal = signal) =>
        backend.client
          .credentialClientForNamespace(workspace)
          .getProviderCredential(workspace, provider, key, operationSignal);
      assert.equal(
        (
          await ipBackend.client
            .credentialClientForNamespace(workspace)
            .getProviderCredential(workspace, provider, key, signal)
        ).value,
        current,
      );
      assert.equal((await readCredential()).value, "synthetic-access-first");
      current = "synthetic-access-replacement";
      assert.equal((await readCredential()).value, current);
      denyRead = true;
      await assert.rejects(readCredential(), (error) => {
        assert.ok(error instanceof Error && "grpcStatus" in error);
        assert.equal(error.grpcStatus, grpc.status.PERMISSION_DENIED);
        assert.match(error.message, /GetProviderCredentials failed/);
        assert.equal(error.message.includes("synthetic-private-provider-error"), false);
        return true;
      });
      denyRead = false;
      // Fail closed on unexpected selection, unusable values, and malformed declared expiry.
      const unusable: readonly (readonly [CredentialValues, RegExp])[] = [
        [{}, /unexpected credential selection/],
        [{ OTHER_TOKEN: { value: "synthetic-unrequested" } }, /unexpected credential selection/],
        [
          { [key]: { value: current }, OTHER_TOKEN: { value: "synthetic-unrequested" } },
          /unexpected credential selection/,
        ],
        [{ [key]: {} }, /must be a nonempty string/],
        [{ [key]: { value: "" } }, /must be a nonempty string/],
        [
          { [key]: { value: current, expiration_time: { seconds: "1", nanos: -1 } } },
          /invalid credential expiration/,
        ],
        [{ [key]: { value: current, expiration_time: { seconds: "1" } } }, /expired/],
      ];
      for (const [credentials, error] of unusable) {
        readResponse = credentials;
        await assert.rejects(readCredential(), error);
      }
      readResponse = { [key]: { value: current } };
      const exported = await backend.client
        .credentialClientForNamespace(workspace)
        .getProviderCredential(workspace, provider, key, signal);
      assert.deepEqual(
        exported,
        { value: current },
        "credentials without declared expiry remain valid",
      );

      // Cancellation still bounds a pending credential read.
      pendingRead = true;
      const abort = new AbortController();
      const reason = new Error("credential discovery cancelled");
      const pending = readCredential(abort.signal);
      const rejection = assert.rejects(pending, (error) => error === reason);
      await received.promise;
      abort.abort(reason);
      await Promise.all([rejection, cancelled.promise]);
    },
  );

  test("OpenShell mutual TLS rejects insecure endpoints and relative identity paths", () => {
    const options = {
      endpoint: "https://gateway.example.test:443",
      auth: {
        mode: "mutualTls",
        certificatePath: "/operator.crt",
        privateKeyPath: "/operator.key",
      },
    } satisfies ConstructorParameters<typeof GrpcOpenShellGatewayClient>[0];
    for (const endpoint of ["http://gateway.example.test:80", "gateway.example.test:80"]) {
      assert.throws(() => new GrpcOpenShellGatewayClient({ ...options, endpoint }), /HTTPS/);
    }
    for (const path of ["certificatePath", "privateKeyPath"]) {
      assert.throws(
        () =>
          new GrpcOpenShellGatewayClient({
            ...options,
            auth: { ...options.auth, [path]: "relative" },
          }),
        /must be absolute/,
      );
    }
  });
}
