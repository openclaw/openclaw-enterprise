import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { protectedJSON, runFixtureCommand } from "./production-rehearsal-custody.ts";

type UpgradeInputs = {
  receiptDirectory: string;
  kubeconfig: string;
  context: string;
  namespace: string;
  url: string;
  ca: string;
  serviceKeyFile: string;
  installationId: string;
  incumbentImage: string;
  candidateImage: string;
};

type ControllerPod = {
  metadata: { deletionTimestamp?: string };
  spec: { containers: { name: string; image: string }[] };
  status: {
    containerStatuses?: { name: string; ready: boolean; imageID: string }[];
    conditions?: { type: string; status: string }[];
  };
};

export async function applyPopulatedControllerUpgrade(inputs: UpgradeInputs) {
  const origin = new URL(inputs.url);
  const cluster = inputs.context.replace(/^k3d-/, "");
  assert.equal(origin.protocol, "https:");
  assert.equal(origin.hostname, `console.${cluster}.oce.localhost`);
  assert.ok(origin.port && !origin.username && !origin.password);
  // Go needs the same loopback routing as the browser. Forward only an encrypted
  // connection to this installation's browser port; OCC still verifies the hostname and CA.
  const proxy = createServer((_req, res) => res.writeHead(405).end());
  proxy.on("connect", (request, downstream, head) => {
    if (request.url !== origin.host) {
      downstream.destroy();
      return;
    }
    const upstream = connect(Number(origin.port), "127.0.0.1");
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.once("close", () => upstream.destroy());
    upstream.once("close", () => downstream.destroy());
    upstream.once("connect", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const address = proxy.address();
    assert.ok(address && typeof address !== "string");
    await upgradeInstalledRelease(inputs, `http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
}

async function upgradeInstalledRelease(inputs: UpgradeInputs, proxy: string) {
  const release = "openclaw-enterprise";
  const { kubeconfig, context, namespace, incumbentImage, candidateImage } = inputs;
  const digest = (image: string) => {
    const match = /^[^\s@]+@(sha256:[0-9a-f]{64})$/.exec(image);
    assert.ok(match, "the controller must have an immutable image reference");
    return match[1];
  };
  assert.notEqual(digest(incumbentImage), digest(candidateImage));
  const kubectl = ["--kubeconfig", kubeconfig, "--context", context, "--namespace", namespace];
  const helm = ["--kubeconfig", kubeconfig, "--kube-context", context, "--namespace", namespace];
  const cli = resolve("bin/occ");
  const env = {
    OCC_URL: inputs.url,
    OCC_SERVICE_KEY_FILE: inputs.serviceKeyFile,
    OCC_CA_BUNDLE: inputs.ca,
    OCC_NAMESPACE: undefined,
    HTTPS_PROXY: proxy,
    NO_PROXY: "127.0.0.1,::1",
  };
  // Kubernetes Secrets, Helm values, and OCC responses must stay out of test logs.
  const run = (command: string, args: string[], timeout = 120_000) =>
    runFixtureCommand(command, args, { env, timeout, protectedInput: true });
  const installationId = async () =>
    protectedJSON<{ id: string }>(await run(cli, ["installation", "get", "--output", "json"])).id;
  const checkWriters = async (image: string) => {
    const runningImages: Record<string, string> = {};
    for (const role of ["api", "worker"]) {
      await run("kubectl", [
        ...kubectl,
        "rollout",
        "status",
        `deployment/openclaw-enterprise-${role}`,
        "--timeout=120s",
      ]);
      const pods = protectedJSON<{ items: ControllerPod[] }>(
        await run("kubectl", [
          ...kubectl,
          "get",
          "pods",
          "-l",
          `app.kubernetes.io/instance=${release},app.kubernetes.io/component=${role}`,
          "-o",
          "json",
        ]),
      ).items.filter((pod) => !pod.metadata.deletionTimestamp);
      assert.equal(pods.length, 1, `expected one ${role} Pod`);
      const pod = pods[0]!;
      assert.ok(pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"));
      assert.equal(pod.spec.containers.find((c) => c.name === role)?.image, image);
      const container = pod.status.containerStatuses?.find((c) => c.name === role);
      assert.ok(container?.ready && container.imageID, `${role} must run the selected image`);
      runningImages[role] = container.imageID;
    }
    return runningImages;
  };

  assert.match(await run("helm", ["version", "--template", "{{.Version}}"]), /^v4\./);
  const metadata = protectedJSON<{ applyMethod: string }>(
    await run("helm", [...helm, "get", "metadata", release, "-o", "json"]),
  );
  assert.equal(metadata.applyMethod, "ssa");
  assert.equal(await installationId(), inputs.installationId);
  const before = await checkWriters(incumbentImage);

  // Take the upgrade inputs from the installed release. The launcher's input files
  // predate any subsequent Installation or Helm changes.
  const directory = await mkdtemp(join(tmpdir(), "oce-populated-openshell-"));
  const evidence = join(directory, "evidence");
  let phase = "read-installed-release";
  try {
    const values = await run("helm", [...helm, "get", "values", release, "-o", "json"]);
    const settings = protectedJSON<{ installation?: { secretName?: string; key?: string } }>(
      values,
    );
    const secretName = settings.installation?.secretName ?? "occ-installation-startup";
    const key = settings.installation?.key ?? "installation.yaml";
    const secret = protectedJSON<{
      metadata: { annotations?: Record<string, string>; resourceVersion: string };
      data: Record<string, string>;
    }>(await run("kubectl", [...kubectl, "get", "secret", secretName, "-o", "json"]));
    const annotation = "openclaw.dev/installation-id";
    const bound = secret.metadata.annotations?.[annotation];
    if (bound === undefined) {
      // Bind only the exact version just read, without overwriting another identity.
      await run("kubectl", [
        ...kubectl,
        "annotate",
        "secret",
        secretName,
        `${annotation}=${inputs.installationId}`,
        `--resource-version=${secret.metadata.resourceVersion}`,
      ]);
    } else {
      assert.equal(bound, inputs.installationId);
    }
    const encoded = secret.data[key];
    assert.ok(encoded, "installed Secret must contain the selected Installation key");
    await writeFile(join(directory, "installation.yaml"), Buffer.from(encoded, "base64"), {
      mode: 0o600,
    });
    await writeFile(join(directory, "values.yaml"), values, { mode: 0o600 });
    const sourceRevision = (await run("git", ["rev-parse", "HEAD"])).trim();
    const profile = join(directory, "profile.json");
    await writeFile(
      profile,
      JSON.stringify({
        kubeconfig,
        context,
        namespace,
        release,
        installationDirectory: directory,
        sourceRevision,
        images: { controller: candidateImage },
        occ: cli,
      }),
      { mode: 0o600 },
    );
    phase = "apply";
    await run(
      cli,
      [
        "installation",
        "upgrade",
        "apply",
        "--profile",
        profile,
        "--evidence-dir",
        evidence,
        "--auto-approve",
        "--",
        "--timeout-seconds",
        "600",
      ],
      900_000,
    );
    phase = "verify-replacement";
    const after = await checkWriters(candidateImage);
    for (const role of ["api", "worker"]) {
      assert.notEqual(after[role], before[role], `${role} must run a different controller image`);
    }
    assert.equal(await installationId(), inputs.installationId);
  } catch (cause) {
    await recordUpgradeFailure(inputs.receiptDirectory, phase, evidence);
    throw cause;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function recordUpgradeFailure(
  receiptDirectory: string,
  phase: string,
  nativeEvidence?: string,
) {
  // Native evidence contains live Secrets. Publish only which known files exist.
  const files = new Set(nativeEvidence ? await readdir(nativeEvidence).catch(() => []) : []);
  const observed = [
    "preflight-api.log",
    "preflight-worker.log",
    "preflight-migration.log",
    "quiescence-worker-deployment.json",
    "quiescence-api-deployment.json",
    "helm-started",
    "after-helm-status.json",
    "after-workloads.json",
  ].filter((file) => files.has(file));
  // Keep the helper's more specific receipt if the test hook runs after it.
  // A diagnostic write must never replace the original failure.
  await writeFile(
    join(receiptDirectory, "upgrade-failure.json"),
    JSON.stringify({ phase, observed }) + "\n",
    { mode: 0o600, flag: "wx" },
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") {
      console.warn("Could not write the populated OpenShell upgrade failure receipt.");
    }
  });
}
