import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import {
  Agent,
  buildConnector,
  fetch as consoleFetch,
  type Response,
} from "../../apps/controller/node_modules/undici/index.js";
import { asRecord } from "../../packages/utils/src/index.ts";
import { renderInstallationProfile } from "../../scripts/render-installation-profile.ts";
import { run as runCommand } from "../fixtures/repository-credentials/process.ts";
import { availablePort } from "../helpers/available-port.ts";
import { caAndLeaf } from "../helpers/certificates.ts";
import {
  createKeycloakTestRealm,
  keycloakHostPort,
  keycloakRealmAdmin,
  keycloakRealmRows,
} from "../helpers/ci-keycloak-realm.ts";
import { keycloakAdminRequestUrl } from "../helpers/ci-keycloak-urls.ts";
import { attachKeycloakToK3d } from "../helpers/k3d-postgres-network.ts";
import {
  createKubernetesClient,
  createKubernetesInstallationConfiguration,
  explicitK3dSelection,
  kubectlArguments,
  validateExplicitK3dLoopbackContext,
} from "../helpers/kubernetes-real.ts";
import { ownPortForward } from "../helpers/port-forward-cleanup.ts";
import { installProductionHelmControlPlane } from "../helpers/production-helm-real.ts";
import { tlsPeerCertificate } from "../helpers/tls-peer-certificate.ts";
import { launchTrustingBrowser } from "../helpers/trusted-chromium.ts";
import { readBrowserSession, readKeycloakSecrets } from "./keycloak-session-lifecycle-cases.ts";

// Real end-to-end packaging, Kubernetes, Helm, CoreDNS, TLS database, and 2-realm Keycloak proof:
// exercises `renderInstallationProfile` -> `helm install` -> live `helm upgrade` transitions
// (bootstrap -> legacy single OIDC -> 2-provider OIDC with `legacyCallback` + `client_secret_basic`
// + independent group admission -> provider removal) against the real compiled controller container
// image, `assemble-api-ca` initContainer, `check-api-database-ca.mjs`, separate Kubernetes Secrets,
// `openclaw-enterprise-api-ingress` NetworkPolicy, and real Chromium Playwright sign-in.

const { loadYaml }: { loadYaml: (text: string) => unknown } = createRequire(
  new URL("../../apps/controller/package.json", import.meta.url),
)("@kubernetes/client-node");

const requiredVariables = [
  "OCC_TEST_KEYCLOAK_ISSUER",
  "OCC_TEST_KEYCLOAK_SECRETS_FILE",
  "OCC_TEST_KEYCLOAK_CA_CERT",
  "OCC_TEST_KEYCLOAK_CONSOLE_CERT",
  "OCC_TEST_KEYCLOAK_CONSOLE_KEY",
  "OCC_TEST_KEYCLOAK_CONTAINER",
  "NODE_EXTRA_CA_CERTS",
  "OPENCLAW_ENTERPRISE_CI_STATE",
  "OCC_TEST_KUBERNETES_KUBECONFIG",
  "OCC_TEST_KUBERNETES_CONTEXT",
  "OCC_TEST_PRODUCTION_CONTROLLER_IMAGE",
  "OCC_TEST_PRODUCTION_POSTGRES_IMAGE",
] as const;

const missingEnv = requiredVariables.filter((name) => !process.env[name]);
const requiresPreparedLane =
  missingEnv.length > 0
    ? `requires the prepared keycloak-oidc-k3d lane (${missingEnv.join(", ")}; see docs/testing/kubernetes.md#keycloak-oidc-tests)`
    : false;

const chartDirectory = "deploy/helm/openclaw-enterprise";
const consoleHost = "console.oce.localhost";
const nativeAdminDomain = "agents.oce.localhost";
const databaseCaSecretName = "occ-database-ca";
const databaseServerSecretName = "occ-database-server";
const oidcCaSecretName = "occ-oidc-ca";
const corpSecretName = "occ-corp-oidc";
const partnerSecretName = "occ-partner-oidc";
const ingressPodName = "console-ingress";
const keycloakServiceName = "occ-test-keycloak";
const corednsConfigMapName = "coredns-custom";
const corednsServerKey = "keycloak-oidc.server";

const ingressProxyScript = `
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const target = new URL(process.env.TARGET_URL);
const server = https.createServer(
  {
    cert: fs.readFileSync("/tls/tls.crt"),
    key: fs.readFileSync("/tls/tls.key"),
  },
  (req, res) => {
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, connection: "close" },
        agent: false,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end(String(error?.message ?? error));
    });
    req.pipe(upstream);
  },
);
server.listen(8443, "0.0.0.0");
`.trim();

type JsonRecord = Record<string, unknown>;
type RealmAdmin = { username: string; password: string };

function readRecord(value: unknown, label: string): JsonRecord {
  const object = asRecord(value);
  assert.ok(object, `Expected ${label} object`);
  return object;
}

function readArray(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `Expected ${label} array`);
  return value;
}

function readString(value: unknown, label: string): string {
  assert.ok(typeof value === "string" && value.length > 0, `Expected non-empty ${label} string`);
  return value;
}

function readNumber(value: unknown, label: string): number {
  assert.ok(typeof value === "number" && Number.isFinite(value), `Expected ${label} number`);
  return value;
}

function requiredEnv(name: (typeof requiredVariables)[number]): string {
  return readString(process.env[name], `env ${name}`);
}

function importedImage(
  name: "OCC_TEST_PRODUCTION_CONTROLLER_IMAGE" | "OCC_TEST_PRODUCTION_POSTGRES_IMAGE",
): string {
  const image = requiredEnv(name);
  assert.match(
    image,
    /^\S+@sha256:[a-f0-9]{64}$/,
    `${name} requires an imported immutable digest image`,
  );
  return image;
}

function cookieHeaderFromResponse(response: Response): string {
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.length > 0, "Expected Set-Cookie headers from sign-in response");
  return cookies.map((entry) => entry.split(";", 1)[0]).join("; ");
}

// Use the creation receipt before another request can fail. Compare the
// original header so URL normalization cannot hide an extra path segment.
function createdKeycloakId(response: unknown, issuer: string, collection: "/clients" | "/users") {
  assert.ok(response instanceof globalThis.Response && response.status === 201);
  const prefix = keycloakAdminRequestUrl(issuer, collection) + "/";
  const location = response.headers.get("location");
  assert.ok(location && location.startsWith(prefix), "Unexpected Keycloak creation location");
  const id = location.slice(prefix.length);
  assert.ok(/^[A-Za-z0-9_-]+$/.test(id), "Expected one Keycloak resource ID");
  return id;
}

async function createKeycloakClient(
  cleanup: Pick<TestContext, "after">,
  realmIssuer: string,
  admin: RealmAdmin,
  options: {
    clientId: string;
    clientSecret: string;
    redirectUris: readonly string[];
    includeGroupsMapper?: boolean;
    cleanup?: boolean;
  },
) {
  const protocolMappers = options.includeGroupsMapper
    ? [
        {
          name: "OCE admission groups",
          protocol: "openid-connect",
          protocolMapper: "oidc-group-membership-mapper",
          consentRequired: false,
          config: {
            "claim.name": "groups",
            "full.path": "false",
            "id.token.claim": "true",
            "access.token.claim": "false",
            "userinfo.token.claim": "false",
          },
        },
      ]
    : [];
  const created = await keycloakRealmAdmin(realmIssuer, admin, "POST", "/clients", {
    clientId: options.clientId,
    secret: options.clientSecret,
    enabled: true,
    protocol: "openid-connect",
    publicClient: false,
    bearerOnly: false,
    clientAuthenticatorType: "client-secret",
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    frontchannelLogout: false,
    redirectUris: [...options.redirectUris],
    webOrigins: [],
    attributes: { "pkce.code.challenge.method": "S256" },
    ...(protocolMappers.length > 0 ? { protocolMappers } : {}),
  });
  const id = createdKeycloakId(created, realmIssuer, "/clients");
  if (options.cleanup !== false) {
    cleanup.after(() => keycloakRealmAdmin(realmIssuer, admin, "DELETE", `/clients/${id}`));
  }
  return { id, clientId: options.clientId, clientSecret: options.clientSecret };
}

async function createKeycloakGroup(realmIssuer: string, admin: RealmAdmin, name: string) {
  await keycloakRealmAdmin(realmIssuer, admin, "POST", "/groups", { name });
  const rows = keycloakRealmRows(
    await keycloakRealmAdmin(
      realmIssuer,
      admin,
      "GET",
      `/groups?search=${encodeURIComponent(name)}&exact=true`,
    ),
  );
  const group = rows.find((candidate) => candidate.name === name);
  assert.ok(group, `Expected created Keycloak group ${name}`);
  return { id: group.id, name };
}

async function createKeycloakUser(
  cleanup: Pick<TestContext, "after">,
  realmIssuer: string,
  admin: RealmAdmin,
  options: {
    username: string;
    password: string;
    email: string;
    cleanup?: boolean;
  },
) {
  const created = await keycloakRealmAdmin(realmIssuer, admin, "POST", "/users", {
    username: options.username,
    enabled: true,
    firstName: "Helm",
    lastName: "User",
    email: options.email,
    emailVerified: true,
    credentials: [{ type: "password", value: options.password, temporary: false }],
  });
  const id = createdKeycloakId(created, realmIssuer, "/users");
  if (options.cleanup !== false) {
    cleanup.after(() => keycloakRealmAdmin(realmIssuer, admin, "DELETE", `/users/${id}`));
  }
  return { id, username: options.username, password: options.password };
}

async function renderProfileAuthValues(
  directory: string,
  stage: string,
  options: {
    release: string;
    namespace: string;
    controllerImage: string;
    authBaseUrl: string;
    adminEmail: string;
    recoveryUserId: string;
    passwordSignIn?: "all" | "recovery-only";
    oidc: JsonRecord;
    caSecret?: { secretName: string; key: string };
  },
): Promise<JsonRecord> {
  const inputPath = join(directory, `profile-${stage}.json`);
  const outDir = join(directory, `profile-out-${stage}`);
  const profileInput = {
    controlPlane: {
      releaseName: options.release,
      namespace: options.namespace,
      clusterName: `keycloak-helm-${stage}`,
      controllerImage: options.controllerImage,
      authBaseUrl: options.authBaseUrl,
      agentNativeAdminDomain: nativeAdminDomain,
      adminEmail: options.adminEmail,
      bootstrapCredentialsSecretName: "occ-bootstrap-credentials",
      apiClients: [{ namespace: options.namespace, podLabels: { app: ingressPodName } }],
      databaseCidrs: ["192.0.2.10/32"],
      databaseCa: {
        secretName: databaseCaSecretName,
        key: "ca.pem",
        mountPath: "/etc/openclaw/database-ca",
      },
      clusterCidrs: ["192.0.2.11/32"],
      dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
      gatewayClassName: "eg",
      gatewayApiKeySecretName: "occ-private-gateway-key",
      gatewayTrustedProxyCidrs: ["192.0.2.12/32"],
      pluginStatusProxySourceCidrs: ["192.0.2.13/32"],
      nodeSelector: { "oce-role": "control" },
      metrics: {
        scraperNamespaceLabels: { name: "monitoring" },
        scraperPodLabels: { app: "prometheus" },
      },
      recoveryUserId: options.recoveryUserId,
      ...(options.passwordSignIn === undefined ? {} : { passwordSignIn: options.passwordSignIn }),
      oidc: options.oidc,
      trustedProxy: { preset: "ingress-nginx", cidrs: ["10.42.0.0/16"] },
    },
    runtime: {
      image: options.controllerImage,
      gatewayStorageClassName: "local-path",
      nodeSelector: { "oce-role": "agents" },
      gatewayNodeSelector: { "oce-role": "control" },
      transportSecretPrefix: "openclaw-agent-transport",
    },
    channels: { managedEgress: true, excludedCidrs: ["10.0.0.0/8"] },
  };
  await writeFile(inputPath, JSON.stringify(profileInput, null, 2), { mode: 0o600 });
  const preflight = await renderInstallationProfile({
    profile: "openclaw",
    input: inputPath,
    outDir,
  });
  assert.deepEqual(
    preflight.errors,
    [],
    `Profile preflight failed for ${stage}: ${JSON.stringify(preflight.errors)}`,
  );
  const rendered = readRecord(
    loadYaml(await readFile(join(outDir, "values.yaml"), "utf8")),
    `rendered values (${stage})`,
  );
  const auth = readRecord(rendered.auth, `rendered auth values (${stage})`);
  if (options.caSecret === undefined) {
    return auth;
  }
  return {
    ...auth,
    oidc: {
      ...readRecord(auth.oidc, `rendered auth.oidc (${stage})`),
      caSecretName: options.caSecret.secretName,
      caSecretKey: options.caSecret.key,
    },
  };
}

async function browserApiFetch(
  page: Page,
  path: string,
  options: { method?: string; body?: unknown; sessionKey?: string } = {},
) {
  return page.evaluate(
    async ({ target, method, body, sessionKey }) => {
      const headers: Record<string, string> = {};
      if (sessionKey !== undefined) {
        headers["x-occ-session-key"] = sessionKey;
      }
      if (body !== undefined) {
        headers["content-type"] = "application/json";
      }
      const response = await fetch(target, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const textBody = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(textBody);
      } catch {
        json = null;
      }
      return { status: response.status, json, text: textBody };
    },
    {
      target: path,
      method: options.method ?? "GET",
      body: options.body,
      sessionKey: options.sessionKey,
    },
  );
}

async function signInWithKeycloak(
  page: Page,
  options: {
    origin: string;
    keycloakOrigin: string;
    buttonLabel: string;
    username: string;
    password: string;
    expectedCallbackPath: string;
    expectedResultPath: string;
    verifySignInPage?: (page: Page) => Promise<void>;
  },
) {
  const observedCallbacks: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === options.origin && url.pathname.endsWith("/callback")) {
      observedCallbacks.push(url.pathname);
    }
  });
  await page.goto(`${options.origin}/console/`);
  await options.verifySignInPage?.(page);
  await page.getByRole("button", { name: options.buttonLabel, exact: true }).click();
  await page.waitForURL((url) => url.origin === options.keycloakOrigin, { timeout: 30_000 });
  await page.locator("#username").fill(options.username);
  await page.locator("#password").fill(options.password);
  const resultResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === options.expectedResultPath,
    { timeout: 30_000 },
  );
  await page.locator("#kc-login").click();
  assert.equal((await resultResponse).status(), 200, `${options.buttonLabel} result exchange`);
  await page.waitForURL(
    (url) => url.origin === options.origin && url.pathname.startsWith("/console/"),
    { timeout: 30_000 },
  );
  assert.ok(
    observedCallbacks.includes(options.expectedCallbackPath),
    `Expected callback ${options.expectedCallbackPath}, observed ${JSON.stringify(observedCallbacks)}`,
  );
  const session = await readBrowserSession(page);
  assert.ok(session, `Expected live session after ${options.buttonLabel}`);
  return { page, session };
}

test(
  "Helm installation upgrades from single to multi-provider Keycloak OIDC and removes a provider on k3d",
  { skip: requiresPreparedLane, timeout: 600_000 },
  async (t) => {
    const corpIssuer = requiredEnv("OCC_TEST_KEYCLOAK_ISSUER");
    const keycloakOrigin = new URL(corpIssuer).origin;
    const keycloakHost = new URL(corpIssuer).hostname;
    const keycloakContainer = requiredEnv("OCC_TEST_KEYCLOAK_CONTAINER");
    const secrets = readKeycloakSecrets(
      JSON.parse(await readFile(requiredEnv("OCC_TEST_KEYCLOAK_SECRETS_FILE"), "utf8")),
    );
    const keycloakCaPem = await readFile(requiredEnv("OCC_TEST_KEYCLOAK_CA_CERT"), "utf8");
    const consoleCertPem = await readFile(requiredEnv("OCC_TEST_KEYCLOAK_CONSOLE_CERT"), "utf8");
    const consoleKeyPem = await readFile(requiredEnv("OCC_TEST_KEYCLOAK_CONSOLE_KEY"), "utf8");
    const controllerImage = importedImage("OCC_TEST_PRODUCTION_CONTROLLER_IMAGE");
    const postgresImage = importedImage("OCC_TEST_PRODUCTION_POSTGRES_IMAGE");

    const selectionInput = explicitK3dSelection();
    await validateExplicitK3dLoopbackContext(selectionInput);
    const kubeconfigPath = readString(selectionInput.kubeconfigPath, "kubeconfigPath");
    const kubernetesContext = readString(selectionInput.kubernetesContext, "kubernetesContext");
    const selection = { kubeconfigPath, kubernetesContext };
    const state = readRecord(
      JSON.parse(await readFile(requiredEnv("OPENCLAW_ENTERPRISE_CI_STATE"), "utf8")),
      "prepared state",
    );
    assert.equal(state.lane, "keycloak-oidc-k3d");
    const owner = readString(state.prefix, "prepared owner");
    const clusters = readArray(state.resources, "prepared resources")
      .map((item) => readRecord(item, "resource"))
      .filter((item) => item.kind === "k3d-cluster" && item.status === "ready");
    assert.equal(clusters.length, 1);
    const cluster = readRecord(clusters[0], "prepared cluster");
    assert.equal(cluster.owner, owner);
    assert.equal(cluster.kubeconfig, kubeconfigPath);
    assert.equal(`k3d-${readString(cluster.name, "cluster name")}`, kubernetesContext);
    const preparedEnv = readRecord(state.env, "prepared environment");
    assert.equal(preparedEnv.OCC_TEST_KUBERNETES_CONTEXT, kubernetesContext);
    assert.equal(preparedEnv.OCC_TEST_KUBERNETES_KUBECONFIG, kubeconfigPath);

    const suffix = randomBytes(4).toString("hex");
    const system = `oce-oidc-helm-${suffix}`;
    const release = `oidc-${suffix}`;
    // Drain every cleanup callback in LIFO order inside one t.after hook because
    // Node runs separate t.after hooks in FIFO order and stops on the first throw.
    const cleanups: (() => Promise<unknown> | unknown)[] = [];
    const registerCleanup = (cleanup: () => Promise<unknown> | unknown) => {
      cleanups.push(cleanup);
    };
    const cleanupContext: Pick<TestContext, "after"> = {
      after(fn) {
        if (fn !== undefined) {
          assert.ok(fn.length < 2, "Callback-style after hooks are not supported in cleanup stack");
          registerCleanup(() => fn(t, () => undefined));
        }
      },
    };
    let closing = false;
    let acquiring: Promise<unknown> | undefined;
    const checkActive = () => {
      t.signal.throwIfAborted();
      assert.ok(!closing, "Keycloak fixture is closing");
    };
    // Setup is serial. Track each acquisition through verification and cleanup
    // registration, even if the test times out before the reply arrives.
    async function acquire<T>(start: () => Promise<T>): Promise<T> {
      checkActive();
      const pending = start();
      acquiring = pending;
      const result = await pending;
      checkActive();
      return result;
    }
    t.after(async () => {
      closing = true;
      // The setup caller keeps the original failure. Wait for late ownership
      // information before taking the cleanup snapshot.
      await acquiring?.catch(() => {});
      const errors: unknown[] = [];
      for (const cleanup of [...cleanups].reverse()) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "multi-OIDC Helm test cleanup failed");
      }
    });

    const directory = await acquire(async () => {
      const path = await mkdtemp(join(tmpdir(), "oce-multi-oidc-helm-"));
      registerCleanup(() => rm(path, { recursive: true, force: true }));
      return path;
    });
    const ownedNamespaces = new Map<string, string>();
    const secretValues: string[] = [
      secrets.admin.password,
      secrets.clientSecret,
      ...Object.values(secrets.users).map((user) => user.password),
    ];
    const createSecretValue = () => {
      const value = randomBytes(32).toString("hex");
      secretValues.push(value);
      return value;
    };
    const redact = (value: string) =>
      secretValues.reduce(
        (text, item) => (item ? text.replaceAll(item, "[redacted]") : text),
        value,
      );

    const run = async (
      command: string,
      args: readonly string[],
      options: {
        cwd?: string;
        env?: NodeJS.ProcessEnv;
        input?: string | Buffer | undefined;
        privateInput?: boolean;
        timeout?: number;
        signal?: AbortSignal;
      } = {},
    ) => {
      const executables: Record<string, string | undefined> = {
        helm: process.env.OCC_HELM_BIN,
        kubectl: process.env.OCC_KUBECTL_BIN,
      };
      const result = readRecord(
        await runCommand(executables[command] ?? command, [...args], {
          env: process.env,
          timeout: 180_000,
          ...options,
          allowFailure: true,
        }),
        "command result",
      );
      const code = result.code;
      const stderr = typeof result.stderr === "string" ? result.stderr : "";
      const stdout = typeof result.stdout === "string" ? result.stdout : "";
      assert.equal(
        code,
        0,
        options.privateInput
          ? `${command} failed with private input`
          : redact(`${command}: ${stderr}`),
      );
      return stdout;
    };

    const kubectl = (...args: string[]) => run("kubectl", kubectlArguments(selection, args));
    const helmScope = [
      "--kubeconfig",
      selection.kubeconfigPath,
      "--kube-context",
      selection.kubernetesContext,
      "--namespace",
      system,
    ];
    const kubernetes = createKubernetesClient({
      selection,
      kubectl,
      waitTimeoutMs: 180_000,
      waitIntervalMs: 1_000,
    });
    const { waitFor } = kubernetes;
    const apply = (object: object, privateInput = false) =>
      run("kubectl", kubectlArguments(selection, ["apply", "-f", "-"]), {
        input: JSON.stringify(object),
        privateInput,
      });
    const createSecret = (name: string, stringData: Record<string, string>) =>
      acquire(() =>
        apply(
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: { name, namespace: system, labels: { "oce-test": suffix } },
            stringData,
          },
          true,
        ),
      );

    // Inspect the selected cluster before creating anything. A pre-existing
    // server block belongs to its operator, even when its contents happen to match.
    const dnsArgs = ["-n", "kube-system", "configmap", corednsConfigMapName];
    const oldMap = (await kubectl("get", ...dnsArgs, "--ignore-not-found", "-o", "json")).trim();
    const prior = oldMap ? readRecord(JSON.parse(oldMap), "existing coredns-custom") : undefined;
    if (prior) {
      for (const field of ["data", "binaryData"]) {
        const entries: JsonRecord = prior[field] == null ? {} : readRecord(prior[field], field);
        assert.ok(!Object.hasOwn(entries, corednsServerKey), "CoreDNS fixture key is occupied");
      }
    }

    const create = async (manifest: object) => {
      const raw = await run(
        "kubectl",
        kubectlArguments(selection, ["create", "-f", "-", "-o", "json"]),
        {
          input: JSON.stringify(manifest),
        },
      );
      return readRecord(readRecord(JSON.parse(raw), "created object").metadata, "created metadata");
    };
    // Kubernetes checks these preconditions atomically, including if a name was reused.
    const deleteOwned = (path: string, uid: string, resourceVersion?: string) =>
      run("kubectl", kubectlArguments(selection, ["delete", "--raw", path, "-f", "-"]), {
        input: JSON.stringify({
          apiVersion: "v1",
          kind: "DeleteOptions",
          preconditions: { uid, resourceVersion },
        }),
      });
    await acquire(async () => {
      const namespace = await create({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: system, labels: { "oce-test": suffix } },
      });
      assert.equal(namespace.name, system);
      assert.equal(readRecord(namespace.labels, "system labels")["oce-test"], suffix);
      ownedNamespaces.set(system, readString(namespace.uid, "system Namespace UID"));
      registerCleanup(async () => {
        for (const [name, uid] of ownedNamespaces) {
          await deleteOwned(`/api/v1/namespaces/${encodeURIComponent(name)}`, uid);
        }
        await kubectl(
          "wait",
          "--for=delete",
          "namespace",
          ...ownedNamespaces.keys(),
          "--timeout=120s",
        );
      });
    });

    // Attach the prepared Keycloak container to k3d's Docker network and route
    // https://keycloak.oce.localhost:443 -> <keycloakAddress>:8443 via Service + CoreDNS.
    const keycloakAddress = await acquire(() =>
      attachKeycloakToK3d(registerCleanup, { container: keycloakContainer }),
    );
    assert.ok(isIPv4(keycloakAddress), `Expected IPv4 Keycloak address, got ${keycloakAddress}`);
    await acquire(() =>
      apply({
        apiVersion: "v1",
        kind: "List",
        items: [
          {
            apiVersion: "v1",
            kind: "Service",
            metadata: {
              name: keycloakServiceName,
              namespace: system,
              labels: { "oce-test": suffix },
            },
            spec: { ports: [{ name: "https", port: 443, targetPort: 8443 }] },
          },
          {
            apiVersion: "v1",
            kind: "Endpoints",
            metadata: {
              name: keycloakServiceName,
              namespace: system,
              labels: { "oce-test": suffix },
            },
            subsets: [
              { addresses: [{ ip: keycloakAddress }], ports: [{ name: "https", port: 8443 }] },
            ],
          },
        ],
      }),
    );
    const keycloakService = readRecord(
      await kubernetes.resource("service", keycloakServiceName, system),
      "Keycloak Service",
    );
    const keycloakClusterIp = readString(
      readRecord(keycloakService.spec, "Keycloak Service spec").clusterIP,
      "Keycloak ClusterIP",
    );
    assert.ok(isIPv4(keycloakClusterIp), "Keycloak Service must have an IPv4 ClusterIP");

    const restartCoreDns = async () => {
      await kubectl("-n", "kube-system", "rollout", "restart", "deployment/coredns");
      await kubectl(
        "-n",
        "kube-system",
        "rollout",
        "status",
        "deployment/coredns",
        "--timeout=120s",
      );
    };
    const block = `${keycloakHost}:53 {\n    hosts {\n        ${keycloakClusterIp} ${keycloakHost}\n    }\n}\n`;
    let rolloutStarted = false;
    const restoreDns = (remove: () => Promise<unknown>) =>
      registerCleanup(async () => {
        await remove();
        // A late write can be undone without starting a new rollout.
        if (rolloutStarted) {
          await restartCoreDns();
        }
      });
    await acquire(async () => {
      if (prior) {
        const meta = readRecord(prior.metadata, "CoreDNS metadata");
        const uid = readString(meta.uid, "CoreDNS UID");
        const version = readString(meta.resourceVersion, "CoreDNS resource version");
        const patch = (operations: object[]) =>
          kubectl("patch", ...dnsArgs, "--type=json", "-p", JSON.stringify(operations));
        const key = `/data/${corednsServerKey}`;
        await patch([
          { op: "test", path: "/metadata/uid", value: uid },
          { op: "test", path: "/metadata/resourceVersion", value: version },
          prior.data == null
            ? { op: "add", path: "/data", value: { [corednsServerKey]: block } }
            : { op: "add", path: key, value: block },
        ]);
        restoreDns(() =>
          patch([
            { op: "test", path: "/metadata/uid", value: uid },
            { op: "test", path: key, value: block },
            { op: "remove", path: key },
          ]),
        );
      } else {
        const created = await create({
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: {
            name: corednsConfigMapName,
            namespace: "kube-system",
            labels: { "oce-test": suffix },
          },
          data: { [corednsServerKey]: block },
        });
        const uid = readString(created.uid, "CoreDNS UID");
        const version = readString(created.resourceVersion, "CoreDNS resource version");
        restoreDns(() =>
          deleteOwned(
            `/api/v1/namespaces/kube-system/configmaps/${corednsConfigMapName}`,
            uid,
            version,
          ),
        );
      }
    });
    await acquire(() => {
      rolloutStarted = true;
      return restartCoreDns();
    });

    // Generate disposable PostgreSQL TLS certificates required by auth.oidc.caSecretName.
    const tlsDirectory = join(directory, "database-tls");
    await acquire(() => mkdir(tlsDirectory, { mode: 0o700 }));
    const databaseHost = `postgres.${system}.svc.cluster.local`;
    try {
      const dbTls = await acquire(() =>
        caAndLeaf(tlsDirectory, {
          caName: "Disposable multi-OIDC database CA",
          commonName: databaseHost,
          subjectAltName: `DNS:${databaseHost}`,
          days: 2,
        }),
      );
      for (const file of await readdir(tlsDirectory)) {
        await chmod(join(tlsDirectory, file), 0o600);
      }
      await createSecret(databaseCaSecretName, {
        "ca.pem": await readFile(dbTls.caPath, "utf8"),
      });
      await createSecret(databaseServerSecretName, {
        "server.pem": await readFile(dbTls.certPath, "utf8"),
        "server.key": await readFile(dbTls.keyPath, "utf8"),
      });
    } finally {
      await Promise.all(
        ["ca-key.pem", "key.pem"].map((name) => rm(join(tlsDirectory, name), { force: true })),
      );
    }

    await createSecret(oidcCaSecretName, { "ca.pem": keycloakCaPem });
    await createSecret("occ-test-console-tls", {
      "tls.crt": consoleCertPem,
      "tls.key": consoleKeyPem,
    });

    // Dedicated local HTTPS port mapped into an approved in-cluster client Pod so traffic
    // passes through openclaw-enterprise-api Service and NetworkPolicy across Helm upgrades.
    const httpsPort = await acquire(() => availablePort());
    const origin = `https://${consoleHost}:${httpsPort}`;

    await acquire(() =>
      apply({
        apiVersion: "v1",
        kind: "Pod",
        metadata: {
          name: ingressPodName,
          namespace: system,
          labels: { app: ingressPodName, "oce-test": suffix },
        },
        spec: {
          automountServiceAccountToken: false,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [
            {
              name: "proxy",
              image: controllerImage,
              imagePullPolicy: "Never",
              command: ["node", "-e", ingressProxyScript],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ["ALL"] },
              },
              resources: {
                requests: { cpu: "50m", memory: "64Mi" },
                limits: { cpu: "500m", memory: "256Mi" },
              },
              env: [
                {
                  name: "TARGET_URL",
                  value: `http://openclaw-enterprise-api.${system}.svc.cluster.local:8080`,
                },
              ],
              volumeMounts: [
                { name: "tls", mountPath: "/tls", readOnly: true },
                { name: "oidc-ca", mountPath: "/oidc-ca", readOnly: true },
              ],
              readinessProbe: { tcpSocket: { port: 8443 }, periodSeconds: 1 },
            },
          ],
          volumes: [
            { name: "tls", secret: { secretName: "occ-test-console-tls", defaultMode: 0o440 } },
            { name: "oidc-ca", secret: { secretName: oidcCaSecretName, defaultMode: 0o440 } },
          ],
        },
      }),
    );

    const installationConfig = createKubernetesInstallationConfiguration({
      authentication: { mode: "inCluster" },
      cluster: `keycloak-oidc-helm-${suffix}`,
      platformNamespace: system,
      gatewayImage: controllerImage,
      codexImage: controllerImage,
    });
    checkActive();
    for (const targetRelease of [`${release}-postgres`, release]) {
      registerCleanup(() =>
        run("helm", [
          "uninstall",
          targetRelease,
          ...helmScope,
          "--ignore-not-found",
          "--wait",
          "--timeout",
          "120s",
        ]),
      );
    }
    const installed = await acquire(() =>
      installProductionHelmControlPlane({
        selection,
        namespace: system,
        release,
        chartDirectory,
        images: { controller: controllerImage, postgres: postgresImage },
        directory,
        suffix,
        configuration: installationConfig,
        authBaseURL: origin,
        agentNativeAdminDomain: nativeAdminDomain,
        installationName: `Multi-OIDC Helm ${suffix}`,
        bootstrapCredentials: "existing",
        apiClients: [{ namespace: system, podLabels: { app: ingressPodName } }],
        databaseName: `openclaw_oidc_helm_${suffix}`,
        databaseTLS: {
          caSecretName: databaseCaSecretName,
          serverSecretName: databaseServerSecretName,
          imagePullPolicy: "Never",
        },
        run: (...args: Parameters<typeof run>) => {
          checkActive();
          return run(...args);
        },
        kubernetes,
        createSecretValue,
        record: (message) => t.diagnostic(message),
      }),
    );

    await kubectl(
      "-n",
      system,
      "wait",
      "--for=condition=Ready",
      `pod/${ingressPodName}`,
      "--timeout=120s",
    );

    // Confirm CoreDNS resolves keycloak.oce.localhost to the Service ClusterIP inside the cluster.
    await acquire(() =>
      waitFor("in-cluster CoreDNS resolution for Keycloak", async () => {
        checkActive();
        const resolved = (
          await kubectl(
            "-n",
            system,
            "exec",
            `pod/${ingressPodName}`,
            "--",
            "node",
            "-e",
            "require('node:dns').promises.lookup(process.argv[1],{family:4}).then(r=>process.stdout.write(r.address),()=>process.stdout.write(''))",
            keycloakHost,
          )
        ).trim();
        return resolved === keycloakClusterIp ? resolved : undefined;
      }),
    );

    checkActive();
    const forwardChild = spawn(
      process.env.OCC_KUBECTL_BIN ?? "kubectl",
      kubectlArguments(selection, [
        "-n",
        system,
        "port-forward",
        `pod/${ingressPodName}`,
        `${httpsPort}:8443`,
        "--address=127.0.0.1",
      ]),
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const forwardOwner = ownPortForward(forwardChild);
    registerCleanup(() => forwardOwner.close());
    let forwarding = false;
    const onForwardOutput = (chunk: Buffer) => {
      if (chunk.toString().includes("Forwarding from 127.0.0.1:")) {
        forwarding = true;
      }
    };
    forwardChild.stdout.on("data", onForwardOutput);
    forwardChild.stderr.on("data", onForwardOutput);
    await waitFor("console HTTPS port-forward", async () => {
      if (forwardOwner.error) {
        throw forwardOwner.error;
      }
      assert.ok(
        forwardChild.exitCode === null && forwardChild.signalCode === null,
        "console ingress port-forward exited unexpectedly",
      );
      return forwarding ? true : undefined;
    });

    // The browser's host mapping does not apply to Node. Connect only to
    // the owned forward and keep the Console hostname for HTTP and TLS.
    const connect = buildConnector({ ca: keycloakCaPem, rejectUnauthorized: true });
    checkActive();
    const dispatcher = new Agent({
      connect(options, done) {
        connect({ ...options, hostname: "127.0.0.1", servername: consoleHost }, done);
      },
    });
    registerCleanup(() => dispatcher.close());
    const apiJson = async (
      method: string,
      path: string,
      options: {
        body?: unknown;
        headers?: Record<string, string>;
        expectedStatus?: number;
      } = {},
    ) => {
      const headers: Record<string, string> = {
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...(options.headers ?? {}),
      };
      checkActive();
      const response = await consoleFetch(`${origin}${path}`, {
        dispatcher,
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      const textBody = await response.text();
      if (options.expectedStatus !== undefined) {
        assert.equal(
          response.status,
          options.expectedStatus,
          `${method} ${path} expected ${options.expectedStatus}, got ${response.status}: ${textBody}`,
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(textBody);
      } catch {
        json = null;
      }
      return { response, status: response.status, json, text: textBody };
    };

    const apiData = async (
      method: string,
      path: string,
      label: string,
      options: {
        body?: unknown;
        headers?: Record<string, string>;
        expectedStatus?: number;
      } = {},
    ) => {
      const response = await apiJson(method, path, options);
      return readRecord(readRecord(response.json, `${label} envelope`).data, label);
    };

    const signInAdmin = async () => {
      const signedIn = await apiJson("POST", "/api/auth/sign-in/email", {
        headers: { origin },
        body: { email: installed.adminEmail, password: installed.adminPassword },
        expectedStatus: 200,
      });
      const cookie = cookieHeaderFromResponse(signedIn.response);
      const session = await apiData("GET", "/api/auth/session", "admin session", {
        headers: { cookie },
        expectedStatus: 200,
      });
      const userId = readString(readRecord(session.user, "admin user").id, "admin user id");
      return {
        userId,
        headers: { cookie, origin },
      };
    };

    const serviceHeaders = { "x-api-key": installed.serviceKey };

    const activeApiPod = async () => {
      const list = readRecord(
        JSON.parse(
          await kubectl(
            "-n",
            system,
            "get",
            "pods",
            "-l",
            `app.kubernetes.io/name=openclaw-enterprise,app.kubernetes.io/instance=${release},app.kubernetes.io/component=api`,
            "-o",
            "json",
          ),
        ),
        "API Pod list",
      );
      const live = readArray(list.items, "API Pod items")
        .map((item) => readRecord(item, "API Pod"))
        .filter((pod) => readRecord(pod.metadata, "API Pod metadata").deletionTimestamp == null);
      assert.equal(live.length, 1, `Expected 1 live API Pod, found ${live.length}`);
      return live[0]!;
    };

    const helmUpgrade = async (stage: string, authValues: JsonRecord) => {
      const previousUid = readString(
        readRecord((await activeApiPod()).metadata, "previous API Pod metadata").uid,
        "previous API Pod uid",
      );
      const baseValues = readRecord(
        JSON.parse(await readFile(join(directory, "values.json"), "utf8")),
        "installed values.json",
      );
      const nextValues = {
        ...baseValues,
        auth: {
          ...readRecord(baseValues.auth, "base auth values"),
          ...authValues,
        },
        agentNativeAdmin: { enabled: false, domain: nativeAdminDomain },
      };
      const valuesFile = join(directory, `values-${stage}.json`);
      checkActive();
      await writeFile(valuesFile, JSON.stringify(nextValues, null, 2), { mode: 0o600 });
      checkActive();
      await run(
        "helm",
        [
          "upgrade",
          release,
          chartDirectory,
          ...helmScope,
          "-f",
          valuesFile,
          "--wait",
          "--timeout",
          "300s",
        ],
        { timeout: 330_000 },
      );
      checkActive();
      await kubectl(
        "-n",
        system,
        "rollout",
        "status",
        "deployment/openclaw-enterprise-api",
        "--timeout=180s",
      );
      const nextPod = await waitFor(`new API Pod after ${stage}`, async () => {
        checkActive();
        const pod = await activeApiPod();
        const uid = readString(readRecord(pod.metadata, "API Pod metadata").uid, "API Pod uid");
        if (uid === previousUid) {
          return undefined;
        }
        const conditions = readArray(
          readRecord(pod.status, "API Pod status").conditions ?? [],
          "API Pod conditions",
        );
        const ready = conditions.some((entry) => {
          const condition = readRecord(entry, "Pod condition");
          return condition.type === "Ready" && condition.status === "True";
        });
        return ready ? pod : undefined;
      });
      await waitFor(`API HTTP readiness after ${stage}`, async () => {
        checkActive();
        try {
          const probe = await apiJson("GET", "/api/auth/providers");
          return probe.status === 200 ? probe.json : undefined;
        } catch {
          return undefined;
        }
      });
      return nextPod;
    };

    // Wait for bootstrap default Namespace backing namespaces so teardown removes them too.
    const namespacesEnvelope = readRecord(
      (await apiJson("GET", "/namespaces", { headers: serviceHeaders, expectedStatus: 200 })).json,
      "namespaces response",
    );
    const defaultNamespace = readArray(namespacesEnvelope.data, "namespaces")
      .map((item) => readRecord(item, "namespace"))
      .find((entry) => entry.name === "default");
    assert.ok(defaultNamespace, "Expected bootstrap default Namespace");
    const namespaceId = readString(defaultNamespace.id, "default namespace id");
    for (const label of ["openclaw.dev/namespace", "openclaw.dev/gateway-namespace"]) {
      const backing = await acquire(() =>
        waitFor(`backing namespace for ${label}`, async () => {
          checkActive();
          const result = readRecord(
            JSON.parse(
              await kubectl("get", "namespaces", "-l", `${label}=${namespaceId}`, "-o", "json"),
            ),
            "backing namespaces",
          );
          const [first] = readArray(result.items, "backing namespace items");
          if (!first) {
            return undefined;
          }
          const meta = readRecord(readRecord(first, "backing namespace").metadata, "metadata");
          const name = readString(meta.name, "backing namespace name");
          ownedNamespaces.set(name, readString(meta.uid, "backing namespace UID"));
          return name;
        }),
      );
      // Production Helm grants least-privilege tenant access per provisioned Namespace.
      for (const [bindingName, role, account] of [
        ["worker", "worker", "worker"],
        ["configuration", "configuration", "api"],
        ["secrets", "api", "api"],
      ] as const) {
        await acquire(() =>
          apply({
            apiVersion: "rbac.authorization.k8s.io/v1",
            kind: "RoleBinding",
            metadata: { name: bindingName, namespace: backing, labels: { "oce-test": suffix } },
            roleRef: {
              apiGroup: "rbac.authorization.k8s.io",
              kind: "ClusterRole",
              name: `${release}-openclaw-tenant-${role}`,
            },
            subjects: [
              { kind: "ServiceAccount", name: `openclaw-enterprise-${account}`, namespace: system },
            ],
          }),
        );
      }
    }
    await waitFor("default Namespace ready", async () => {
      const current = await apiData("GET", `/namespaces/${namespaceId}`, "default namespace", {
        headers: serviceHeaders,
        expectedStatus: 200,
      });
      return current.status === "ready" ? current : undefined;
    });

    // Sign in as bootstrap administrator, create alice's OCE account, and grant scoped namespace read.
    const admin = await signInAdmin();
    const aliceAccount = await apiData("POST", "/api/auth/accounts", "alice account", {
      headers: admin.headers,
      body: { email: `alice-helm-${suffix}@example.test`, password: createSecretValue() },
      expectedStatus: 201,
    });
    const aliceUserId = readString(aliceAccount.id, "alice user id");
    assert.match(aliceUserId, /^[A-Za-z0-9_-]+$/, "Unexpected alice user id format");
    const alicePrincipalId = readString(
      (
        await kubectl(
          "-n",
          system,
          "exec",
          "postgres",
          "--",
          "psql",
          "-U",
          "postgres",
          "-d",
          `openclaw_oidc_helm_${suffix}`,
          "-v",
          "ON_ERROR_STOP=1",
          "-At",
          "-c",
          `SELECT principal_id FROM occ.human_authentication_accounts WHERE user_id = '${aliceUserId}'`,
        )
      ).trim(),
      "alice principal id",
    );

    const nsReadRoleId = readString(
      (
        await apiData("POST", `/namespaces/${namespaceId}/iam/roles`, "NS read role", {
          headers: serviceHeaders,
          body: {
            name: `NS read ${suffix}`,
            permissions: [{ action: "read", resourceKind: "namespace" }],
          },
          expectedStatus: 201,
        })
      ).id,
      "NS read role id",
    );
    await apiJson("POST", `/namespaces/${namespaceId}/iam/access-bindings`, {
      headers: serviceHeaders,
      body: {
        subjectKind: "identity",
        subjectId: alicePrincipalId,
        roleId: nsReadRoleId,
        resourceKind: "namespace",
        resourceId: namespaceId,
      },
      expectedStatus: 201,
    });

    // Prepare real Keycloak clients and users across TWO distinct realms.
    const corpClientSecret = createSecretValue();
    const corpClient = await acquire(() =>
      createKeycloakClient(cleanupContext, corpIssuer, secrets.admin, {
        clientId: `oce-helm-corp-${suffix}`,
        clientSecret: corpClientSecret,
        redirectUris: [`${origin}/api/auth/providers/oidc/callback`],
      }),
    );
    const corpUser = await acquire(() =>
      createKeycloakUser(cleanupContext, corpIssuer, secrets.admin, {
        username: `helm-corp-${suffix}`,
        password: createSecretValue(),
        email: `helm-corp-${suffix}@corp.example.test`,
      }),
    );
    // Only the custom keys exist. Dropping either mapping during the upgrade prevents Pod startup.
    await createSecret(corpSecretName, {
      "app-id": corpClient.clientId,
      "app-secret": corpClient.clientSecret,
    });

    const partnerRealm = await acquire(() =>
      createKeycloakTestRealm(
        cleanupContext,
        corpIssuer,
        secrets.admin,
        `oce-helm-partner-${suffix}`,
      ),
    );
    const partnerClientSecret = createSecretValue();
    const partnerClient = await acquire(() =>
      createKeycloakClient(cleanupContext, partnerRealm.issuer, secrets.admin, {
        clientId: `oce-helm-partner-${suffix}`,
        clientSecret: partnerClientSecret,
        redirectUris: [`${origin}/api/auth/providers/oidc/partner/callback`],
        includeGroupsMapper: true,
        cleanup: false,
      }),
    );
    const partnerGroup = await acquire(() =>
      createKeycloakGroup(partnerRealm.issuer, secrets.admin, "partner-eng"),
    );
    const partnerAlice = await acquire(() =>
      createKeycloakUser(cleanupContext, partnerRealm.issuer, secrets.admin, {
        username: `helm-partner-alice-${suffix}`,
        password: createSecretValue(),
        email: `helm-partner-alice-${suffix}@partner.example.test`,
        cleanup: false,
      }),
    );
    await acquire(() =>
      keycloakRealmAdmin(
        partnerRealm.issuer,
        secrets.admin,
        "PUT",
        `/users/${encodeURIComponent(partnerAlice.id)}/groups/${encodeURIComponent(partnerGroup.id)}`,
      ),
    );
    await createSecret(partnerSecretName, {
      "client-id": partnerClient.clientId,
      "client-secret": partnerClient.clientSecret,
    });

    const readAliceVersion = async (adminHeaders: Record<string, string>) =>
      readNumber(
        (
          await apiData("GET", `/api/auth/accounts/${aliceUserId}`, "alice account", {
            headers: adminHeaders,
            expectedStatus: 200,
          })
        ).version,
        "alice account version",
      );

    checkActive();
    await tlsPeerCertificate({
      host: "127.0.0.1",
      port: keycloakHostPort,
      servername: keycloakHost,
      ca: keycloakCaPem,
    });
    const browser = await acquire(async () => {
      const launched = await launchTrustingBrowser(chromium, directory, {
        caFiles: [requiredEnv("OCC_TEST_KEYCLOAK_CA_CERT")],
        hosts: [
          { host: consoleHost, address: "127.0.0.1" },
          { host: `${keycloakHost}:443`, address: `127.0.0.1:${keycloakHostPort}` },
        ],
      });
      registerCleanup(() => launched.close());
      return launched;
    });
    const openPage = () =>
      acquire(async () => {
        const context = await browser.newContext();
        registerCleanup(() => context.close());
        checkActive();
        return context.newPage();
      });

    const verifyScopedRbac = async (page: Page, sessionKey: string, label: string) => {
      const readNs = await browserApiFetch(page, `/namespaces/${namespaceId}`, { sessionKey });
      assert.equal(readNs.status, 200, `${label}: read namespace failed: ${readNs.text}`);
      assert.equal(
        readString(
          readRecord(readRecord(readNs.json, "namespace envelope").data, "namespace").id,
          "namespace id",
        ),
        namespaceId,
      );

      const listed = await browserApiFetch(page, `/namespaces/${namespaceId}/agents`, {
        sessionKey,
      });
      assert.equal(listed.status, 200, `${label}: list agents failed: ${listed.text}`);
      assert.deepEqual(readArray(readRecord(listed.json, "agent list").data, "agents"), []);

      const readInstall = await browserApiFetch(page, "/installation", { sessionKey });
      assert.equal(readInstall.status, 403, `${label}: /installation must return 403`);

      const createNs = await browserApiFetch(page, "/namespaces", {
        method: "POST",
        sessionKey,
        body: { name: `denied-${suffix}` },
      });
      assert.equal(createNs.status, 403, `${label}: POST /namespaces must return 403`);
    };

    const corpEndpoints = {
      issuer: corpIssuer,
      authorizationUrl: `${corpIssuer}/protocol/openid-connect/auth`,
      tokenUrl: `${corpIssuer}/protocol/openid-connect/token`,
      jwksUrl: `${corpIssuer}/protocol/openid-connect/certs`,
    };

    // -------------------------------------------------------------------------
    // Stage 1: Helm upgrade to legacy single-provider OIDC (via profile renderer)
    // -------------------------------------------------------------------------
    const singleAuth = await acquire(() =>
      renderProfileAuthValues(directory, "single", {
        release,
        namespace: system,
        controllerImage,
        authBaseUrl: origin,
        adminEmail: installed.adminEmail,
        recoveryUserId: admin.userId,
        oidc: {
          ...corpEndpoints,
          secretName: corpSecretName,
          clientIdKey: "app-id",
          clientSecretKey: "app-secret",
          displayName: "",
        },
        caSecret: { secretName: oidcCaSecretName, key: "ca.pem" },
      }),
    );
    const singlePod = await acquire(() => helmUpgrade("single", singleAuth));
    const singleInitStatuses = readArray(
      readRecord(singlePod.status, "single Pod status").initContainerStatuses ?? [],
      "initContainerStatuses",
    ).map((entry) => readRecord(entry, "initContainerStatus"));
    const assembleInit = singleInitStatuses.find((entry) => entry.name === "assemble-api-ca");
    assert.ok(assembleInit, "Expected assemble-api-ca initContainer on OIDC CA-enabled API Pod");
    assert.equal(
      readRecord(readRecord(assembleInit.state, "init state").terminated, "terminated").exitCode,
      0,
    );

    const legacyProviders = await apiData("GET", "/api/auth/providers", "legacy providers", {
      expectedStatus: 200,
    });
    assert.equal(legacyProviders.oidc, true);
    assert.deepEqual(legacyProviders.oidcSignIn, {
      label: "single sign-on",
      authorizationUrl: corpEndpoints.authorizationUrl,
    });
    assert.equal(legacyProviders.password, true);
    assert.equal(legacyProviders.sessionBinding, true);
    assert.equal("oidcProviders" in legacyProviders, false);

    // Enabling OIDC turns on sessionBinding, so establish a fresh bound admin session.
    const singleAdmin = await signInAdmin();
    // Attach alice's corp identity on legacy route and sign in before upgrading to multi-provider.
    await apiJson("POST", `/api/auth/accounts/${aliceUserId}/providers/oidc`, {
      headers: singleAdmin.headers,
      body: { subject: corpUser.id, expectedVersion: await readAliceVersion(singleAdmin.headers) },
      expectedStatus: 200,
    });
    const preUpgradeCorp = await signInWithKeycloak(await openPage(), {
      origin,
      keycloakOrigin,
      buttonLabel: "Continue with single sign-on",
      username: corpUser.username,
      password: corpUser.password,
      expectedCallbackPath: "/api/auth/providers/oidc/callback",
      expectedResultPath: "/api/auth/providers/oidc/result",
    });
    assert.equal(preUpgradeCorp.session.user.id, aliceUserId);
    await verifyScopedRbac(preUpgradeCorp.page, preUpgradeCorp.session.sessionKey, "pre-upgrade");
    t.diagnostic("Stage 1 passed: legacy single-provider Helm OIDC sign-in with real CA bundle");

    // -------------------------------------------------------------------------
    // Stage 2: Live Helm upgrade to 2-provider OIDC (`corp` legacyCallback + `partner`)
    // -------------------------------------------------------------------------
    const corpProvider = {
      ...corpEndpoints,
      secretName: corpSecretName,
      clientIdKey: "app-id",
      clientSecretKey: "app-secret",
      tokenAuth: "client_secret_post",
      // Preserve the flat provider's default label. Named providers reject an explicit blank.
      displayName: "single sign-on",
      legacyCallback: true,
    };
    // Use the generated, nonsecret client ID as a marker for expansion of an earlier Secret reference.
    const partnerLabel = "$(OCC_AUTH_OIDC_CORP_CLIENT_ID) $$";
    const partnerButton = "Continue with " + partnerLabel;
    const partnerProvider = {
      issuer: partnerRealm.issuer,
      authorizationUrl: partnerRealm.authorizationUrl,
      tokenUrl: partnerRealm.tokenUrl,
      jwksUrl: partnerRealm.jwksUrl,
      secretName: partnerSecretName,
      clientIdKey: "client-id",
      clientSecretKey: "client-secret",
      tokenAuth: "client_secret_basic",
      displayName: partnerLabel,
      enrollment: {
        admission: { groupsClaim: "groups", anyOf: [partnerGroup.name] },
        createAccount: { enabled: false },
      },
    };
    const multiAuth = await acquire(() =>
      renderProfileAuthValues(directory, "multi", {
        release,
        namespace: system,
        controllerImage,
        authBaseUrl: origin,
        adminEmail: installed.adminEmail,
        recoveryUserId: admin.userId,
        passwordSignIn: "recovery-only",
        oidc: {
          providers: {
            corp: corpProvider,
            partner: partnerProvider,
          },
        },
        caSecret: { secretName: oidcCaSecretName, key: "ca.pem" },
      }),
    );
    const multiPod = await acquire(() => helmUpgrade("multi", multiAuth));

    // Verify rendered Pod env & distinct Secret references directly on the live Kubernetes Pod.
    const apiContainer = readArray(
      readRecord(multiPod.spec, "multi Pod spec").containers,
      "containers",
    )
      .map((entry) => readRecord(entry, "container"))
      .find((entry) => entry.name === "api");
    assert.ok(apiContainer, "Expected api container on live Pod");
    const envByName = new Map(
      readArray(apiContainer.env, "api env").map((entry) => {
        const variable = readRecord(entry, "env entry");
        return [readString(variable.name, "env name"), variable];
      }),
    );
    assert.equal(envByName.get("OCC_AUTH_OIDC_PROVIDERS")?.value, "corp,partner");
    assert.equal(envByName.get("OCC_AUTH_OIDC_CORP_LEGACY_CALLBACK")?.value, "true");
    assert.equal(envByName.get("OCC_AUTH_OIDC_PARTNER_TOKEN_AUTH")?.value, "client_secret_basic");
    assert.equal(envByName.get("OCC_AUTH_PASSWORD_SIGN_IN")?.value, "recovery-only");
    assert.equal(envByName.get("NODE_EXTRA_CA_CERTS")?.value, "/etc/openclaw/api-extra-ca/ca.crt");
    const secretRefName = (envName: string) =>
      readRecord(
        readRecord(envByName.get(envName)?.valueFrom, `${envName} valueFrom`).secretKeyRef,
        `${envName} secretKeyRef`,
      ).name;
    assert.equal(secretRefName("OCC_AUTH_OIDC_CORP_CLIENT_SECRET"), corpSecretName);
    assert.equal(secretRefName("OCC_AUTH_OIDC_PARTNER_CLIENT_SECRET"), partnerSecretName);

    // Pre-upgrade corp session MUST survive the live single-to-multi Helm upgrade!
    const survivedSession = await readBrowserSession(preUpgradeCorp.page);
    assert.ok(survivedSession, "Pre-upgrade corp session must survive Helm upgrade");
    assert.equal(survivedSession.user.id, aliceUserId);
    await verifyScopedRbac(preUpgradeCorp.page, survivedSession.sessionKey, "post-upgrade corp");

    // Verify /api/auth/providers lists both providers in sorted key order with recovery-only policy.
    const multiProviders = await apiData("GET", "/api/auth/providers", "multi providers", {
      expectedStatus: 200,
    });
    assert.equal(multiProviders.oidc, true);
    assert.equal(multiProviders.password, false);
    assert.equal(multiProviders.sessionBinding, true);
    assert.equal(JSON.stringify(multiProviders).includes(corpClient.clientId), false);
    assert.deepEqual(multiProviders.oidcProviders, [
      {
        key: "corp",
        route: "oidc",
        label: "single sign-on",
        authorizationUrl: corpEndpoints.authorizationUrl,
      },
      {
        key: "partner",
        route: "oidc/partner",
        label: partnerLabel,
        authorizationUrl: partnerRealm.authorizationUrl,
      },
    ]);

    // Unknown provider key must fail closed on the live Pod.
    await apiJson("POST", "/api/auth/providers/oidc/unknown/start", {
      headers: { origin, "sec-fetch-site": "same-origin" },
      body: {},
      expectedStatus: 403,
    });

    // Attach alice's partner realm identity via the named admin-attach route (reusing bound admin session).
    await apiJson("POST", `/api/auth/accounts/${aliceUserId}/providers/oidc/partner`, {
      headers: singleAdmin.headers,
      body: {
        subject: partnerAlice.id,
        expectedIssuer: partnerRealm.issuer,
        expectedClientId: partnerClient.clientId,
        expectedVersion: await readAliceVersion(singleAdmin.headers),
      },
      expectedStatus: 200,
    });

    // Fresh Chromium browser sees both buttons, hides the default password form (recovery-only),
    // and signs in through corp (legacyCallback) and partner (named callback + client_secret_basic)
    // converging onto the exact same alice account and RBAC scope.
    const corpFresh = await signInWithKeycloak(await openPage(), {
      origin,
      keycloakOrigin,
      buttonLabel: "Continue with single sign-on",
      username: corpUser.username,
      password: corpUser.password,
      expectedCallbackPath: "/api/auth/providers/oidc/callback",
      expectedResultPath: "/api/auth/providers/oidc/result",
    });
    assert.equal(corpFresh.session.user.id, aliceUserId);
    await verifyScopedRbac(corpFresh.page, corpFresh.session.sessionKey, "fresh corp");

    const partnerLogin = {
      origin,
      keycloakOrigin,
      buttonLabel: partnerButton,
      username: partnerAlice.username,
      password: partnerAlice.password,
      expectedCallbackPath: "/api/auth/providers/oidc/partner/callback",
      expectedResultPath: "/api/auth/providers/oidc/partner/result",
      verifySignInPage: async (page: Page) => {
        await page
          .getByRole("button", { name: "Continue with single sign-on", exact: true })
          .waitFor({ state: "visible", timeout: 20_000 });
        await page
          .getByRole("button", { name: partnerButton, exact: true })
          .waitFor({ state: "visible", timeout: 20_000 });
        assert.equal(
          await page.getByLabel("Email", { exact: true }).isVisible(),
          false,
          "Console should hide the local password form by default in recovery-only multi-OIDC mode",
        );
      },
    };
    const partnerFresh = await signInWithKeycloak(await openPage(), partnerLogin);
    assert.equal(partnerFresh.session.user.id, aliceUserId);
    await verifyScopedRbac(partnerFresh.page, partnerFresh.session.sessionKey, "fresh partner");

    // Removing the already attached partner identity from partner-eng must block fresh sign-in
    // strictly via partner's group admission rule (not unmapped subject / createAccount=false).
    await acquire(() =>
      keycloakRealmAdmin(
        partnerRealm.issuer,
        secrets.admin,
        "DELETE",
        `/users/${encodeURIComponent(partnerAlice.id)}/groups/${encodeURIComponent(partnerGroup.id)}`,
      ),
    );
    const remainingPartnerGroups = keycloakRealmRows(
      await keycloakRealmAdmin(
        partnerRealm.issuer,
        secrets.admin,
        "GET",
        `/users/${encodeURIComponent(partnerAlice.id)}/groups`,
      ),
    );
    assert.equal(
      remainingPartnerGroups.some((group) => group.id === partnerGroup.id),
      false,
      "Expected partnerAlice to be removed from partner-eng group",
    );

    const deniedPage = await openPage();
    await deniedPage.goto(`${origin}/console/`);
    await deniedPage.getByRole("button", { name: partnerButton, exact: true }).click();
    await deniedPage.waitForURL((url) => url.origin === keycloakOrigin, { timeout: 30_000 });
    await deniedPage.locator("#username").fill(partnerAlice.username);
    await deniedPage.locator("#password").fill(partnerAlice.password);
    const deniedCallback = deniedPage.waitForResponse(
      (response) =>
        new URL(response.url()).origin === origin &&
        new URL(response.url()).pathname === "/api/auth/providers/oidc/partner/callback",
      { timeout: 30_000 },
    );
    await deniedPage.locator("#kc-login").click();
    const deniedResponse = await deniedCallback;
    assert.equal(deniedResponse.status(), 302);
    assert.equal(deniedResponse.headers().location, "/console/?authError=oidc/partner");
    await deniedPage
      .getByText("Could not sign in with " + partnerLabel)
      .first()
      .waitFor({ timeout: 20_000 });
    assert.equal(await readBrowserSession(deniedPage), null);
    const partnerBeforeRemoval = await readBrowserSession(partnerFresh.page);
    assert.ok(
      partnerBeforeRemoval,
      "Existing partner session must remain active until the provider is removed",
    );
    assert.equal(partnerBeforeRemoval.user.id, aliceUserId);
    // Restore only membership. The same attached identity must now sign in
    // in a new context, independently of its surviving original session.
    await acquire(() =>
      keycloakRealmAdmin(
        partnerRealm.issuer,
        secrets.admin,
        "PUT",
        `/users/${encodeURIComponent(partnerAlice.id)}/groups/${encodeURIComponent(partnerGroup.id)}`,
      ),
    );
    const restored = await signInWithKeycloak(await openPage(), partnerLogin);
    assert.equal(restored.session.user.id, aliceUserId);
    await verifyScopedRbac(restored.page, restored.session.sessionKey, "restored partner");
    t.diagnostic("Stage 2 passed: 2-provider Helm OIDC sign-in, convergence, RBAC, and denial");

    // -------------------------------------------------------------------------
    // Stage 3: Live Helm upgrade removing `partner` while preserving `corp`
    // -------------------------------------------------------------------------
    const removedPartnerAuth = await acquire(() =>
      renderProfileAuthValues(directory, "removed-partner", {
        release,
        namespace: system,
        controllerImage,
        authBaseUrl: origin,
        adminEmail: installed.adminEmail,
        recoveryUserId: admin.userId,
        passwordSignIn: "recovery-only",
        oidc: {
          providers: {
            corp: corpProvider,
          },
        },
        caSecret: { secretName: oidcCaSecretName, key: "ca.pem" },
      }),
    );
    await acquire(() => helmUpgrade("removed-partner", removedPartnerAuth));

    // Removed partner session ends lazily; corp sessions and local recovery admin keep working.
    assert.equal(
      await readBrowserSession(partnerFresh.page),
      null,
      "Removed partner provider session must be ended after Helm upgrade",
    );
    const corpStillActive = await readBrowserSession(corpFresh.page);
    assert.ok(corpStillActive, "Sibling corp session must survive partner removal");
    assert.equal(corpStillActive.user.id, aliceUserId);
    await verifyScopedRbac(corpFresh.page, corpStillActive.sessionKey, "post-removal corp");

    await apiJson("POST", "/api/auth/providers/oidc/partner/start", {
      headers: { origin, "sec-fetch-site": "same-origin" },
      body: {},
      expectedStatus: 403,
    });
    const recoveryCheck = await signInAdmin();
    assert.equal(recoveryCheck.userId, admin.userId);
    t.diagnostic("Stage 3 passed: live Helm provider removal isolated partner sessions cleanly");
  },
);
