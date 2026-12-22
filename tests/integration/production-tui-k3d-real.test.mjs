import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { defaultAgentModel } from "../../apps/controller/src/console/agents/starter-model.mts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { ownPortForward } from "../helpers/port-forward-cleanup.ts";
import { availablePort } from "../helpers/available-port.ts";
import {
  productionTuiProxyCommand,
  productionTuiProxyData,
} from "../helpers/production-tui-proxy.ts";
import { createProductionTuiRequest } from "../helpers/production-tui-request.ts";
import { observeControllerEndpoints } from "../helpers/controller-endpoint-observation.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { installProductionHelmControlPlane } from "../helpers/production-helm-real.ts";
import {
  createKubernetesClient,
  createKubernetesInstallationConfiguration,
  kubectlArguments as buildKubectlArguments,
  kubernetesHash as hash,
  productionGatewayMemoryLimit,
  validateExplicitK3dLoopbackContext,
} from "../helpers/kubernetes-real.ts";
import { createOtelLogObservation } from "../helpers/logging-otel-observation.ts";
import { asRecord, isNonEmptyString } from "../../packages/utils/src/index.ts";
import { assertProductionTuiOtelLogs } from "../helpers/production-tui-otel.ts";
import { productionTuiRestart } from "../helpers/production-tui-restart.ts";
import {
  bindLocalRehearsalCluster,
  createRehearsalCustody,
  localRehearsalEnvironment,
  protectedJSON,
  runFixtureCommand,
  writeFixtureObject,
} from "../helpers/production-rehearsal-custody.ts";
import {
  assertInstallationSecretRetained,
  assertInstallationVolume,
  assertLocalRehearsalSelection,
  measureUpgradeAvailability,
  readGatewayContinuity,
  readImmutableInstallationSecret,
  rehearsePopulatedReturn,
  selectIndependentUpgradeImages,
  selectRehearsalControllers,
} from "../helpers/staging-upgrade-return.ts";
import { rehearseOnlineMigration } from "../helpers/staging-online-migration.ts";
import { upgradeRehearsalDiagnostic } from "../helpers/upgrade-rehearsal-diagnostic.ts";

const selected = process.env.OCC_TEST_PRODUCTION_TUI_REAL === "1";
const harnessRoot = fileURLToPath(new URL("../../", import.meta.url));
const signinSelected = process.env.OCC_TEST_PRODUCTION_SIGNIN_REHEARSAL === "1";
const returnMode = process.env.OCC_TEST_PRODUCTION_TUI_REHEARSAL;
const inPlaceReturn = returnMode === "in-place";
const browserSelected = process.env.OCC_TEST_PRODUCTION_TUI_BROWSER === "1";
const consoleHost = "console.oce.localhost";
const ordinaryUpgrade = returnMode === "ordinary" || inPlaceReturn;
const returnSelected = returnMode === "1" || ordinaryUpgrade;
const onlineSelected = process.env.OCC_TEST_PRODUCTION_TUI_ONLINE_MIGRATION === "1";
const rehearsalSelected = signinSelected || returnSelected || onlineSelected;
const protectedTuiSelection = {
  kubeconfigPath: process.env.OCC_TEST_KUBERNETES_KUBECONFIG,
  kubernetesContext: process.env.OCC_TEST_KUBERNETES_CONTEXT,
};

const fixtureObject = Type.Object({
  kind: Type.String(),
  metadata: Type.Object({
    name: Type.String(),
    namespace: Type.Optional(Type.String()),
    labels: Type.Optional(Type.Record(Type.String(), Type.String())),
  }),
  immutable: Type.Optional(Type.Boolean()),
});

function exactReplyPrompt(nonce) {
  // OpenClaw appends runtime facts to the first user message. Give the nonce
  // a clear end so the model does not copy those facts into its reply.
  return `Reply with exactly ${nonce} and no other text.`;
}

function selectedTestTitle() {
  if (signinSelected) {
    return "Owned P/A sign-in receipts survive only the admitted controller transitions";
  }
  if (onlineSelected) {
    return "An incumbent production Helm Installation serves while the candidate migrates PostgreSQL";
  }
  if (inPlaceReturn) {
    return "A populated production Helm Installation keeps the acknowledged write after switching controllers on the live database";
  }
  if (ordinaryUpgrade) {
    return "A populated production Helm Installation retains the acknowledged write after an ordinary upgrade and controller return";
  }
  if (returnSelected) {
    return "A populated production Helm Installation retains the acknowledged write after controller return";
  }
  return "Helm production installation supports interactive TUI and revision cutover";
}

test(
  selectedTestTitle(),
  {
    skip:
      selected || rehearsalSelected || browserSelected
        ? false
        : "Set OCC_TEST_PRODUCTION_TUI_REAL=1 with explicit disposable k3d and real images/key.",
    timeout: rehearsalSelected ? 2_700_000 : 1_800_000,
  },
  async (context) => {
    assert.ok(
      !browserSelected || inPlaceReturn,
      "OCC_TEST_PRODUCTION_TUI_BROWSER=1 requires OCC_TEST_PRODUCTION_TUI_REHEARSAL=in-place",
    );
    assert.ok(
      [signinSelected, onlineSelected, returnSelected].filter(Boolean).length <= 1,
      "Select exactly one local controller rehearsal",
    );
    const preparedHash = process.env.OCC_TEST_SIGNIN_PREPARED_SHA256;
    const signinReader = signinSelected ? await import("../helpers/signin/staged.ts") : undefined;
    if (preparedHash) {
      assert.ok(signinReader, "the prepared cluster is dedicated to the sign-in case");
      signinReader.assertHostedSigninJob(process.env);
      assert.ok(
        !process.env.OCC_TEST_REHEARSAL_K3D_CLUSTER && !process.env.OCC_TEST_SIGNIN_NODE_UID,
        "the hosted cluster is selected only by its preparation receipt",
      );
    } else if (rehearsalSelected) {
      assertLocalRehearsalSelection(process.env);
    } else {
      await validateExplicitK3dLoopbackContext(protectedTuiSelection);
    }
    if (signinSelected) {
      assert.ok(
        !process.env.KUBECONFIG &&
          !protectedTuiSelection.kubeconfigPath &&
          !protectedTuiSelection.kubernetesContext &&
          !process.env.OCC_TEST_PRODUCTION_TUI_REHEARSAL,
      );
      if (!preparedHash) {
        assert.match(process.env.OCC_TEST_REHEARSAL_K3D_CLUSTER ?? "", /^signin-[a-f0-9]{20}$/);
        assert.match(process.env.OCC_TEST_SIGNIN_NODE_UID ?? "", /^[a-f0-9-]{36}$/);
      }
    }
    const planHash = process.env.OCC_TEST_SIGNIN_PLAN_SHA256;
    const stagedSignin =
      signinReader &&
      (await signinReader.readStagedSignin({
        directory: process.env.RUNNER_TEMP,
        expectedPlanHash: planHash,
        workflowSha: process.env.GITHUB_WORKFLOW_SHA,
        installation: process.env.STAGING_INSTALLATION,
      }));
    const preparedCluster =
      preparedHash &&
      (await signinReader.readPreparedSigninCluster(
        process.env,
        preparedHash,
        planHash,
        stagedSignin,
      ));
    const support = stagedSignin ? await import("../helpers/signin/support-images.ts") : undefined;
    const supportReferences = support && (await support.signinSupportReferences());
    /**
     * @param {"controller" | "runtime" | "postgres" | "node"} name
     * @param {string} variable
     */
    function importedImage(name, variable) {
      const staged =
        stagedSignin &&
        (name === "controller"
          ? stagedSignin.previous.reference
          : name === "runtime"
            ? stagedSignin.fixedRuntime.reference
            : supportReferences[name]);
      if (staged && process.env[variable]) {
        assert.equal(process.env[variable], staged);
      }
      const value = staged ?? process.env[variable];
      assert.match(
        value ?? "",
        /^\S+@sha256:[a-f0-9]{64}$/,
        `${variable} must select a real immutable image`,
      );
      assert.ok(value);
      return value;
    }
    const images = {
      controller: importedImage("controller", "OCC_TEST_PRODUCTION_CONTROLLER_IMAGE"),
      runtime: importedImage("runtime", "OCC_TEST_KUBERNETES_RUNTIME_IMAGE"),
      postgres: importedImage("postgres", "OCC_TEST_PRODUCTION_POSTGRES_IMAGE"),
      node: importedImage("node", "OCC_TEST_PRODUCTION_NODE_IMAGE"),
    };
    const upgradeImages = rehearsalSelected
      ? undefined
      : selectIndependentUpgradeImages(images, process.env);
    if (!rehearsalSelected) {
      assert.ok(process.env.OPENAI_API_KEY, "A real model credential is required");
    }
    const model = rehearsalSelected
      ? undefined
      : (process.env.OCC_TEST_OPENAI_MODEL ?? defaultAgentModel);
    const suffix = randomBytes(rehearsalSelected ? 10 : 4).toString("hex");
    const system = `oce-tui-${suffix}`;
    const foreign = `oce-denied-${suffix}`;
    const release = `tui-${suffix}`;
    const directory = await mkdtemp(join(tmpdir(), "oce-production-tui-"));
    const rehearsalKubeconfig = join(directory, "rehearsal-kubeconfig");
    let cleanup;
    let restoreEnvironment;
    if (rehearsalSelected) {
      context.after(async () => {
        try {
          await cleanup?.();
        } finally {
          try {
            await rm(rehearsalKubeconfig, { force: true });
          } finally {
            restoreEnvironment?.();
          }
        }
      });
      // The shared Helm fixture's diagnostic helper also spawns kubectl directly.
      // The node:test file process owns these overrides for its whole rehearsal.
      const overrides = localRehearsalEnvironment(process.env);
      const original = Object.fromEntries(
        Object.keys(overrides).map((name) => [name, process.env[name]]),
      );
      const setEnvironment = (values) => {
        for (const [name, value] of Object.entries(values)) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      };
      setEnvironment(overrides);
      restoreEnvironment = () => setEnvironment(original);
      context.diagnostic(`Private rehearsal evidence directory: ${directory}`);
    }
    const secrets = process.env.OPENAI_API_KEY ? [process.env.OPENAI_API_KEY] : [];
    const otelLogs = rehearsalSelected
      ? undefined
      : createOtelLogObservation(context, { description: "production Helm real-Pod OTel logs" });
    const secret = () => {
      const value = randomBytes(32).toString("hex");
      secrets.push(value);
      return value;
    };
    const redact = (value) =>
      secrets.reduce(
        (text, credential) => text.split(credential).join("[redacted]"),
        String(value),
      );
    const names = rehearsalSelected ? [system] : [system, foreign];
    let localServiceKeyFile;
    let operatorForwarder;
    let providerForwarder;
    let rehearsalComplete = false;
    /** @type {import("../helpers/production-rehearsal-custody.ts").FixtureRun} */
    const run = (command, args, options) =>
      runFixtureCommand(command, args, options, redact, rehearsalSelected);
    if (stagedSignin) {
      assert.equal(
        (await run("git", ["rev-parse", "HEAD"], { cwd: harnessRoot })).trim(),
        stagedSignin.signinPlan.workflowSha,
        "staging harness checkout changed",
      );
      assert.equal(
        await run("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: harnessRoot }),
        "",
        "staging harness checkout must be clean",
      );
    }
    /** @type {string | undefined} */
    let chartDirectory;
    if (stagedSignin) {
      const { stageSigninChart } = await import("../helpers/production-worker-chart.ts");
      chartDirectory = await stageSigninChart({
        harnessRoot,
        directory,
        plan: stagedSignin.signinPlan,
      });
    }
    const supportIdentities =
      support && (await support.inspectSigninSupport(run, supportReferences));
    if (rehearsalSelected) {
      await run("bash", [
        "-c",
        'for tool in docker k3d go helm jq kubectl openssl python3 yq; do command -v "$tool" >/dev/null || { echo "missing rehearsal command: $tool" >&2; exit 1; }; done',
      ]);
    }
    const localCluster = rehearsalSelected
      ? await bindLocalRehearsalCluster(
          run,
          preparedCluster?.cluster ?? process.env.OCC_TEST_REHEARSAL_K3D_CLUSTER ?? "",
          rehearsalKubeconfig,
        )
      : undefined;
    const { kubeconfigPath, kubernetesContext } = localCluster?.selection ?? protectedTuiSelection;
    assert.ok(kubeconfigPath && kubernetesContext);
    const selection = { kubeconfigPath, kubernetesContext };
    const rehearsal =
      stagedSignin ??
      (localCluster ? await selectRehearsalControllers(run, process.env) : undefined);
    const evidence = {
      source: "production Helm",
      cluster: selection.kubernetesContext,
      images,
      model,
      system,
      release,
      ...(supportIdentities && { supportIdentities }),
      rows: [],
    };
    /**
     * @param {string} row
     * @param {Record<string, unknown>} details
     */
    const record = async (row, details = {}) => {
      evidence.rows.push({ row, ...details });
      await writeFile(join(directory, "proof.json"), JSON.stringify(evidence, null, 2) + "\n", {
        mode: 0o600,
      });
      context.diagnostic(upgradeRehearsalDiagnostic(row, details));
    };
    // Sign-in qualifies controller images; host tools and both Helm operations belong to this harness.
    const occCli = rehearsal ? join(directory, "occ") : join(process.cwd(), "bin", "occ");
    await run("go", ["build", "-trimpath", "-o", occCli, "./cmd/occ"], {
      cwd: signinSelected ? harnessRoot : rehearsal?.candidate.checkout,
    });
    const kubectl = (...args) => run("kubectl", buildKubectlArguments(selection, args));
    const kubernetes = createKubernetesClient({
      selection,
      kubectl,
      waitTimeoutMs: 180_000,
      waitIntervalMs: 1_000,
    });
    const kubeArgs = kubernetes.kubectlArguments([]);
    const get = async (kind, name, namespace = system) =>
      kubernetes.resource(kind, name, namespace);
    const { resources: resourcesFor, waitFor } = kubernetes;
    const custody = localCluster
      ? createRehearsalCustody({
          run,
          kubeArgs,
          namespace: system,
          release,
          suffix,
          cluster: localCluster,
          requireTLS: signinSelected,
          waitFor,
        })
      : undefined;
    if (signinSelected) {
      assert.equal(
        localCluster.nodeUID,
        preparedCluster?.nodeUID ?? process.env.OCC_TEST_SIGNIN_NODE_UID,
      );
      if (preparedCluster) {
        assert.equal(localCluster.clusterUID, preparedCluster.clusterUID);
        assert.equal(localCluster.serverID, preparedCluster.serverID);
        assert.deepEqual(supportIdentities, preparedCluster.support);
        for (const image of preparedCluster.release) {
          await localCluster.assertStagedImage(image);
        }
      }
      for (const identity of Object.values(supportIdentities)) {
        await localCluster.assertStagedImage(identity);
      }
      const namespaces = JSON.parse(await kubectl("get", "namespaces", "-o", "json")).items;
      assert.deepEqual(namespaces.map((n) => n.metadata.name).sort(), [
        "default",
        "kube-node-lease",
        "kube-public",
        "kube-system",
      ]);
      const pods = JSON.parse(await kubectl("get", "pods", "-A", "-o", "json")).items;
      assert(pods.every((p) => p.metadata.namespace === "kube-system"));
    }
    /** @type {Awaited<ReturnType<typeof import("../helpers/signin/materialization.mjs").prepareMaterialization>> | undefined} */
    let materialization;
    let providerMaterial;
    let signinSetup;
    let signinOperator;
    let signinFailure;
    let dns;
    const apply = (object) =>
      custody ? custody.create(object) : writeFixtureObject(run, kubeArgs, "apply", object);
    /** @type {import("../helpers/production-rehearsal-custody.ts").FixtureRun} */
    const fixtureRun = async (command, args, options = {}) => {
      if (command === "kubectl" && options.input && args.slice(-3).join(" ") === "apply -f -") {
        /** @type {unknown} */
        const object = protectedJSON(options.input);
        assert.ok(Check(fixtureObject, object), "Expected a protected Kubernetes fixture object");
        if (
          (rehearsalSelected || upgradeImages) &&
          object.kind === "Secret" &&
          object.metadata.name === "occ-installation-startup"
        ) {
          object.immutable = true;
        }
        if (custody) {
          return custody.create(object);
        }
        return run(command, args, {
          ...options,
          input: JSON.stringify(object),
          protectedInput: object.kind === "Secret",
        });
      }
      if (custody && command === "helm" && args[0] === "upgrade" && args[1] === "--install") {
        await custody.assertPostgres(true);
        if (signinSelected) {
          assert.ok(materialization);
          await materialization.assertDatabaseImage();
        }
        // This fixture owns a newly created namespace and starts revision 1.
        // Helm install cannot adopt an existing release by name.
        const output = await run(command, ["install", ...args.slice(2)], {
          ...options,
          cwd: signinSelected ? harnessRoot : rehearsal.previous.checkout,
        });
        await custody.bindRelease(1);
        return output;
      }
      return run(command, args, options);
    };
    const metadata = (name, namespace = system, labels = {}) => ({
      name,
      namespace,
      labels: { "oce-test": suffix, ...labels },
    });
    const createSecret = (name, stringData, namespace = system) =>
      apply({ apiVersion: "v1", kind: "Secret", metadata: metadata(name, namespace), stringData });
    const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
    const podSecurity = {
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      seccompProfile: { type: "RuntimeDefault" },
    };
    const securityContext = { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } };
    const resources = {
      requests: { cpu: "100m", memory: "128Mi" },
      limits: { cpu: "1", memory: "1Gi" },
    };
    const waitPod = (name, namespace = system) =>
      kubectl("-n", namespace, "wait", "--for=condition=Ready", `pod/${name}`, "--timeout=180s");

    cleanup = async () => {
      const closureErrors = [];
      for (const forwarder of [operatorForwarder, providerForwarder]) {
        try {
          await forwarder?.close();
        } catch (error) {
          closureErrors.push(error);
        }
      }
      if (closureErrors.length) {
        // Keep dependent resources while either forwarder may still be using them.
        throw new AggregateError(
          [...(signinFailure ? [signinFailure] : []), ...closureErrors],
          "Owned sign-in cleanup failed",
          { cause: closureErrors[0] },
        );
      }
      for (const close of [
        async () => {
          if (signinOperator) {
            await signinOperator(
              "rm",
              "-f",
              "/operator/signin-gate",
              "/operator/signin-gate.bootstrap",
              "/operator/signin-gate.retained",
            );
          }
        },
        async () => providerMaterial?.dispose(),
        async () => dns?.close(),
      ]) {
        try {
          await close();
        } catch (error) {
          closureErrors.push(error);
        }
      }
      // Preserve nonsecret proof and attach.sh; delete locally copied credentials.
      for (const file of ["tls.key", "tls.crt"]) {
        await rm(join(directory, file), { force: true });
      }
      if (localServiceKeyFile) {
        await rm(localServiceKeyFile, { force: true });
      }
      if (closureErrors.length) {
        throw new AggregateError(
          [...(signinFailure ? [signinFailure] : []), ...closureErrors],
          "Owned sign-in cleanup failed",
        );
      }
      // These namespaces are unique to this run. Keep is an explicit operator rehearsal mode.
      if (process.env.OCC_TEST_PRODUCTION_TUI_KEEP === "1" || (rehearsal && !rehearsalComplete)) {
        context.diagnostic(`Retained production setup: ${directory}`);
        return;
      }
      const uninstall = () =>
        run(
          "helm",
          [
            "uninstall",
            release,
            "-n",
            system,
            "--kubeconfig",
            selection.kubeconfigPath,
            "--kube-context",
            selection.kubernetesContext,
            ...(custody ? ["--wait", "--timeout=90s"] : []),
          ],
          { timeout: custody ? 100_000 : 60_000 },
        );
      if (custody) {
        await custody.teardown(uninstall);
        await rm(join(directory, "candidate-database-secret.json"), { force: true });
      } else {
        await uninstall().catch(() => {});
        for (const name of names.reverse()) {
          await kubectl("delete", "namespace", name, "--ignore-not-found", "--wait=false").catch(
            () => {},
          );
        }
      }
    };

    if (!rehearsalSelected) {
      context.after(cleanup);
    }

    async function installProductionControlPlane() {
      for (const name of names) {
        await apply({
          apiVersion: "v1",
          kind: "Namespace",
          metadata: { name, labels: { "oce-test": suffix } },
        });
      }
      if (upgradeImages) {
        assert.match(
          (await run("helm", ["version", "--template", "{{.Version}}"])).trim(),
          /^v4\./u,
          "The distinct-image qualification requires Helm 4",
        );
        // The initial Helm install uses the incumbent image. The forward upgrade
        // will use the chart from the candidate release checkout.
        const { initialUpgradeChart, inspectWorkerProbe } =
          await import("../helpers/production-worker-chart.ts");
        const pod = "incumbent-worker-probe";
        await apply({
          apiVersion: "v1",
          kind: "Pod",
          metadata: metadata(pod, system),
          spec: {
            restartPolicy: "Never",
            automountServiceAccountToken: false,
            securityContext: podSecurity,
            containers: [
              {
                name: "inspect",
                image: images.controller,
                imagePullPolicy: "Never",
                command: inspectWorkerProbe,
                securityContext: { ...securityContext, readOnlyRootFilesystem: true },
                resources,
              },
            ],
          },
        });
        await kubectl(
          "-n",
          system,
          "wait",
          "--for=jsonpath={.status.phase}=Succeeded",
          "pod/" + pod,
          "--timeout=90s",
        );
        const extension = (await kubectl("-n", system, "logs", pod)).trim();
        chartDirectory = await initialUpgradeChart(harnessRoot, directory, extension);
        await kubectl("-n", system, "delete", "pod", pod, "--wait=true", "--timeout=60s");
      }
      if (signinSelected) {
        const { prepareMaterialization } = await import("../helpers/signin/materialization.mjs");
        const { providerDns } = await import("../helpers/signin/dns.ts");
        dns = providerDns({ system, suffix, custody, localCluster, kubectl, kubeArgs, run });
        const { createOidcProviderMaterial } = await import("../helpers/oidc-provider-material.ts");
        providerMaterial = await createOidcProviderMaterial(directory, {
          hostname: "idp.signin-rehearsal.test",
          redirectUri: "https://console.signin-rehearsal.test/api/auth/providers/oidc/callback",
          run: (command, args) => run(command, args, { protectedInput: true, timeout: 10_000 }),
        });
        materialization = await prepareMaterialization({
          providerMaterial,
          supportIdentities,
          chartDirectory,
          system,
          release,
          directory,
          suffix,
          images,
          apply,
          kubectl,
          get,
          waitFor,
          run,
          custody,
          localCluster,
          bindProviderDns: dns.bindProviderDns,
          registerPortForward: (forwarder) => {
            providerForwarder = forwarder;
          },
        });
      }
      const configuration = createKubernetesInstallationConfiguration({
        authentication: { mode: "inCluster" },
        platformNamespace: system,
        gatewayImage: images.runtime,
        codexImage: images.runtime,
        cluster: `production-tui-${suffix}`,
      });
      if (!rehearsal) {
        // Only the TUI scenario creates a model Credential Source on this Installation.
        Object.assign(configuration.drivers, { token_service: { id: "occ", configuration: {} } });
      }
      // The native TUI runs as a second OpenClaw process inside the gateway container.
      configuration.drivers.compute.configuration.resources.gateway.limits.memory =
        productionGatewayMemoryLimit;
      await writeFile(join(directory, "installation.json"), JSON.stringify(configuration), {
        mode: 0o600,
      });
      const port = await availablePort();
      const baseURL = `https://localhost:${port}`;
      const databaseTLS = materialization?.helmOptions.databaseTLS;
      const imagePullPolicy = databaseTLS?.imagePullPolicy;
      assert.ok(
        imagePullPolicy === undefined ||
          imagePullPolicy === "Never" ||
          imagePullPolicy === "IfNotPresent",
      );
      const { adminEmail, adminPassword, serviceKey } = await installProductionHelmControlPlane({
        selection,
        images,
        namespace: system,
        release,
        directory,
        suffix,
        configuration,
        databaseTLS: databaseTLS && { ...databaseTLS, imagePullPolicy },
        chartDirectory,
        // Historical rehearsal charts keep their original credential contract.
        // Current-source workflow exercises automatic preparation through the CLI.
        bootstrapCredentials: custody ? "existing" : "generate",
        useChartResourceDefaults: returnSelected,
        createPostgresResource: custody?.create,
        authBaseURL: signinSelected
          ? "https://console.signin-rehearsal.test"
          : `https://${consoleHost}:${port}`,
        agentNativeAdminDomain: "agents.oce.localhost",
        installationName: `Production TUI ${suffix}`,
        apiClients: [{ namespace: system, podLabels: { app: "production-tui-proxy" } }],
        metrics: rehearsal
          ? undefined
          : {
              enabled: true,
              scraperNamespaceLabels: { "kubernetes.io/metadata.name": system },
              scraperPodLabels: { app: "production-tui-proxy" },
            },
        run: fixtureRun,
        kubernetes,
        createSecretValue: secret,
        record,
      });

      secrets.push(adminPassword, serviceKey);

      const san = ["DNS:localhost", "IP:127.0.0.1"];
      if (signinSelected || browserSelected) {
        san.unshift(`DNS:${signinSelected ? "console.signin-rehearsal.test" : consoleHost}`);
      }
      await run("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-keyout",
        join(directory, "tls.key"),
        "-out",
        join(directory, "tls.crt"),
        "-subj",
        "/CN=localhost",
        "-addext",
        `subjectAltName=${san.join(",")}`,
      ]);
      await createSecret("proxy-tls", {
        "tls.key": await readFile(join(directory, "tls.key"), "utf8"),
        "tls.crt": await readFile(join(directory, "tls.crt"), "utf8"),
      });
      await apply({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: metadata("proxy-code"),
        data: await productionTuiProxyData(),
      });
      if (signinSelected) {
        await apply({
          apiVersion: "networking.k8s.io/v1",
          kind: "NetworkPolicy",
          metadata: metadata("signin-operator-private"),
          spec: {
            podSelector: {
              matchLabels: {
                app: "production-tui-proxy",
              },
            },
            policyTypes: ["Ingress"],
          },
        });
      }
      await apply({
        apiVersion: "v1",
        kind: "Pod",
        metadata: metadata("operator", system, {
          app: "production-tui-proxy",
          "app.kubernetes.io/name": "approved-gateway-client",
        }),
        spec: {
          securityContext: { ...podSecurity, fsGroupChangePolicy: "OnRootMismatch" },
          containers: [
            {
              name: "operator",
              image: images.node,
              imagePullPolicy: "IfNotPresent",
              command: productionTuiProxyCommand,
              securityContext,
              resources,
              env: [
                ...(signinSelected
                  ? [
                      { name: "OCC_SIGNIN_PROXY", value: "1" },
                      {
                        name: "OCE_TEST_POD_UID",
                        valueFrom: { fieldRef: { fieldPath: "metadata.uid" } },
                      },
                    ]
                  : []),
                { name: "TLS_CERT_FILE", value: "/tls/tls.crt" },
                { name: "TLS_KEY_FILE", value: "/tls/tls.key" },
                {
                  name: "TARGET_URL",
                  value: `http://openclaw-enterprise-api.${system}.svc.cluster.local:8080`,
                },
              ],
              volumeMounts: [
                { name: "code", mountPath: "/code", readOnly: true },
                { name: "tls", mountPath: "/tls", readOnly: true },
                { name: "operator-private", mountPath: "/operator" },
              ],
              readinessProbe: { tcpSocket: { port: 8443 }, periodSeconds: 2 },
            },
          ],
          volumes: [
            { name: "code", configMap: { name: "proxy-code" } },
            { name: "tls", secret: { secretName: "proxy-tls" } },
            { name: "operator-private", emptyDir: {} },
          ],
        },
      });
      await waitPod("operator");
      if (signinSelected) {
        const { operatorExecutor } = await import("../helpers/signin/operator.ts");
        signinOperator = await operatorExecutor({
          custody,
          localCluster,
          get: async () => get("pod", "operator"),
          exec: (...args) =>
            run(
              "kubectl",
              [...kubeArgs, "-n", system, "exec", "pod/operator", "-c", "operator", "--", ...args],
              { protectedInput: true },
            ),
        });
        await signinOperator(
          "cp",
          "/operator/signin-gate.generation",
          "/operator/signin-gate.bootstrap",
        );
      }
      const forwarding = spawn(
        "kubectl",
        [
          ...kubeArgs,
          "-n",
          system,
          "port-forward",
          "pod/operator",
          `${port}:8443`,
          "--address",
          "127.0.0.1",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      operatorForwarder = ownPortForward(forwarding);
      let forwardOutput = "";
      forwarding.stdout.on("data", (data) => {
        forwardOutput += data;
      });
      forwarding.stderr.on("data", (data) => {
        forwardOutput += data;
      });
      await waitFor("TLS proxy forwarding", () => {
        if (operatorForwarder.error) {
          throw operatorForwarder.error;
        }
        assert(
          forwarding.exitCode === null && forwarding.signalCode === null,
          "operator forward exited",
        );
        return forwardOutput.includes("Forwarding from");
      });
      const ca = await readFile(join(directory, "tls.crt"));
      localServiceKeyFile = join(directory, "occ-service-key.json");
      const externalRequest = createProductionTuiRequest({
        baseURL,
        ca,
        serviceKey: () => serviceKey,
        secrets,
      });
      // The CLI accepts data.key without fabricated issuance or Installation metadata.
      await writeFile(localServiceKeyFile, JSON.stringify({ data: { key: serviceKey } }), {
        mode: 0o600,
        flag: "wx",
      });
      assert.equal((await stat(localServiceKeyFile)).mode & 0o777, 0o600);

      const occEnv = {
        OCC_URL: baseURL,
        OCC_SERVICE_KEY_FILE: localServiceKeyFile,
        OCC_CA_BUNDLE: join(directory, "tls.crt"),
        OPENAI_API_KEY: undefined,
      };
      const runGuideOcc = async (args) => {
        const output = await run(occCli, [...args, "--output", "json"], { env: occEnv });
        for (const value of secrets) {
          assert.ok(!output.includes(value), "Guide output leaked a credential");
        }
        return JSON.parse(output);
      };
      const request = async (method, path, body, expected = 200) => {
        const result = await externalRequest(method, path, body);
        assert.equal(
          result.status,
          expected,
          redact(`${method} ${path}: ${JSON.stringify(result.body)}`),
        );
        assert.ok(result.body && typeof result.body === "object");
        assert.ok(Object.hasOwn(result.body, "data"));
        assert.ok(Object.hasOwn(result.body, "meta"));
        return result.body;
      };
      const installation = await request("GET", "/installation");
      if (signinSelected) {
        signinSetup = {
          port,
          ca,
          adminEmail,
          adminPassword,
          installationId: installation.data.id,
          operator: signinOperator,
        };
      }
      const guideInstallation = await runGuideOcc(["installation", "get"]);
      assert.equal(guideInstallation.id, installation.data.id);
      // Bind the cluster and OCC identities before either image workflow can mutate the release.
      if (custody) {
        await custody.annotateInstallation(installation.data.id);
      } else {
        await kubectl(
          "-n",
          system,
          "annotate",
          "secret",
          "occ-installation-startup",
          `openclaw.dev/installation-id=${installation.data.id}`,
        );
      }
      const externalUnauthenticatedInstallation = await externalRequest(
        "GET",
        "/installation",
        undefined,
        {
          authenticated: false,
        },
      );
      assert.equal(externalUnauthenticatedInstallation.status, 401);
      await record("Precreated service-key authenticated production HTTPS Installation read", {
        installationId: installation.data.id,
      });
      const api = async (method, path, body, expected = 200) => {
        const result = await request(method, path, body, expected);
        return result.data;
      };
      return {
        api,
        baseURL,
        externalRequest,
        installationId: installation.data.id,
        occEnv,
        runGuideOcc,
        ...(browserSelected && {
          consoleCredentials: { email: adminEmail, password: adminPassword },
        }),
      };
    }

    async function provisionNamespace({ api, externalRequest, runGuideOcc }) {
      assert.equal(
        (await externalRequest("GET", "/installation", undefined, { authenticated: false })).status,
        401,
      );
      const namespace = await runGuideOcc(["namespace", "create", `production-tui-${suffix}`]);
      await record("Guide occ CLI created OCC Namespace through production HTTPS", {
        namespaceId: namespace.id,
      });
      const tenantMetadata = await waitFor("backing tenant namespace", async () => {
        const list = JSON.parse(
          await kubectl(
            "get",
            "namespaces",
            "-l",
            `openclaw.dev/namespace=${namespace.id}`,
            "-o",
            "json",
          ),
        );
        if (!list.items.length) {
          return false;
        }
        assert.equal(list.items.length, 1);
        assert.equal(list.items[0].metadata.annotations["openclaw.dev/namespace-id"], namespace.id);
        return list.items[0].metadata;
      });
      const tenant = asRecord(tenantMetadata)?.name;
      assert.ok(isNonEmptyString(tenant), "Backing Kubernetes Namespace requires a name");
      const gatewayTarget = kubernetesNamespaceName(namespace.id);
      assert.equal(gatewayTarget, tenant, "single-cluster Gateway uses the tenant namespace");
      await custody?.bindTenant(tenant, tenantMetadata.uid);
      names.push(tenant);
      for (const [name, role, account] of [
        ["worker", "worker", "worker"],
        ["configuration", "configuration", "api"],
        ["secrets", "api", "api"],
      ]) {
        await apply({
          apiVersion: "rbac.authorization.k8s.io/v1",
          kind: "RoleBinding",
          metadata: metadata(`production-tui-${name}`, tenant),
          roleRef: {
            apiGroup: "rbac.authorization.k8s.io",
            kind: "ClusterRole",
            name: `${release}-openclaw-tenant-${role}`,
          },
          subjects: [
            { kind: "ServiceAccount", name: `openclaw-enterprise-${account}`, namespace: system },
          ],
        });
      }
      await waitFor("backing Gateway namespace", async () => {
        const list = JSON.parse(
          await kubectl(
            "get",
            "namespaces",
            "-l",
            `openclaw.dev/gateway-namespace=${namespace.id}`,
            "-o",
            "json",
          ),
        );
        return list.items.some((item) => item.metadata.name === gatewayTarget);
      });
      await apply({
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: metadata("production-tui-gateway-worker", gatewayTarget),
        roleRef: {
          apiGroup: "rbac.authorization.k8s.io",
          kind: "ClusterRole",
          name: `${release}-openclaw-tenant-worker`,
        },
        subjects: [
          { kind: "ServiceAccount", name: "openclaw-enterprise-worker", namespace: system },
        ],
      });
      for (const role of ["configuration", "api"]) {
        await apply({
          apiVersion: "rbac.authorization.k8s.io/v1",
          kind: "RoleBinding",
          metadata: metadata(`production-tui-canonical-${role}`, gatewayTarget),
          roleRef: {
            apiGroup: "rbac.authorization.k8s.io",
            kind: "ClusterRole",
            name: `${release}-openclaw-tenant-${role}`,
          },
          subjects: [
            { kind: "ServiceAccount", name: "openclaw-enterprise-api", namespace: system },
          ],
        });
      }
      await waitFor("OCC Namespace ready", async () => {
        const current = await api("GET", `/namespaces/${namespace.id}`);
        assert.ok(!["failed", "deleting"].includes(current.status), `Namespace ${current.status}`);
        return current.status === "ready";
      });
      return { namespace, tenant };
    }

    async function provisionNamespaceAndAgent({ api, externalRequest, runGuideOcc }) {
      const { namespace, tenant } = await provisionNamespace({ api, externalRequest, runGuideOcc });
      // A connectivity demo has no identity wizard; first-run BOOTSTRAP.md would override its nonce prompt.
      const nativeConfiguration = createHarnessConfiguration("openclaw", model);
      nativeConfiguration.agents.defaults.skipBootstrap = true;
      nativeConfiguration.gateway.auth = {
        password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" },
      };
      const agentConfiguration = await api(
        "POST",
        `/namespaces/${namespace.id}/configurations`,
        { kind: "agent", values: nativeConfiguration },
        201,
      );
      const modelSource = await api(
        "POST",
        `/namespaces/${namespace.id}/credential-sources`,
        { name: `model-${suffix}`, type: "static", secret: process.env.OPENAI_API_KEY },
        201,
      );
      const modelBindings = {
        harnessAuth: { method: "credential_source", sourceId: modelSource.id },
        credentialSources: [{ sourceId: modelSource.id }],
      };
      const agent = await api(
        "POST",
        `/namespaces/${namespace.id}/agents`,
        {
          name: `tui-${suffix}`,
          configurationId: agentConfiguration.id,
          executionMode: "embedded",
          ...modelBindings,
        },
        201,
      );
      const stoppedAgent = await api(
        "POST",
        `/namespaces/${namespace.id}/agents`,
        {
          name: `stopped-${suffix}`,
          configurationId: agentConfiguration.id,
          executionMode: "embedded",
          ...modelBindings,
        },
        201,
      );
      const secondaryAgent = await api(
        "POST",
        `/namespaces/${namespace.id}/agents`,
        {
          name: `secondary-${suffix}`,
          configurationId: agentConfiguration.id,
          executionMode: "embedded",
          ...modelBindings,
        },
        201,
      );
      for (const target of [agent, stoppedAgent, secondaryAgent]) {
        // The Compute Driver, rather than this fixture, owns transport credential materialization.
        assert.deepEqual(
          await api(
            "POST",
            `/namespaces/${namespace.id}/agents/${target.id}/runtime-credentials`,
            {},
          ),
          { transportConfigured: true },
        );
      }
      const agentHash = hash(agent.id);
      await record("API-created Namespace ready with authenticated embedded Agents", {
        namespaceId: namespace.id,
        tenant,
        agentId: agent.id,
        secondaryAgentId: secondaryAgent.id,
        stoppedAgentId: stoppedAgent.id,
      });
      return { agent, agentHash, namespace, secondaryAgent, stoppedAgent, tenant };
    }

    function agentPods(agentId, revision) {
      const labels = [`openclaw.dev/agent=${agentId}`];
      if (revision) {
        labels.push(`openclaw.dev/revision=${revision}`);
      }
      return resourcesFor("pods", tenant, "-l", labels.join(","));
    }

    function readyGateway(agentId, revision) {
      return waitFor(`Ready gateway for ${revision}`, async () => {
        const matches = (await agentPods(agentId, revision)).filter(
          (pod) =>
            !pod.metadata.deletionTimestamp &&
            pod.status.phase === "Running" &&
            pod.spec.containers.some(({ name }) => name === "gateway") &&
            pod.status.conditions?.some(
              ({ type, status }) => type === "Ready" && status === "True",
            ),
        );
        assert.ok(matches.length <= 1, `Ambiguous gateway Pod for ${revision}`);
        return matches[0];
      });
    }

    function runningGatewayDigest(pod, expectedReference) {
      assert.equal(
        pod.spec.containers.find(({ name }) => name === "gateway")?.image,
        expectedReference,
      );
      const container = pod.status.containerStatuses?.find(({ name }) => name === "gateway");
      assert.ok(
        container?.ready && container.state?.running,
        "The selected Gateway must be running",
      );
      const digest = container.imageID?.match(/sha256:[a-f0-9]{64}$/u)?.[0];
      assert.ok(digest, "The runtime must report the running image identity");
      return digest;
    }

    async function prepareFleetBaselines() {
      const secondaryRevision = await api(
        "POST",
        `/namespaces/${namespace.id}/agents/${secondaryAgent.id}/deploy`,
        { development: true },
        202,
      );
      const stoppedRevision = await api(
        "POST",
        `/namespaces/${namespace.id}/agents/${stoppedAgent.id}/deploy`,
        { development: true },
        202,
      );
      await waitFor(
        "secondary baseline Agent initial revision",
        async () =>
          (await api("GET", `/namespaces/${namespace.id}/agents/${secondaryAgent.id}`))
            .activeRevisionId === secondaryRevision.id,
        300_000,
      );
      await waitFor(
        "stopped baseline Agent initial revision",
        async () =>
          (await api("GET", `/namespaces/${namespace.id}/agents/${stoppedAgent.id}`))
            .activeRevisionId === stoppedRevision.id,
        300_000,
      );
      let stoppedWork;
      if (upgradeImages) {
        const gateway = await readyGateway(stoppedAgent.id, stoppedRevision.id);
        const digest = runningGatewayDigest(gateway, images.runtime);
        const turn = await restart.start(gateway.metadata.name);
        const cancelled = await restart.abort(gateway.metadata.name, turn);
        stoppedWork = { turn, cancelled, digest };
      }
      const path = `/namespaces/${namespace.id}/agents/${stoppedAgent.id}`;
      await api("POST", `${path}/stop`, undefined, 202);
      await waitFor("stopped baseline Agent shutdown", async () => {
        const current = await api("GET", path);
        return (
          current.desiredRuntimeState === "stopped" &&
          current.activeRevisionId === undefined &&
          (!upgradeImages || (await agentPods(stoppedAgent.id)).length === 0)
        );
      });
      return {
        secondaryRevisionId: secondaryRevision.id,
        stoppedRevisionId: stoppedRevision.id,
        stoppedWork,
      };
    }

    async function proveProductionApiNetworkPolicy() {
      // Both clients use real listening services; a timeout alone is not a positive control.
      await apply({
        apiVersion: "v1",
        kind: "Pod",
        metadata: metadata("unapproved", foreign),
        spec: {
          securityContext: podSecurity,
          containers: [
            {
              name: "probe",
              image: images.node,
              imagePullPolicy: "IfNotPresent",
              securityContext,
              resources,
              command: [
                "node",
                "-e",
                "require('node:net').createServer(s=>s.end()).listen(8123,'0.0.0.0')",
              ],
              readinessProbe: { tcpSocket: { port: 8123 }, periodSeconds: 2 },
            },
          ],
        },
      });
      await waitPod("unapproved", foreign);
      const foreignIP = (await get("pod", "unapproved", foreign)).status.podIP;
      const probe = async (podNamespace, pod, host, targetPort, container) => {
        const code =
          "const net=require('node:net');const s=net.createConnection({host:process.argv[1],port:Number(process.argv[2])});s.setTimeout(3000);let done=false;function end(result){if(done)return;done=true;console.log(result);s.destroy()}s.on('connect',()=>end('connected'));s.on('timeout',()=>end('timeout'));s.on('error',e=>end(e.code));";
        return (
          await kubectl(
            "-n",
            podNamespace,
            "exec",
            pod,
            ...(container ? ["-c", container] : []),
            "--",
            "node",
            "-e",
            code,
            host,
            String(targetPort),
          )
        ).trim();
      };
      const apiService = (await get("service", "openclaw-enterprise-api")).spec.clusterIP;
      assert.equal(await probe(system, "operator", apiService, 8080), "connected");
      // Enforcing CNIs may REJECT immediately or DROP; the listening positive control stays live.
      assert.ok(
        ["timeout", "ECONNREFUSED", "EHOSTUNREACH"].includes(
          await probe(foreign, "unapproved", apiService, 8080),
        ),
      );
      assert.equal(await probe(system, "operator", apiService, 8080), "connected");
      assert.equal(await probe(system, "operator", foreignIP, 8123), "connected");
      // Both live OCC processes expose private metrics. Prove the allowed peer
      // can scrape, and the foreign peer cannot connect, against the same Pod IP.
      for (const component of ["api", "worker"]) {
        const pods = JSON.parse(
          await kubectl(
            "-n",
            system,
            "get",
            "pods",
            "-l",
            `app.kubernetes.io/component=${component},app.kubernetes.io/instance=${release}`,
            "-o",
            "json",
          ),
        );
        const running = pods.items.filter((pod) => pod.status.phase === "Running");
        assert.ok(running.length > 0, `${component} must have a running metrics target`);
        for (const pod of running) {
          const host = pod.status.podIP;
          assert.equal(await probe(system, "operator", host, 9464), "connected");
          assert.ok(
            ["timeout", "ECONNREFUSED", "EHOSTUNREACH"].includes(
              await probe(foreign, "unapproved", host, 9464),
            ),
          );
          const output = await kubectl(
            "-n",
            system,
            "exec",
            "operator",
            "--",
            "node",
            "-e",
            "fetch(process.argv[1]).then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text())})",
            `http://${host}:9464/metrics`,
          );
          assert.match(output, /occ_process_resident_memory_bytes/);
        }
      }
      await record("Production API NetworkPolicy allows operator and denies foreign namespace");
      return { foreignIP, probe };
    }

    const nativeTuiArgv = ({ pod, state, session, message, invalidGatewayPassword = false }) => [
      ...kubeArgs,
      "-n",
      tenant,
      "exec",
      "-it",
      pod,
      "-c",
      "gateway",
      "--",
      "env",
      "-u",
      "OPENAI_API_KEY",
      `OPENCLAW_STATE_DIR=${state}`,
      ...(invalidGatewayPassword ? [`OPENCLAW_GATEWAY_PASSWORD=invalid-${suffix}`] : []),
      "node",
      "/app/openclaw.mjs",
      "tui",
      "--session",
      session,
      ...(message ? ["--message", message] : []),
    ];

    async function exerciseRevisionCutover() {
      let previousPod;
      let firstRevision;
      let finalPod;
      let finalRevision;
      for (const round of [1, 2]) {
        // Each bodyless deployment freezes a new immutable revision of the same Agent.
        const revision = await api(
          "POST",
          `/namespaces/${namespace.id}/agents/${agent.id}/deploy`,
          { development: true },
          202,
        );
        const configMap = `gateway-${agentHash}-rev-${hash(revision.id)}`;
        await waitFor(
          `Agent active revision ${round}`,
          async () =>
            (await api("GET", `/namespaces/${namespace.id}/agents/${agent.id}`))
              .activeRevisionId === revision.id,
          300_000,
        );
        const gateway = await waitFor(`Ready gateway for revision ${round}`, async () => {
          const pods = await resourcesFor(
            "pods",
            tenant,
            "-l",
            `app.kubernetes.io/managed-by=openclaw-enterprise,openclaw.dev/namespace=${namespace.id},openclaw.dev/agent=${agent.id},openclaw.dev/workload-role=gateway`,
          );
          const matches = pods.filter(
            (pod) =>
              !pod.metadata.deletionTimestamp &&
              pod.status.phase === "Running" &&
              pod.status.conditions?.some(
                (condition) => condition.type === "Ready" && condition.status === "True",
              ) &&
              pod.spec.volumes.some((volume) => volume.configMap?.name === configMap),
          );
          assert.ok(matches.length <= 1, "Ambiguous active gateway Pod");
          return matches[0];
        });
        if (previousPod) {
          assert.notEqual(
            gateway.metadata.uid,
            previousPod.metadata.uid,
            "Cutover must serve the new immutable config in a new Pod",
          );
        }
        previousPod = gateway;
        if (round === 1) {
          firstRevision = revision.id;
        }
        finalPod = gateway.metadata.name;
        finalRevision = revision.id;
        if (round === 1) {
          const nonce = `DENIED_${suffix}`;
          const prompt = exactReplyPrompt(nonce);
          const output = await run("python3", [
            "tests/helpers/tui-pty.py",
            "expect-failure",
            "--deny-pattern",
            "gateway password mismatch",
            "--nonce",
            nonce,
            "--prompt",
            prompt,
            "--timeout",
            "60",
            "--",
            "kubectl",
            ...nativeTuiArgv({
              pod: gateway.metadata.name,
              state: `/tmp/occ-denied-${suffix}`,
              session: `denied-${suffix}`,
              message: prompt,
              invalidGatewayPassword: true,
            }),
          ]);
          for (const value of secrets) {
            assert.ok(!output.includes(value), "Denied TUI output leaked a credential");
          }
          assert.equal(JSON.parse(output).denied, true);
          await record("Fresh-state invalid gateway password rejected");
        }
        const first = `TUI_${round}_A_${randomBytes(8).toString("hex")}`;
        const second = `TUI_${round}_B_${randomBytes(8).toString("hex")}`;
        const firstPrompt = exactReplyPrompt(first);
        const secondPrompt = exactReplyPrompt(second);
        const output = await run(
          "python3",
          [
            "tests/helpers/tui-pty.py",
            "conversation",
            "--first-nonce",
            first,
            "--first-prompt",
            firstPrompt,
            "--second-nonce",
            second,
            "--second-prompt",
            secondPrompt,
            "--timeout",
            "240",
            "--",
            "kubectl",
            ...nativeTuiArgv({
              pod: gateway.metadata.name,
              state: `/tmp/occ-tui-${suffix}`,
              session: `production-${suffix}-${round}`,
              message: firstPrompt,
            }),
          ],
          { timeout: 550_000 },
        );
        for (const value of secrets) {
          assert.ok(!output.includes(value), "TUI output leaked a credential");
        }
        const conversation = JSON.parse(output);
        assert.equal(conversation.exitCode, 0);
        await writeFile(join(directory, `tui-revision-${round}.json`), output, { mode: 0o600 });
        assert.equal(
          (await get("pod", gateway.metadata.name, tenant)).metadata.uid,
          gateway.metadata.uid,
        );
        assert.equal(
          await kubectl(
            "-n",
            tenant,
            "exec",
            gateway.metadata.name,
            "-c",
            "gateway",
            "--",
            "node",
            "-e",
            "fetch('http://127.0.0.1:8080/readyz').then(r=>{if(!r.ok)process.exit(1);console.log('ready')})",
          ),
          "ready\n",
        );
        await record(
          `Revision ${round}: two assistant replies in one TUI, Ctrl+D leaves gateway ready`,
          {
            revisionId: revision.id,
            pod: gateway.metadata.name,
            podUid: gateway.metadata.uid,
            configMap,
            firstReply: conversation.firstReplyLine,
            secondReply: conversation.secondReplyLine,
          },
        );
        const gatewayService = (await get("service", `gateway-${agentHash}`, tenant)).spec
          .clusterIP;
        assert.equal(await probe(system, "operator", gatewayService, 8080), "connected");
        assert.ok(
          ["timeout", "ECONNREFUSED", "EHOSTUNREACH"].includes(
            await probe(foreign, "unapproved", gatewayService, 8080),
          ),
        );
        assert.equal(await probe(system, "operator", gatewayService, 8080), "connected");
        assert.ok(
          ["timeout", "ECONNREFUSED", "EHOSTUNREACH"].includes(
            await probe(tenant, gateway.metadata.name, foreignIP, 8123, "gateway"),
          ),
        );
        assert.equal(await probe(system, "operator", foreignIP, 8123), "connected");
        await record(`Revision ${round}: gateway ingress and private egress isolation`);
      }
      return {
        pod: finalPod,
        revisionId: finalRevision,
        successfulWorkerRevisionId: firstRevision,
      };
    }

    async function verifyCredentialBoundariesAndPrepareHandoff(finalGateway) {
      const { pod: finalPod, revisionId: finalRevision } = finalGateway;
      for (const [verb, resource, expected] of [
        ["get", "secrets", "yes"],
        ["create", "rolebindings", "no"],
      ]) {
        const allowed = await run(
          "kubectl",
          [
            ...kubeArgs,
            "-n",
            tenant,
            "auth",
            "can-i",
            verb,
            resource,
            "--as",
            `system:serviceaccount:${system}:openclaw-enterprise-worker`,
          ],
          { allowFailure: true },
        );
        assert.equal(allowed.trim(), expected, `Worker ${verb} ${resource} authority`);
      }
      const systemPods = await resourcesFor(
        "pods",
        system,
        "-l",
        "app.kubernetes.io/name=openclaw-enterprise",
      );
      for (const pod of systemPods.filter((item) => item.status.phase === "Running")) {
        await kubectl(
          "-n",
          system,
          "exec",
          pod.metadata.name,
          "--",
          "node",
          "-e",
          "if(process.env.OPENAI_API_KEY)process.exit(1)",
        );
        const logs = await kubectl(
          "-n",
          system,
          "logs",
          pod.metadata.name,
          "--all-containers",
          "--tail=200",
        );
        for (const value of secrets) {
          assert.ok(!logs.includes(value), "Control-plane log leaked a credential");
        }
      }
      const gatewayLogs = await kubectl(
        "-n",
        tenant,
        "logs",
        finalPod,
        "-c",
        "gateway",
        "--tail=200",
      );
      for (const value of secrets) {
        assert.ok(!gatewayLogs.includes(value), "Gateway log leaked a credential");
      }
      await record("Worker least privilege and credential output boundaries");
      if (localServiceKeyFile) {
        await rm(localServiceKeyFile, { force: true });
      }
      await record("Private service-key working copies removed before handoff");
      await record("No controller session required before interactive handoff");
      const attach = [
        "kubectl",
        ...nativeTuiArgv({
          pod: finalPod,
          state: `/tmp/occ-tui-${suffix}`,
          session: `production-${suffix}-2`,
        }),
      ];
      await writeFile(
        join(directory, "attach.sh"),
        "#!/bin/sh\nexec " + attach.map(shellQuote).join(" ") + "\n",
        { mode: 0o700 },
      );
      evidence.attachScript = join(directory, "attach.sh");
      await record("Final production setup attachable", {
        tenant,
        agentId: agent.id,
        revisionId: finalRevision,
        pod: finalPod,
      });
      context.diagnostic(`Evidence directory: ${directory}`);
    }

    async function exerciseIndependentImageUpgrades(finalGateway) {
      if (!upgradeImages) {
        context.diagnostic(
          "SKIP distinct-image lifecycle and independent upgrade checks: set both OCC_TEST_PRODUCTION_UPGRADE_*_IMAGE values",
        );
        return finalGateway;
      }

      assert.ok(stoppedWork, "The stopped Agent must have cancelled a turn before the upgrade");

      const sourceRevision = (await run("git", ["rev-parse", "HEAD"], { timeout: 30_000 })).trim();
      const valuesPath = join(directory, "values.yaml");
      const installationPath = join(directory, "installation.yaml");
      await writeFile(valuesPath, await readFile(join(directory, "values.json")), { mode: 0o600 });
      await writeFile(installationPath, await readFile(join(directory, "installation.json")), {
        mode: 0o600,
      });
      const upgradeProfile = join(directory, "controller-upgrade.json");
      await writeFile(
        upgradeProfile,
        JSON.stringify({
          kubeconfig: resolve(selection.kubeconfigPath),
          context: selection.kubernetesContext,
          namespace: system,
          release,
          installationDirectory: directory,
          sourceRevision,
          images: { controller: upgradeImages.controller },
          occ: occCli,
        }),
        { mode: 0o600 },
      );
      const installationKubeArgs = [...kubeArgs, "--namespace", system];
      const readInstallation = (name) =>
        readImmutableInstallationSecret(run, installationKubeArgs, name);
      const originalSecret = await readInstallation("occ-installation-startup");
      const assertMountedInstallation = async (name) => {
        const initialization = await get("job", `${release}-initialization`);
        assertInstallationVolume(initialization.spec.template.spec, name);
        const initializationPods = await resourcesFor(
          "pods",
          system,
          "-l",
          `batch.kubernetes.io/controller-uid=${initialization.metadata.uid}`,
        );
        assert.equal(initializationPods.length, 1, "expected the successful initializer Pod");
        assertInstallationVolume(initializationPods[0].spec, name);
        for (const component of ["api", "worker"]) {
          const deployment = await get("deployment", `openclaw-enterprise-${component}`);
          assertInstallationVolume(deployment.spec.template.spec, name);
          const pods = await resourcesFor(
            "pods",
            system,
            "-l",
            `app.kubernetes.io/instance=${release},app.kubernetes.io/component=${component}`,
          );
          const running = pods.filter(
            (pod) => !pod.metadata.deletionTimestamp && pod.status.phase === "Running",
          );
          assert.equal(running.length, 1, "expected one serving controller Pod");
          assertInstallationVolume(running[0].spec, name);
        }
      };
      const controllerEvidence = join(directory, "controller-upgrade");
      context.diagnostic(
        `Controller upgrade observations: ${join(directory, "forward-api-availability.json")}`,
      );
      const releaseMetadata = JSON.parse(
        await run("helm", [
          "get",
          "metadata",
          release,
          "--kubeconfig",
          selection.kubeconfigPath,
          "--kube-context",
          selection.kubernetesContext,
          "--namespace",
          system,
          "--output",
          "json",
        ]),
      );
      assert.equal(
        releaseMetadata.applyMethod,
        "ssa",
        "The incumbent release must use server-side apply",
      );
      await record("Incumbent Helm release uses server-side apply", {
        applyMethod: releaseMetadata.applyMethod,
      });
      const writers = [
        "deployment/openclaw-enterprise-api",
        "deployment/openclaw-enterprise-worker",
      ];
      await kubectl(
        "-n",
        system,
        "annotate",
        ...writers,
        "--field-manager=other-operator",
        "upgrade-observation=retained",
      );
      const upgradeController = () =>
        measureUpgradeAvailability(
          externalRequest,
          installationId,
          directory,
          () =>
            run(
              occCli,
              [
                "installation",
                "upgrade",
                "apply",
                "--profile",
                upgradeProfile,
                "--evidence-dir",
                controllerEvidence,
                "--auto-approve",
                "--",
                "--verify-agent",
                agent.id,
                "--verify-agent-namespace",
                namespace.id,
                "--timeout-seconds",
                "600",
              ],
              { timeout: 900_000, env: occEnv, protectedInput: true },
            ),
          (details) =>
            record("Independent controller upgrade API availability observations", details),
        );
      const controllerOutput = await observeControllerEndpoints(
        { run, kubeArgs, namespace: system, release, directory },
        upgradeController,
      );
      assert.ok(
        controllerOutput.includes("no Agent deployments were requested"),
        "Controller upgrade completion message was absent",
      );
      const gatewayContinuity = await readGatewayContinuity(controllerEvidence, {
        namespaceId: namespace.id,
        agentId: agent.id,
        revisionId: finalGateway.revisionId,
      });
      for (const component of ["api", "worker"]) {
        const deployment = `openclaw-enterprise-${component}`;
        await kubectl("-n", system, "rollout", "status", `deployment/${deployment}`);
        const observed = JSON.parse(
          await kubectl(
            "-n",
            system,
            "get",
            `deployment/${deployment}`,
            "--show-managed-fields",
            "-o",
            "json",
          ),
        );
        assert.equal(observed.spec.replicas, 1);
        assert.equal(
          observed.spec.template.spec.containers.find((container) => container.name === component)
            .image,
          upgradeImages.controller,
        );
        assert.equal(observed.metadata.annotations["upgrade-observation"], "retained");
        assert.ok(
          observed.metadata.managedFields.some(
            (entry) =>
              entry.manager === "other-operator" &&
              entry.fieldsV1["f:metadata"]?.["f:annotations"]?.["f:upgrade-observation"],
          ),
        );
        assert.ok(
          observed.metadata.managedFields.some(
            (entry) =>
              entry.manager === "helm" &&
              entry.operation === "Apply" &&
              entry.fieldsV1["f:spec"]?.["f:replicas"],
          ),
          `Helm must own replicas after restoring ${deployment}`,
        );
      }
      assertInstallationSecretRetained(
        await readInstallation(originalSecret.metadata.name),
        originalSecret,
      );
      await assertMountedInstallation(originalSecret.metadata.name);
      const controllerInventory = await waitFor(
        "fleet inventory after the independent controller upgrade",
        async () => {
          try {
            return await runGuideOcc(["installation", "deployment-inventory"]);
          } catch (error) {
            if (String(error).includes("HTTP 502")) {
              return false;
            }
            throw error;
          }
        },
        30_000,
      );
      assert.ok(controllerInventory.namespaces.some((candidate) => candidate.id === namespace.id));
      assert.equal(
        (await api("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).activeRevisionId,
        finalGateway.revisionId,
      );
      assert.equal(
        (await api("GET", `/namespaces/${namespace.id}/agents/${secondaryAgent.id}`))
          .activeRevisionId,
        secondaryBaselineRevision,
      );
      await record("Independent controller upgrade retained Agent revisions", {
        controllerImage: upgradeImages.controller,
        ...gatewayContinuity,
      });

      // Select hosted discovery only in the candidate, preserving the live baseline.
      const candidateValuesPath = join(directory, "candidate-values.json");
      const candidateInstallationPath = join(directory, "candidate-installation.json");
      const candidateValues = JSON.parse(await run("yq", ["-o=json", ".", valuesPath]));
      candidateValues.api = {
        ...candidateValues.api,
      };
      const candidateInstallation = JSON.parse(await run("yq", ["-o=json", ".", installationPath]));
      candidateInstallation.drivers.plugin = [
        {
          id: "codex-plugin",
          configuration: { catalogSource: "hosted" },
        },
      ];
      // Stage the final runtime configuration before stopping either controller.
      // The original immutable reference remains available for retained releases.
      const successorName = "occ-installation-successor";
      const successorConfiguration = structuredClone(candidateInstallation);
      successorConfiguration.drivers.compute.configuration.images.gateway = upgradeImages.runtime;
      successorConfiguration.drivers.compute.configuration.images.agent = upgradeImages.runtime;
      const successorObject = {
        apiVersion: "v1",
        kind: "Secret",
        metadata: {
          ...metadata(successorName),
          annotations: {
            "openclaw.dev/installation-id":
              originalSecret.metadata.annotations["openclaw.dev/installation-id"],
          },
        },
        immutable: true,
        type: originalSecret.type,
        data: {
          ...originalSecret.data,
          "installation.yaml": Buffer.from(JSON.stringify(successorConfiguration)).toString(
            "base64",
          ),
        },
      };
      const successorUID = (
        await writeFixtureObject(
          run,
          kubeArgs,
          "create",
          successorObject,
          "jsonpath={.metadata.uid}",
        )
      ).trim();
      const successor = await readInstallation(successorName);
      assert.equal(successor.metadata.uid, successorUID, "staged Installation Secret was replaced");
      assert.notEqual(successor.metadata.uid, originalSecret.metadata.uid);
      candidateValues.installation.secretName = successorName;
      const retainInstallationSecrets = async () => {
        assertInstallationSecretRetained(
          await readInstallation(originalSecret.metadata.name),
          originalSecret,
        );
        assertInstallationSecretRetained(await readInstallation(successorName), successor);
      };
      await writeFile(candidateValuesPath, JSON.stringify(candidateValues), { mode: 0o600 });
      await writeFile(candidateInstallationPath, JSON.stringify(candidateInstallation), {
        mode: 0o600,
      });
      const upgradeEvidence = join(directory, "runtime-upgrade");
      const runtimeArguments = [
        "--kubeconfig",
        selection.kubeconfigPath,
        "--context",
        selection.kubernetesContext,
        "--namespace",
        system,
        "--release",
        release,
        "--values",
        valuesPath,
        "--installation",
        installationPath,
        "--candidate-values",
        candidateValuesPath,
        "--candidate-installation",
        candidateInstallationPath,
        "--runtime-image",
        upgradeImages.runtime,
        "--source-revision",
        sourceRevision,
        "--evidence-dir",
        upgradeEvidence,
        "--occ",
        occCli,
        "--timeout-seconds",
        "600",
      ];
      const upgradeEnvironment = {
        OCC_URL: baseURL,
        OCC_SERVICE_KEY_FILE: localServiceKeyFile,
        OCC_CA_BUNDLE: join(directory, "tls.crt"),
        OPENAI_API_KEY: undefined,
      };

      // Interrupt after real quiescence and local preparation, before the Helm
      // submission marker. Resume must retain the staged reference and fleet.
      const wrapperDirectory = join(directory, "interrupted-upgrade-bin");
      await mkdir(wrapperDirectory);
      const realHelm = (await run("sh", ["-c", "command -v helm"])).trim();
      const wrapper = join(wrapperDirectory, "helm");
      await writeFile(
        wrapper,
        `#!/bin/sh\nif [ "$1" = status ] && [ -f ${shellQuote(join(upgradeEvidence, "quiescence-worker-deployment.json"))} ]; then exit 75; fi\nexec ${shellQuote(realHelm)} "$@"\n`,
        { mode: 0o700 },
      );
      const runtimeReceipt = "runtime-api-availability.json";
      context.diagnostic(
        `Runtime interruption and resume observations: ${join(directory, runtimeReceipt)}`,
      );
      const current = await readyGateway(agent.id, finalGateway.revisionId);
      const interrupted = await restart.start(current.metadata.name);
      const output = await measureUpgradeAvailability(
        externalRequest,
        installationId,
        directory,
        async () => {
          await assert.rejects(
            run("scripts/upgrade-production-images", runtimeArguments, {
              timeout: 900_000,
              env: {
                ...upgradeEnvironment,
                PATH: `${wrapperDirectory}:${process.env.PATH}`,
              },
            }),
            /failed \(75\)/u,
          );
          await retainInstallationSecrets();
          assert.ok(
            Buffer.from(successor.data["installation.yaml"], "base64").toString() ===
              (await readFile(join(upgradeEvidence, "candidate-installation.yaml"), "utf8")),
            "prepared Installation bytes differ from the staged immutable Secret",
          );
          await assert.rejects(readFile(join(upgradeEvidence, "helm-started")), { code: "ENOENT" });
          for (const component of ["api", "worker"]) {
            assert.equal(
              (await get("deployment", `openclaw-enterprise-${component}`)).spec.replicas,
              0,
            );
          }
          // The same turn must still be running after both writers quiesce.
          assert.equal(
            (await get("pod", current.metadata.name, tenant)).metadata.uid,
            current.metadata.uid,
          );
          await restart.assertActive(current.metadata.name, interrupted);
          return run("scripts/upgrade-production-images", [...runtimeArguments, "--resume"], {
            timeout: 900_000,
            env: upgradeEnvironment,
          });
        },
        (details) =>
          record("Runtime interruption and resume API availability observations", details),
        runtimeReceipt,
      );
      assert.match(
        output,
        /runtime image; controller image remained unchanged and 2 running Agents selected new revisions/u,
      );
      await retainInstallationSecrets();
      await assertMountedInstallation(successorName);
      const apiDeployment = await get("deployment", "openclaw-enterprise-api");
      const apiContainer = apiDeployment.spec.template.spec.containers.find(
        ({ name }) => name === "api",
      );
      assert.equal(
        apiContainer.env.find(({ name }) => name === "OCC_CONFIG_PATH").value,
        "/etc/openclaw/installation/installation.yaml",
      );
      const upgradedInstallation = JSON.parse(await run("yq", ["-o=json", ".", installationPath]));
      assert.equal(upgradedInstallation.drivers.plugin[0].configuration.catalogSource, "hosted");
      for (const component of ["api", "worker"]) {
        const observed = await kubectl(
          "-n",
          system,
          "get",
          `deployment/openclaw-enterprise-${component}`,
          "-o",
          `jsonpath={.spec.template.spec.containers[?(@.name=='${component}')].image}`,
        );
        assert.equal(observed, upgradeImages.controller);
      }
      const deployments = (await readFile(join(upgradeEvidence, "deployments.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(deployments.length, 2);
      assert.ok(deployments.every((deployment) => deployment.namespaceId === namespace.id));
      const primaryDeployment = deployments.find((deployment) => deployment.agentId === agent.id);
      const secondaryDeployment = deployments.find(
        (deployment) => deployment.agentId === secondaryAgent.id,
      );
      assert.ok(primaryDeployment);
      assert.ok(secondaryDeployment);
      assert.notEqual(primaryDeployment.deploymentId, finalGateway.revisionId);
      assert.notEqual(secondaryDeployment.deploymentId, secondaryBaselineRevision);
      const doctorEvidence = (await readdir(join(upgradeEvidence, "status"))).filter((name) =>
        name.endsWith(".doctor.json"),
      );
      assert.equal(doctorEvidence.length, 2);
      for (const name of doctorEvidence) {
        assert.equal(
          JSON.parse(await readFile(join(upgradeEvidence, "status", name), "utf8")).ok,
          true,
        );
      }
      const upgradedRevision = primaryDeployment.deploymentId;
      const gateway = await readyGateway(agent.id, upgradedRevision);
      await restart.assertResumed(gateway.metadata.name, interrupted);
      await record("Interrupted turn completed after the runtime image upgrade", {
        previousRevisionId: finalGateway.revisionId,
        revisionId: upgradedRevision,
        runningImageDigest: runningGatewayDigest(gateway, upgradeImages.runtime),
      });

      const firstNonce = `UPGRADE_A_${randomBytes(8).toString("hex")}`;
      const secondNonce = `UPGRADE_B_${randomBytes(8).toString("hex")}`;
      const firstPrompt = exactReplyPrompt(firstNonce);
      const secondPrompt = exactReplyPrompt(secondNonce);
      const modelOutput = await run(
        "python3",
        [
          "tests/helpers/tui-pty.py",
          "conversation",
          "--first-nonce",
          firstNonce,
          "--first-prompt",
          firstPrompt,
          "--second-nonce",
          secondNonce,
          "--second-prompt",
          secondPrompt,
          "--timeout",
          "240",
          "--",
          "kubectl",
          ...nativeTuiArgv({
            pod: gateway.metadata.name,
            state: `/tmp/occ-upgrade-${suffix}`,
            session: `upgrade-${suffix}`,
            message: firstPrompt,
          }),
        ],
        { timeout: 300_000 },
      );
      for (const value of secrets) {
        assert.ok(!modelOutput.includes(value), "Upgrade TUI output leaked a credential");
      }
      assert.equal(JSON.parse(modelOutput).exitCode, 0);
      const stoppedAgentPath = `/namespaces/${namespace.id}/agents/${stoppedAgent.id}`;
      const stopped = await api("GET", stoppedAgentPath);
      assert.equal(stopped.desiredRuntimeState, "stopped");
      assert.equal(stopped.activeRevisionId, undefined);
      assert.deepEqual(await agentPods(stoppedAgent.id), [], "The stopped Agent must have no Pods");
      const revisions = await api("GET", `${stoppedAgentPath}/revisions`);
      // The history exposes an unexpected deployment even if its workload failed.
      assert.deepEqual(
        revisions.map(({ id }) => id),
        [stoppedBaselineRevision],
      );
      const resumed = await api("POST", `${stoppedAgentPath}/deploy`, { development: true }, 202);
      assert.notEqual(resumed.id, stoppedBaselineRevision);
      await waitFor("the explicit deployment to select its ready revision", async () => {
        const current = await api("GET", stoppedAgentPath);
        return current.desiredRuntimeState === "running" && current.activeRevisionId === resumed.id;
      });
      const restarted = await readyGateway(stoppedAgent.id, resumed.id);
      const observedDigest = runningGatewayDigest(restarted, upgradeImages.runtime);
      assert.equal(
        observedDigest,
        runningGatewayDigest(gateway, upgradeImages.runtime),
        "The restarted Agent must run the same image as the replaced Agent",
      );
      assert.notEqual(
        observedDigest,
        stoppedWork.digest,
        "The restarted Agent must run the new image",
      );
      await restart.assertStillCancelled(
        restarted.metadata.name,
        stoppedWork.turn,
        stoppedWork.cancelled,
      );
      await record("Stopped Agent deployed explicitly and retained its cancelled turn", {
        previousRevisionId: stoppedBaselineRevision,
        revisionId: resumed.id,
        runningImageDigest: observedDigest,
      });
      await retainInstallationSecrets();
      await record("Independent runtime image upgrade and fresh model reply", {
        installationReferences: {
          original: { name: originalSecret.metadata.name, uid: originalSecret.metadata.uid },
          successor: { name: successorName, uid: successor.metadata.uid },
          retained: true,
        },
        previousRevisionId: finalGateway.revisionId,
        revisionId: upgradedRevision,
        controllerImage: upgradeImages.controller,
        runtimeImage: upgradeImages.runtime,
        pod: gateway.metadata.name,
      });
      return {
        pod: gateway.metadata.name,
        revisionId: upgradedRevision,
        successfulWorkerRevisionId: upgradedRevision,
      };
    }

    const {
      api,
      baseURL,
      externalRequest,
      installationId,
      occEnv,
      runGuideOcc,
      consoleCredentials,
    } = await installProductionControlPlane();
    if (rehearsal) {
      await custody.assertPostgres();
      await custody.assertRelease();
      const { namespace, tenant } = await provisionNamespace({ api, externalRequest, runGuideOcc });
      if (signinSelected) {
        const { rehearseSignin } = await import("../helpers/signin/scenario.ts");
        try {
          await rehearseSignin({
            rehearsal,
            system,
            release,
            directory,
            custody,
            kubectl,
            kubeArgs,
            localCluster,
            waitFor,
            run,
            record,
            api,
            namespace,
            tenant,
            materialization,
            signinSetup,
            dns,
          });
        } catch (error) {
          signinFailure = error;
          throw error;
        }
        rehearsalComplete = true;
        return;
      }
      if (onlineSelected) {
        await rehearseOnlineMigration({
          controllers: rehearsal,
          namespace: system,
          release,
          directory,
          run,
          kubectl,
          externalRequest,
          custody,
          localCluster,
          waitFor,
          record,
        });
        rehearsalComplete = true;
        return;
      }
      let consoleBrowser;
      if (browserSelected) {
        assert.ok(rehearsal.recovery && consoleCredentials);
        const { productionUpgradeBrowser } =
          await import("../helpers/production-upgrade-browser.ts");
        const consoleURL = new URL(baseURL);
        consoleURL.hostname = consoleHost;
        consoleBrowser = productionUpgradeBrowser({
          certificate: join(directory, "tls.crt"),
          origin: consoleURL.origin,
          namespaceId: namespace.id,
          credentials: consoleCredentials,
          revisions: {
            previous: rehearsal.previous.revision,
            candidate: rehearsal.candidate.revision,
            recovery: rehearsal.recovery.revision,
          },
          record,
        });
      }
      await rehearsePopulatedReturn({
        controllers: rehearsal,
        ordinaryUpgrade,
        kubeconfig: selection.kubeconfigPath,
        context: selection.kubernetesContext,
        namespace: system,
        release,
        directory,
        occ: occCli,
        occEnv,
        namespaceId: namespace.id,
        tenant,
        runtime: images.runtime,
        run,
        kubectl,
        api,
        externalRequest,
        custody,
        localCluster,
        waitFor,
        record: consoleBrowser?.observe ?? record,
      }).finally(() => consoleBrowser?.close());
      rehearsalComplete = true;
      consoleBrowser?.assertPassed();
      return;
    }
    const { agent, agentHash, namespace, secondaryAgent, stoppedAgent, tenant } =
      await provisionNamespaceAndAgent({
        api,
        externalRequest,
        runGuideOcc,
      });
    const restart = productionTuiRestart({ kubectl, tenant, waitFor });
    const {
      secondaryRevisionId: secondaryBaselineRevision,
      stoppedRevisionId: stoppedBaselineRevision,
      stoppedWork,
    } = await prepareFleetBaselines();
    const { foreignIP, probe } = await proveProductionApiNetworkPolicy();
    const finalGateway = await exerciseRevisionCutover();
    assert.ok(otelLogs, "The installed TUI journey must construct an OTLP observation");
    await assertProductionTuiOtelLogs({
      observation: otelLogs,
      secrets,
      pods: {
        listPods: (component) =>
          resourcesFor(
            "pods",
            system,
            "-l",
            `app.kubernetes.io/name=openclaw-enterprise,app.kubernetes.io/component=${component}`,
          ),
        getGatewayPod: (name) => get("pod", name, tenant),
      },
      namespace,
      agent,
      finalGateway,
    });
    const releaseGateway = await exerciseIndependentImageUpgrades(finalGateway);
    await verifyCredentialBoundariesAndPrepareHandoff(releaseGateway);
  },
);
