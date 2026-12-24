// Offline qualification only. Never apply this synthetic Deployment.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "../../apps/controller/node_modules/yaml/dist/index.js";
import { effectiveComputeSelection } from "../../apps/controller/src/composition/gateway-routing.ts";
import { gatewayRoutingHostname } from "../../apps/controller/src/drivers/compute/kubernetes/gateway-routing-hostname.ts";
import { requireConfiguration } from "../../packages/contracts/src/index.ts";
import {
  KubernetesComputeDriver,
  type KubernetesComputeDriverOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  StrandsBoxSandboxDriver,
  type StrandsBoxOptions,
} from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import {
  strandsBoxEndpointEgress,
  strandsBoxGatewayEgress,
  strandsBoxResourceInputs,
  strandsBoxResources,
} from "../../apps/controller/src/drivers/sandbox/strands-box/resources.ts";
import {
  bindStockSite,
  checkParent,
  readInput,
  render,
  stockTenantPins,
} from "../../scripts/prepare-stock-box-transition.ts";
import { tenant } from "../helpers/kubernetes-routed-scenarios.mjs";
import { stagedStockFixture } from "./strands-box.ts";

const usage =
  "Offline qualification only. Never apply the synthetic Deployment.\nUsage: node tests/fixtures/render-stock-box-admission.ts --site <bootstrap.site.json> --tenant <tenant.json> --routing <chart-routing.json> --out-dir <NEW>";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function record(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
}

async function deployment(
  scratch: string,
  siteFile: string,
  tenantFile: string,
  routingFile: string,
) {
  const seen = new Set<string>();
  const site = await readInput(siteFile, seen);
  record(site);
  const pins = stockTenantPins(await readInput(tenantFile, seen));
  await render(scratch, "bootstrap", site);
  const installation: unknown = parse(await render(scratch, "bound", bindStockSite(site, pins)));
  record(installation);
  const drivers = installation.drivers;
  record(drivers);
  record(drivers.compute);
  record(drivers.sandbox);
  // Helm owns routing. Consume the reviewed chart input through the same
  // selection step as startup, before validating the bound Compute Driver.
  const chartRouting = JSON.stringify(await readInput(routingFile, seen));
  const compute = requireConfiguration<KubernetesComputeDriverOptions>(
    KubernetesComputeDriver,
    effectiveComputeSelection(drivers.compute, true, chartRouting).configuration,
  );
  const options = requireConfiguration<StrandsBoxOptions>(
    StrandsBoxSandboxDriver,
    drivers.sandbox.configuration,
  );
  assert.deepEqual(compute.stockTenantAdmission, pins);
  assert.deepEqual(options.kubernetes.stockLauncher, { namespace: pins.namespaceName });

  // This CLI runs once in its own process. Pin the fixture tenant before Compute
  // prepares the synthetic revision. No live tenant or Secret lookup.
  tenant.id = pins.namespaceId;
  const { dns, excludedCidrs } = compute.network;
  assert.ok(excludedCidrs);
  const routing = compute.gatewayRouting;
  assert.ok(routing);
  record(site.controlPlane);
  assert.equal(routing.gatewayNamespace, site.controlPlane.namespace);
  assert.deepEqual(drivers.credential_proxy, {
    id: drivers.sandbox.id,
    implementation: "strands-box",
  });
  const { staged: source } = await stagedStockFixture();
  const id = source.revision.sandboxDriverId;
  assert.ok(id);
  const driver = new StrandsBoxSandboxDriver(options, {
    id,
    managed: true,
    authentication: compute.authentication,
    excludedCidrs,
    dns,
    routing,
  });
  assert.equal(source.namespace.name, pins.namespaceName);
  assert.ok(source.revision.credentialDeployment);
  const context = {
    ...source,
    requirements: { ...source.requirements, image: compute.images.agent },
  };
  const { resourceName } = driver.harnessResource(context);
  // Synthetic selector and input identifiers for the managed Pod shape.
  // There is no live revision to adopt or credential to deliver.
  const labels = {
    "openclaw.dev/strands-box": sha(id).slice(0, 20),
    "openclaw.dev/namespace": pins.namespaceId,
    "openclaw.dev/agent": context.revision.agentId,
    "openclaw.dev/revision": context.revision.id,
    "openclaw.dev/workload-role": "agent",
  };
  const inputs = strandsBoxResourceInputs(context, options, labels, dns, routing, excludedCidrs);
  const resources = strandsBoxResources(
    context,
    options,
    resourceName,
    labels,
    sha("synthetic-admission-input"),
    sha("synthetic-transport"),
    {
      host: gatewayRoutingHostname(routing),
      port: routing.endpointPort ?? 443,
      egress: strandsBoxGatewayEgress(routing),
    },
    inputs,
    [strandsBoxEndpointEgress({ cidr: "192.0.2.7/32", port: 443 })],
  );
  const deployments = resources.filter(({ kind }) => kind === "Deployment");
  assert.equal(deployments.length, 1);
  return deployments[0]!;
}

async function run(args: string[]) {
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    process.stdout.write(usage + "\n");
    return;
  }
  process.umask(0o077);
  const { values, positionals } = parseArgs({
    args,
    options: {
      site: { type: "string" },
      tenant: { type: "string" },
      routing: { type: "string" },
      "out-dir": { type: "string" },
    },
    allowPositionals: false,
  });
  assert.ok(
    positionals.length === 0 && values.site && values.tenant && values.routing && values["out-dir"],
  );
  const output = resolve(values["out-dir"]);
  await checkParent(output);
  const scratch = await mkdtemp(join(dirname(output), ".stock-admission-"));
  let createdOutput = false;
  try {
    const result = await deployment(
      scratch,
      resolve(values.site),
      resolve(values.tenant),
      resolve(values.routing),
    );
    const staged = join(scratch, "approved-deployment.json");
    await writeFile(staged, JSON.stringify(result) + "\n", { flag: "wx", mode: 0o600 });
    await mkdir(output, { mode: 0o700 });
    createdOutput = true;
    await link(staged, join(output, "approved-deployment.json"));
  } catch (error) {
    if (createdOutput) {
      await rm(output, { recursive: true, force: true });
    }
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    await run(process.argv.slice(2));
  } catch {
    // Do not print arbitrary input or parser exceptions.
    process.stderr.write(
      "Stock Box admission fixture refused. Check the site, tenant pins and new output directory.\n" +
        usage +
        "\n",
    );
    process.exitCode = 1;
  }
}
