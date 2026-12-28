import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { FakeConfigurationCoreV1Api } from "../helpers/kubernetes-configuration-core.ts";

type V1ConfigMap = Awaited<ReturnType<FakeConfigurationCoreV1Api["readNamespacedConfigMap"]>>;
import { KubernetesConfigurationDriver } from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import { FakeNamespaceCoreV1Api } from "../helpers/kubernetes-core-api.ts";
import {
  kubernetesList,
  kubernetesNotFound,
  startKubernetesSdkApi,
} from "../helpers/kubernetes-sdk-api.ts";

export type ImportStorage = Awaited<ReturnType<typeof importStorage>>;

// A private SDK wire peer, not a replacement Driver or a claim about a real API server.
// It controls when an HTTP request lands and when its reply is lost. OCC, its worker,
// DB leases/deadlines, the bundled Configuration Driver and the SDK run unchanged.
export async function importStorage(t: TestContext) {
  const namespaces = new FakeNamespaceCoreV1Api();
  const maps = new Map<string, V1ConfigMap>();
  const faults: {
    refuseLookup?: boolean;
    reserved?: () => Promise<void | number>;
    create?: (value: V1ConfigMap, land: () => void) => Promise<number>;
    remove?: (value: V1ConfigMap) => Promise<number>;
  } = {};
  let nextVersion = 1;
  const status = (code: number) => ({
    status: code,
    body: { apiVersion: "v1", kind: "Status", status: code === 200 ? "Success" : "Failure", code },
  });
  const api = await startKubernetesSdkApi(t, {
    name: "import-configuration",
    async respond(r) {
      if (r.pathname === "/api/v1/namespaces" && r.method === "GET") {
        if (faults.refuseLookup) {
          return status(403);
        }
        const items = (
          await namespaces.listNamespace({
            labelSelector: r.searchParams.get("labelSelector") ?? "",
          })
        ).items;
        return {
          body: kubernetesList(
            "v1",
            "Namespace",
            items.map((n) => ({
              ...n,
              apiVersion: "v1",
              kind: "Namespace",
              metadata: { ...n.metadata, uid: n.metadata!.name, resourceVersion: "1" },
            })),
          ),
        };
      }
      const m = /^\/api\/v1\/namespaces\/([^/]+)(?:\/configmaps(?:\/([^/]+))?)?$/u.exec(r.pathname);
      if (!m || !namespaces.namespaces.has(m[1]!)) {
        return kubernetesNotFound("namespace", "fixture");
      }
      if (!r.pathname.includes("/configmaps") && r.method === "GET") {
        const n = namespaces.namespaces.get(m[1]!)!;
        return {
          body: {
            ...n,
            apiVersion: "v1",
            kind: "Namespace",
            metadata: { ...n.metadata, uid: n.metadata!.name, resourceVersion: "1" },
          },
        };
      }
      if (r.method === "POST" || r.method === "PUT") {
        const v = r.body as V1ConfigMap;
        assert.equal(v.metadata?.namespace, m[1]);
        assert.ok(v.metadata?.name);
        const post = r.method === "POST";
        const key = post ? r.pathname + "/" + v.metadata.name : r.pathname;
        const prior = maps.get(key);
        if (
          (post && prior) ||
          (!post &&
            (!prior ||
              prior.metadata?.uid !== v.metadata.uid ||
              prior.metadata?.resourceVersion !== v.metadata.resourceVersion))
        ) {
          return status(409);
        }
        const stored = {
          ...v,
          metadata: {
            ...v.metadata,
            uid: prior?.metadata?.uid ?? randomUUID(),
            resourceVersion: String(nextVersion++),
          },
        };
        const land = () => {
          assert.equal(maps.get(key), prior);
          maps.set(key, stored);
        };
        if (v.data?.["openclaw.json"] !== undefined && faults.create) {
          const code = await faults.create(stored, land);
          if (code !== 201) {
            return status(code);
          }
        } else {
          land();
          if (post && !v.data && faults.reserved) {
            const reply = await faults.reserved();
            if (typeof reply === "number") {
              // The POST landed. The caller never receives the successful object response.
              return status(reply);
            }
          }
        }
        return { status: post ? 201 : 200, body: stored };
      }
      const v = maps.get(r.pathname);
      if (!v) {
        return kubernetesNotFound("configmaps", m[2] ?? "fixture");
      }
      if (r.method === "GET") {
        return { body: v };
      }
      if (r.method === "DELETE") {
        const pre = (
          r.body as { preconditions?: { uid?: string; resourceVersion?: string } } | undefined
        )?.preconditions;
        if (
          (pre?.uid && pre.uid !== v.metadata?.uid) ||
          (pre?.resourceVersion && pre.resourceVersion !== v.metadata?.resourceVersion)
        ) {
          return status(409);
        }
        const code = faults.remove ? await faults.remove(v) : 200;
        if (code === 200) {
          maps.delete(r.pathname);
        }
        return status(code);
      }
      return undefined;
    },
  });
  return {
    authentication: api.authentication,
    driver: new KubernetesConfigurationDriver(
      { authentication: api.authentication },
      { id: "configuration-provisioning" },
    ),
    bind: (id: string) => namespaces.addNamespace(id),
    requests: api.requests,
    maps,
    faults,
  };
}
