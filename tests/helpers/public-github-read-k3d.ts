import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { asRecord } from "../../packages/utils/src/objects.ts";
import { parseProductionChart, renderProductionChart } from "./production-chart.ts";

type FixtureOptions = {
  namespace: string;
  controllerImage: string;
  kubectl: (...args: string[]) => Promise<string>;
  applyManifest: (input: string) => Promise<unknown>;
  waitFor: (
    description: string,
    ready: () => Promise<boolean>,
    timeout: number,
  ) => Promise<unknown>;
  observeRequests?: boolean;
};

function objectAt(value: unknown, ...path: string[]): Record<string, unknown> {
  let object = asRecord(value);
  for (const key of path) {
    object = asRecord(object?.[key]);
  }
  assert.ok(object, `expected reader object at ${path.join(".") || "root"}`);
  return object;
}

function array(value: unknown, message: string): unknown[] {
  assert.ok(Array.isArray(value), message);
  return value;
}

function stringLabels(value: Record<string, unknown>): value is Record<string, string> {
  return Object.values(value).every((label) => typeof label === "string");
}

/** Install the chart reader in this journey's disposable namespace. Replace only GitHub. */
export async function installPublicGithubReadFixture({
  namespace,
  controllerImage,
  kubectl,
  applyManifest,
  waitFor,
  observeRequests = false,
}: FixtureOptions) {
  const name = "openclaw-enterprise-public-github-read";
  // Let this cluster reserve a Service IP. Apply the chart over the same Service
  // so no other fixture can acquire the IP between allocation and Agent admission.
  await applyManifest(
    JSON.stringify({
      apiVersion: "v1",
      kind: "Service",
      metadata: { name, namespace },
      spec: { type: "ClusterIP", ports: [{ name: "http", port: 8080, targetPort: "http" }] },
    }),
  );
  const allocated: unknown = JSON.parse(
    await kubectl("get", "service", name, "--namespace", namespace, "-o", "json"),
  );
  const address = objectAt(allocated, "spec").clusterIP;
  assert.ok(typeof address === "string", "reader Service has no cluster IP");
  const { stdout } = await renderProductionChart(
    {
      "images.controller": controllerImage,
      "publicGithubRead.enabled": true,
      "publicGithubRead.clusterIP": address,
      "publicGithubRead.upstreamCidrs[0]": "192.0.2.1/32",
    },
    { namespace },
  );
  const items = (await parseProductionChart(stdout))
    .map((item) => objectAt(item))
    .filter((item) => objectAt(item, "metadata").name === name);
  const podSpec = objectAt(
    items.find(({ kind }) => kind === "Deployment"),
    "spec",
    "template",
    "spec",
  );
  const serviceSpec = objectAt(
    items.find(({ kind }) => kind === "Service"),
    "spec",
  );
  assert.equal(serviceSpec.clusterIP, address);
  assert.equal(serviceSpec.type, "ClusterIP");
  assert.equal(podSpec.automountServiceAccountToken, false);
  const container = array(podSpec.containers, "missing reader containers")[0];
  assert.equal(objectAt(container, "securityContext").readOnlyRootFilesystem, true);
  const marker = "public-pull-" + randomUUID();
  // Only this test Pod substitutes a loopback HTTP provider for github.com TLS.
  // The reader, Helm Service/NetworkPolicy, worker, Agent, native network proxy
  // and managed skill discovery are real. The marker is absent from the prompt.
  const provider = [
    'import assert from "node:assert/strict";',
    'import http from "node:http";',
    'import https from "node:https";',
    'import { syncBuiltinESMExports } from "node:module";',
    "const server = http.createServer((req, res) => {",
    observeRequests
      ? "  assert.match(req.url, /^\\/repos\\/example\\/public-project\\/pulls\\/(?:27|28|29|30)$/);"
      : '  assert.equal(req.url, "/repos/example/public-project/pulls/27");',
    "  assert.equal(req.headers.authorization ?? req.headers.cookie, undefined);",
    ...(observeRequests
      ? ['  console.log(JSON.stringify({event: "provider", path: req.url}));']
      : []),
    '  res.setHeader("content-type", "application/vnd.github+json");',
    "  res.end(JSON.stringify({number: 27, title: " + JSON.stringify(marker) + "}));",
    "});",
    'await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));',
    "https.get = (target, { headers, signal }, callback) => {",
    '  const url = new URL(target); assert.equal(url.origin, "https://api.github.com");',
    '  return http.get({host: "127.0.0.1", port: server.address().port, path: url.pathname + url.search, headers, signal}, callback);',
    "};",
    ...(observeRequests
      ? [
          "const createServer = http.createServer;",
          "let nextConnection = 0;",
          "http.createServer = (options, handler) => {",
          "  const reader = createServer(options, (req, res) => {",
          '  if (req.url !== "/healthz") console.log(JSON.stringify({event: "reader", path: req.url, connection: req.socket.oceConnection}));',
          "  handler(req, res);",
          "  });",
          "  reader.on('connection', socket => {",
          "    const connection = ++nextConnection; socket.oceConnection = connection;",
          "    console.log(JSON.stringify({event: 'connection', connection}));",
          "    socket.on('close', () => console.log(JSON.stringify({event: 'closed', connection})));",
          "  });",
          "  return reader;",
          "};",
        ]
      : []),
    "syncBuiltinESMExports();",
  ].join("\n");
  array(objectAt(container).args, "missing reader args").unshift(
    "--import",
    "data:text/javascript," + encodeURIComponent(provider),
  );
  for (const item of items) {
    objectAt(item, "metadata").namespace = namespace;
  }
  await applyManifest(JSON.stringify({ apiVersion: "v1", kind: "List", items }));
  await kubectl(
    "rollout",
    "status",
    "deployment/" + name,
    "--namespace",
    namespace,
    "--timeout=120s",
  );
  const liveService = objectAt(
    JSON.parse(await kubectl("get", "service", name, "--namespace", namespace, "-o", "json")),
  );
  const liveSpec = objectAt(liveService, "spec");
  assert.equal(liveSpec.clusterIP, address, "reader Service IP changed");
  assert.deepEqual(liveSpec.selector, serviceSpec.selector, "reader Service selector changed");
  const selector = objectAt(liveSpec, "selector");
  assert.ok(stringLabels(selector), "invalid reader Service selector");
  const serviceUid = objectAt(liveService, "metadata").uid;
  assert.ok(typeof serviceUid === "string" && serviceUid, "reader Service has no UID");
  const sliceSelector = `kubernetes.io/service-name=${name}`;
  const podSelector = Object.entries(selector)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
  await waitFor(
    "reader Service endpoint",
    async () => {
      const slices: unknown = JSON.parse(
        await kubectl(
          "get",
          "endpointslices",
          "-l",
          sliceSelector,
          "--namespace",
          namespace,
          "-o",
          "json",
        ),
      );
      const pods: unknown = JSON.parse(
        await kubectl("get", "pods", "-l", podSelector, "--namespace", namespace, "-o", "json"),
      );
      const sliceItems = array(objectAt(slices).items, "invalid reader EndpointSlice list");
      const podItems = array(objectAt(pods).items, "invalid reader Pod list");
      const readyPods = new Set<string>();
      for (const item of podItems) {
        const metadata = objectAt(item, "metadata");
        const uid = metadata.uid;
        assert.ok(typeof uid === "string" && uid, "invalid reader Pod");
        const conditions = asRecord(objectAt(item).status)?.conditions;
        const entries = array(
          conditions === undefined ? [] : conditions,
          "invalid reader Pod conditions",
        );
        if (
          !metadata.deletionTimestamp &&
          entries.some((entry) => {
            const condition = objectAt(entry);
            return condition.type === "Ready" && condition.status === "True";
          })
        ) {
          readyPods.add(uid);
        }
      }
      return sliceItems.some((slice) => {
        const owners = objectAt(slice, "metadata").ownerReferences;
        const endpoints = array(objectAt(slice).endpoints, "invalid reader EndpointSlice");
        return (
          array(owners ?? [], "invalid reader owner references").some((entry) => {
            const owner = objectAt(entry);
            return owner.kind === "Service" && owner.uid === serviceUid;
          }) &&
          endpoints.some((entry) => {
            const endpoint = objectAt(entry);
            const target = asRecord(endpoint.targetRef);
            return (
              asRecord(endpoint.conditions)?.ready === true &&
              target?.kind === "Pod" &&
              typeof target.uid === "string" &&
              readyPods.has(target.uid)
            );
          })
        );
      });
    },
    120_000,
  );
  return { peer: { namespace, podLabels: selector, address }, marker };
}
