import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  KubernetesObjectApi,
  PatchStrategy,
  type KubernetesObject,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { ObjectSerializer } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/serializer.js";

export type StagedWriteDispatch = <T>(send: () => Promise<T>) => Promise<T>;

export function createAtDispatch<T extends KubernetesObject>(
  this: KubernetesObjectApi,
  ref: T,
  dispatch: StagedWriteDispatch,
): Promise<T> {
  return dispatch(async () => this.create(ref));
}

export function kubernetesResourceKey(
  resource: Pick<KubernetesObject, "kind" | "metadata">,
): string {
  return `${resource.kind}/${resource.metadata?.name}`;
}

export interface StrandsBoxKubernetesStoreHooks<T extends KubernetesObject = KubernetesObject> {
  beforeRead?: ((key: string, count: number) => void) | undefined;
  afterReadSnapshot?: ((key: string, resource: T | undefined) => void | Promise<void>) | undefined;
  beforeCreate?: ((resource: T) => void) | undefined;
  afterCreate?: ((stored: T) => void) | undefined;
  changeCreateResponse?: ((returned: T) => void) | undefined;
  onCreateConflict?: ((key: string, resource: T) => void) | undefined;
  beforePatch?: ((current: T) => void) | undefined;
  afterPatch?: ((current: T) => void) | undefined;
  onPatchConflict?: ((key: string, current: T, patch: T) => void) | undefined;
  onDelete?: ((key: string, resource: T) => void) | undefined;
}

type PatchMethod<T extends KubernetesObject> = (
  patch: T,
  pretty?: string,
  dryRun?: string,
  manager?: string,
  force?: boolean,
  strategy?: PatchStrategy,
) => Promise<T>;

export interface InMemoryKubernetesClient<T extends KubernetesObject = KubernetesObject> {
  read(reference: T): Promise<T>;
  create(resource: T): Promise<T>;
  patch: PatchMethod<T>;
  list(
    apiVersion: string,
    kind: string,
    namespace?: string,
    pretty?: string,
    exact?: boolean,
    exportt?: boolean,
    field?: string,
    selector?: string,
  ): Promise<{ items: KubernetesObject[] }>;
  delete(reference: T): Promise<boolean>;
}

export interface GuardedInMemoryKubernetesClient<
  T extends KubernetesObject = KubernetesObject,
> extends InMemoryKubernetesClient<T> {
  createAtDispatch: typeof createAtDispatch;
}

export interface StrandsBoxKubernetesStoreOptions<T extends KubernetesObject = KubernetesObject> {
  initial?: Iterable<T>;
  uid?: "key" | "uuid";
  resourceVersions?: "per-object" | "monotonic";
  onDuplicateCreate?: "assert" | "conflict";
  patchMode?: "merge-in-place" | "replace";
  guardedCreate?: boolean;
  filterPodsByLabelSelector?: boolean;
  hooks?: StrandsBoxKubernetesStoreHooks<T>;
  patch?: (...args: Parameters<PatchMethod<T>>) => T | Promise<T>;
}

export interface StrandsBoxKubernetesStore<
  T extends KubernetesObject = KubernetesObject,
  Client extends InMemoryKubernetesClient<T> = InMemoryKubernetesClient<T>,
> {
  client: Client;
  resources: Map<string, T>;
  pods: KubernetesObject[];
  creates: string[];
  patches: T[];
  hooks: StrandsBoxKubernetesStoreHooks<T>;
  key: typeof kubernetesResourceKey;
  create: (resource: T) => T;
  patch: (patch: T, strategy?: PatchStrategy) => T;
}

function httpError(message: string, status: number): Error & { statusCode: number; code: number } {
  return Object.assign(new Error(message), { statusCode: status, code: status });
}

function deserializeResponse<T extends KubernetesObject>(resource: T): T {
  const copy = structuredClone(resource);
  if (copy.kind === "NetworkPolicy" || copy.kind === "ConfigMap") {
    return ObjectSerializer.deserialize(copy, `V1${copy.kind}`) as T;
  }
  return copy;
}

function matchesLabelSelector(pod: KubernetesObject, selector: string): boolean {
  const labels = pod.metadata?.labels;
  return selector.split(",").every((pair) => {
    const [labelKey, value] = pair.split("=");
    return labelKey !== undefined && labels?.[labelKey] === value;
  });
}

export function createStrandsBoxKubernetesStore<T extends KubernetesObject = KubernetesObject>(
  options: StrandsBoxKubernetesStoreOptions<T> & { guardedCreate: true },
): StrandsBoxKubernetesStore<T, GuardedInMemoryKubernetesClient<T>>;
export function createStrandsBoxKubernetesStore<T extends KubernetesObject = KubernetesObject>(
  options?: StrandsBoxKubernetesStoreOptions<T>,
): StrandsBoxKubernetesStore<T, InMemoryKubernetesClient<T>>;
export function createStrandsBoxKubernetesStore<T extends KubernetesObject = KubernetesObject>(
  options: StrandsBoxKubernetesStoreOptions<T> = {},
): StrandsBoxKubernetesStore<T, InMemoryKubernetesClient<T>> {
  const {
    initial,
    uid = "uuid",
    resourceVersions = "per-object",
    onDuplicateCreate = "conflict",
    patchMode = "replace",
    guardedCreate = false,
    filterPodsByLabelSelector = false,
    patch: customPatch,
  } = options;
  const hooks: StrandsBoxKubernetesStoreHooks<T> = { ...options.hooks };
  const resources = new Map<string, T>();
  if (initial) {
    for (const resource of initial) {
      resources.set(kubernetesResourceKey(resource), structuredClone(resource));
    }
  }
  const pods: KubernetesObject[] = [];
  const reads = new Map<string, number>();
  const creates: string[] = [];
  const patches: T[] = [];
  let versionCounter = 1;

  const nextVersion = (current: string | undefined): string =>
    resourceVersions === "monotonic"
      ? String(versionCounter++)
      : String(Number(current ?? "0") + 1);

  const createResource = (resource: T): T => {
    const id = kubernetesResourceKey(resource);
    creates.push(id);
    hooks.beforeCreate?.(resource);
    if (resources.has(id)) {
      if (onDuplicateCreate === "assert") {
        assert.ok(false, "create must not overwrite an existing object");
      }
      hooks.onCreateConflict?.(id, resource);
      throw httpError("already exists", 409);
    }
    const stored: T =
      resource.kind === "NetworkPolicy"
        ? (JSON.parse(JSON.stringify(ObjectSerializer.serialize(resource, "V1NetworkPolicy"))) as T)
        : structuredClone(resource);
    (stored as KubernetesObject).metadata = {
      ...stored.metadata,
      uid: uid === "key" ? `uid-${id}` : randomUUID(),
      resourceVersion: nextVersion(undefined),
    };
    hooks.afterCreate?.(stored);
    resources.set(id, stored);
    const returned = structuredClone(stored);
    hooks.changeCreateResponse?.(returned);
    return deserializeResponse(returned);
  };

  const patchResource = (patch: T, strategy?: PatchStrategy): T => {
    patches.push(structuredClone(patch));
    const id = kubernetesResourceKey(patch);
    const current = resources.get(id);
    if (patchMode === "merge-in-place") {
      assert.equal(strategy, PatchStrategy.MergePatch);
      assert.ok(current);
      hooks.beforePatch?.(current);
      if (
        patch.metadata?.uid !== current.metadata?.uid ||
        patch.metadata?.resourceVersion !== current.metadata?.resourceVersion
      ) {
        throw httpError("resource version conflict", 409);
      }
      const metadata = current.metadata ?? {};
      (current as KubernetesObject).metadata = metadata;
      if (patch.metadata?.annotations) {
        metadata.annotations = { ...metadata.annotations, ...patch.metadata.annotations };
      }
      const currentRecord = current as Record<string, unknown>;
      const patchRecord = patch as Record<string, unknown>;
      if ("spec" in patchRecord) {
        currentRecord.spec = {
          ...(currentRecord.spec as Record<string, unknown> | undefined),
          ...(patchRecord.spec as Record<string, unknown> | undefined),
        };
      }
      metadata.resourceVersion = nextVersion(metadata.resourceVersion);
      hooks.afterPatch?.(current);
      return deserializeResponse(current);
    }
    if (!current) {
      throw httpError("not found", 404);
    }
    if (
      (patch.metadata?.resourceVersion !== undefined &&
        patch.metadata.resourceVersion !== current.metadata?.resourceVersion) ||
      (patch.metadata?.uid !== undefined && patch.metadata.uid !== current.metadata?.uid)
    ) {
      hooks.onPatchConflict?.(id, current, patch);
      throw httpError("conflict", 409);
    }
    const updated = structuredClone({
      ...current,
      ...patch,
      metadata: {
        ...current.metadata,
        ...patch.metadata,
        resourceVersion: nextVersion(current.metadata?.resourceVersion),
      },
    }) as T;
    resources.set(id, updated);
    return deserializeResponse(updated);
  };

  const client: InMemoryKubernetesClient<T> = {
    async read(reference) {
      const id = kubernetesResourceKey(reference);
      const count = (reads.get(id) ?? 0) + 1;
      reads.set(id, count);
      hooks.beforeRead?.(id, count);
      const resource = resources.get(id);
      const afterRead = hooks.afterReadSnapshot?.(id, resource);
      if (afterRead !== undefined) {
        await afterRead;
      }
      if (!resource) {
        throw httpError("not found", 404);
      }
      return deserializeResponse(resource);
    },
    async create(resource) {
      return createResource(resource);
    },
    async patch(patch, pretty, dryRun, manager, force, strategy) {
      return customPatch
        ? customPatch(patch, pretty, dryRun, manager, force, strategy)
        : patchResource(patch, strategy);
    },
    async list(_apiVersion, kind, _namespace, _pretty, _exact, _exportt, _field, selector) {
      const items =
        kind === "Pod"
          ? filterPodsByLabelSelector && selector
            ? pods.filter((pod) => matchesLabelSelector(pod, selector))
            : pods
          : [...resources.values()].filter((resource) => resource.kind === kind);
      return { items: structuredClone(items) };
    },
    async delete(reference) {
      const id = kubernetesResourceKey(reference);
      hooks.onDelete?.(id, reference);
      return resources.delete(id);
    },
    ...(guardedCreate ? { createAtDispatch } : {}),
  };
  Object.setPrototypeOf(client, KubernetesObjectApi.prototype);

  return {
    client,
    resources,
    pods,
    creates,
    patches,
    hooks,
    key: kubernetesResourceKey,
    create: createResource,
    patch: patchResource,
  };
}
