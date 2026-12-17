import assert from "node:assert/strict";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { isApprovedDestinationHost } from "../../packages/contracts/src/index.ts";
import { assertDockerImageId } from "../../scripts/ci/k3d-image-admission.ts";
import type { CleanupRegistrar } from "./cleanup-registrar.ts";
import { jsonLines, requireLogRecord } from "./json-lines.ts";
import { isFullId } from "./k3d-attachment-journal.ts";
import type { createKubernetesClient } from "./kubernetes-real.ts";
import { runDocker, waitForDockerLog } from "./runtime-image-docker.ts";

type Fixture = Pick<ReturnType<typeof createKubernetesClient>, "applyManifest" | "kubectl">;

// The caller owns the disposable platform namespace and its cert-manager Issuer.
export async function startPrivateModel({
  context,
  namespace,
  issuerName,
  network,
  image,
  credential,
  harnessId,
  applyManifest,
  kubectl,
}: Fixture & {
  context: CleanupRegistrar;
  namespace: string;
  issuerName: string;
  network: string;
  image: string;
  credential: string;
  harnessId: "codex" | "openclaw";
}) {
  const name = `private-model-${harnessId}`;
  const metadata = { name, namespace };
  const service = `${name}.${namespace}.svc.cluster.local`;
  const alias = `${name}-alias.${namespace}.svc.cluster.local`;
  const apply = (manifest: object) => applyManifest(JSON.stringify(manifest));

  // Pod and Service ranges are protected even for Template-approved models.
  // Start a peer on the disposable k3d network so the issuer can sign its actual IP.
  assert.match(network, /^k3d-[a-z0-9-]+$/);
  assertDockerImageId(image, "OCC_DOCKER_RUNTIME_IMAGE");
  const salt = randomBytes(16);
  const access = randomUUID();
  const renewed = randomUUID();
  const refresh = randomUUID();
  const digest = (value: string) => scryptSync(value, salt, 32).toString("hex");
  const hashes = { static: digest(credential), access: digest(access), renewed: digest(renewed) };
  const owner = `org.openclaw.test.private-model=${namespace}`;
  const launch = runDocker([
    "run",
    "--detach",
    "--pull=never",
    "--label",
    owner,
    "--network",
    network,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--tmpfs",
    "/fixture:uid=1000,gid=1000,mode=0700",
    "--env",
    "PROBE_ENDPOINT_HOST=0.0.0.0",
    "--env",
    `PROBE_PRIVATE_MODEL_HARNESS=${harnessId}`,
    "--env",
    `PROBE_ENDPOINT_CREDENTIAL_SALT=${salt.toString("hex")}`,
    "--env",
    `PROBE_ENDPOINT_CREDENTIAL_HASHES=${JSON.stringify(hashes)}`,
    "--entrypoint",
    "sh",
    image,
    "-ec",
    "until [ -f /fixture/ready ]; do sleep 0.1; done; exec node /fixture/endpoint.mjs",
  ]);
  context.after(async () => {
    // Cancellation can start teardown before Docker returns the container ID.
    // Even a failed launch can leave a container attached to the k3d network.
    await launch.catch(() => undefined);
    const { stdout } = await runDocker(["ps", "-aq", "--no-trunc", "--filter", `label=${owner}`]);
    const id = stdout.trim();
    if (id) {
      assert.ok(isFullId(id), "Expected one container owned by this private model.");
      await runDocker(["rm", "--force", "--volumes", id]);
    }
  });
  const container = (await launch).stdout.trim();
  assert.ok(isFullId(container));
  const address = await runDocker([
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    container,
  ]);
  const ip = address.stdout.trim();
  assert.ok(isIPv4(ip) && isApprovedDestinationHost(ip), "The model needs a private IPv4 address.");

  // Both names resolve to the same server. Only the first is on the certificate.
  for (const serviceName of [name, name + "-alias"]) {
    await apply({
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: serviceName, namespace },
      spec: { clusterIP: "None", ports: [{ name: "model", port: 8443 }] },
    });
    await apply({
      apiVersion: "discovery.k8s.io/v1",
      kind: "EndpointSlice",
      metadata: {
        name: serviceName,
        namespace,
        labels: {
          "kubernetes.io/service-name": serviceName,
          "endpointslice.kubernetes.io/managed-by": "private-model-fixture",
        },
      },
      addressType: "IPv4",
      ports: [{ name: "model", protocol: "TCP", port: 8443 }],
      endpoints: [{ addresses: [ip], conditions: { ready: true } }],
    });
  }
  await apply({
    apiVersion: "cert-manager.io/v1",
    kind: "Certificate",
    metadata,
    spec: {
      secretName: name,
      dnsNames: [service],
      ipAddresses: [ip],
      issuerRef: { name: issuerName, kind: "Issuer" },
    },
  });

  // Keep the leaf key off the command line and the host filesystem.
  await kubectl(
    "wait",
    "-n",
    namespace,
    "certificate/" + name,
    "--for=condition=Ready",
    "--timeout=120s",
  );
  const put = (command: string, data: Buffer) =>
    runDocker(["exec", "-i", container, "sh", "-ec", command], {}, data);
  for (const [key, file] of [
    ["tls.crt", "cert.pem"],
    ["tls.key", "key.pem"],
  ] as const) {
    const encoded = await kubectl(
      "get",
      "secret",
      name,
      "-n",
      namespace,
      "-o",
      `go-template={{index .data "${key}"}}`,
    );
    await put(`cat > /fixture/${file}`, Buffer.from(encoded, "base64"));
  }
  await put(
    "cat > /fixture/endpoint.mjs && touch /fixture/ready",
    await readFile(new URL("../fixtures/runtime-model-probe-endpoint.mjs", import.meta.url)),
  );
  await waitForDockerLog(container, /"event":"listening"/);

  async function readEvents() {
    const { stdout } = await runDocker(["logs", container]);
    return jsonLines(stdout, { strict: true }).map(requireLogRecord);
  }
  async function checkedRequests() {
    const events = await readEvents();
    for (const event of events) {
      if (event.event === "private-request") {
        const connected = event.caller !== "static";
        assert.equal(event.host, (connected ? service : ip) + ":8443");
        assert.equal(event.method, "POST");
        assert.equal(
          event.path,
          connected && harnessId === "openclaw" ? "/v1/chat/completions" : "/v1/responses",
        );
        assert.equal(event.authenticated, true, "Expected the enrolled Bearer key at the model.");
      }
    }
    return events;
  }
  return {
    access,
    renewed,
    serviceUrl: `https://${service}:8443/v1`,
    ipUrl: `https://${ip}:8443/v1`,
    untrustedUrl: `https://${alias}:8443/v1`,
    unreachableUrl: `https://${service}:9443/v1`,
    prompt: "OCE_PRIVATE_TOOL",
    async authenticatedRequests() {
      return (await readEvents()).filter((event) => event.authenticated).length;
    },
    // The issuer signs in once and mints a distinct bearer token on renewal.
    answerToken({ parameters }: { parameters: URLSearchParams }) {
      const renewal = parameters.get("grant_type") === "refresh_token";
      if (renewal) {
        assert.ok(parameters.get("refresh_token") === refresh);
      } else {
        assert.equal(parameters.get("grant_type"), "authorization_code");
      }
      return Response.json({
        token_type: "Bearer",
        access_token: renewal ? renewed : access,
        refresh_token: refresh,
        expires_in: 3600,
        scope: "inference",
      });
    },
    async assertToolRoundTrip(baseUrl: string, caller: keyof typeof hashes) {
      const host = new URL(baseUrl).host;
      const events = (await checkedRequests()).filter(
        (event) => event.host === host && event.caller === caller,
      );
      const call = events.findLast((event) => event.event === "private-call");
      assert.ok(call, `Model received no tool turn at ${host}.`);
      assert.ok(
        events.some((event) => event.event === "private-result" && event.callId === call.callId),
        `Missing tool output at ${host}.`,
      );
    },
    async assertRejectedCertificate() {
      assert.ok(
        (await checkedRequests()).some(
          (event) => event.event === "tls-error" && event.servername === alias,
        ),
        "Expected a failed TLS handshake for the name missing from the certificate.",
      );
    },
  };
}
