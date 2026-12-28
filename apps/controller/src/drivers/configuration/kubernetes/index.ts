import {
  ConfigurationValidationError as SharedConfigurationValidationError,
  type ErrorDetail,
} from "@openclaw-enterprise/contracts";
import { requireConfiguration } from "@openclaw-enterprise/contracts";
import {
  asRecord,
  isNonEmptyString,
  numericErrorStatus,
  sha256Hex,
} from "@openclaw-enterprise/utils";
import { isDeepStrictEqual } from "node:util";
import type { CoreV1Api, V1ConfigMap } from "@kubernetes/client-node";
import type {
  Configuration,
  ConfigurationDriver,
  ConfigurationReference,
  ConfigurationValidationOptions,
  GatewayConfigurationOperation,
  GatewayConfigurationRecovery,
  JSONSchema,
  OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";
import {
  ConfigurationOwnershipError,
  ConfigurationValidationError,
} from "../../../configuration-errors.ts";
import { validateModelCredentialReferences } from "../model-auth.ts";
import {
  type PreprovisionedKubernetesNamespace,
  type StockKubernetesNamespace,
  resolveKubernetesControlNamespaceIdentity,
} from "../../compute/kubernetes/index.ts";
import {
  canonicalProvisioningJson,
  ConfigurationSizeError,
  DependencyUnavailableError,
  ResourceConflictError,
} from "@openclaw-enterprise/occ";
import { createKubernetesClientConfiguration } from "../../kubernetes/client.ts";
import { kubernetesRequest } from "../../kubernetes/request.ts";
import {
  createKubernetesAuthenticationOptionsSchema,
  validateKubernetesAuthentication,
  type KubernetesAuthentication,
} from "../../kubernetes/authentication.ts";

export interface KubernetesConfigurationDriverOptions {
  readonly authentication: KubernetesAuthentication;
}

interface KubernetesConfigurationDriverSelection {
  readonly stockNamespace?: StockKubernetesNamespace | undefined;
  readonly preprovisionedNamespace?: PreprovisionedKubernetesNamespace | undefined;
  readonly id?: string;
  readonly implementation?: string;
}

export { ConfigurationOwnershipError, ConfigurationValidationError };
export class ConfigurationConflictError extends ResourceConflictError {}
export class ConfigurationBackendUnavailableError extends DependencyUnavailableError {}

const MANAGER = "openclaw-enterprise";
const IMPLEMENTATION = "occ/kubernetes-configmap";
const NAMESPACE_ANNOTATION = "openclaw.dev/namespace-id";
const CONFIGURATION_ANNOTATION = "openclaw.dev/configuration-id";
const KIND_ANNOTATION = "openclaw.dev/configuration-kind";
const GENERATION_ANNOTATION = "openclaw.dev/configuration-generation";
const CREATED_AT_ANNOTATION = "openclaw.dev/configuration-created-at";
const NAMESPACE_LABEL = "openclaw.dev/namespace";
const CONFIGURATION_LABEL = "openclaw.dev/configuration";
const CONFIGURATION_DOCUMENT = "openclaw.json";
const IMPORT_OPERATION = "openclaw.dev/configuration-import-operation";
const IMPORT_UID = "openclaw.dev/configuration-import-uid";
const MAX_CONFIGMAP_BYTES = 1_048_576;

type ReceiptKind = "reserved" | "stored";

function importReceipt(kind: ReceiptKind, mark: string, versionDigest: string): string {
  if (kind === "reserved") {
    return `r1.${versionDigest}.${sha256Hex(JSON.stringify([kind, mark, versionDigest]))}`;
  }
  return `g1.${versionDigest}.${sha256Hex(JSON.stringify([mark, versionDigest]))}`;
}

function importReceiptKind(receipt: string, mark: string): ReceiptKind | undefined {
  // Validate the whole receipt, including its purpose, even for confirmed absence.
  const parts =
    typeof receipt === "string" && receipt.length === 132
      ? /^(g1|r1)\.([a-f0-9]{64})\.[a-f0-9]{64}$/.exec(receipt)
      : undefined;
  if (!parts?.[2]) {
    return undefined;
  }
  const kind = parts[1] === "r1" ? "reserved" : "stored";
  return receipt === importReceipt(kind, mark, parts[2]) ? kind : undefined;
}

function exactReservation(
  observed: V1ConfigMap,
  expected: NonNullable<V1ConfigMap["metadata"]>,
  mark: string,
) {
  const metadata = observed.metadata;
  if (
    !metadata ||
    !isNonEmptyString(metadata.uid) ||
    !isNonEmptyString(metadata.resourceVersion) ||
    metadata.name !== expected.name ||
    metadata.namespace !== expected.namespace ||
    metadata.deletionTimestamp !== undefined ||
    !Object.entries(expected.labels ?? {}).every(
      ([key, value]) => metadata.labels?.[key] === value,
    ) ||
    !Object.entries(expected.annotations ?? {}).every(
      ([key, value]) => metadata.annotations?.[key] === value,
    ) ||
    metadata.annotations?.[IMPORT_OPERATION] !== mark ||
    metadata.annotations[IMPORT_UID] !== undefined ||
    Object.keys(observed.data ?? {}).length !== 0 ||
    Object.keys(observed.binaryData ?? {}).length !== 0
  ) {
    return undefined;
  }
  const { uid, resourceVersion } = metadata;
  return {
    uid,
    resourceVersion,
    receipt: importReceipt("reserved", mark, sha256Hex(JSON.stringify([uid, resourceVersion]))),
  };
}

function requiredString(value: unknown, description: string): string {
  if (!isNonEmptyString(value)) {
    throw new ConfigurationValidationError(`${description} must be a nonempty string.`);
  }
  return value;
}

function validateReference(reference: ConfigurationReference): void {
  const value = asRecord(reference);
  if (value === undefined) {
    throw new ConfigurationValidationError("Configuration reference is required.");
  }
  const id = requiredString(value.id, "Configuration ID");
  if (!id.startsWith("cfg_")) {
    throw new ConfigurationValidationError("Configuration IDs must use the cfg_ prefix.");
  }
  requiredString(value.namespaceId, "Configuration Namespace ID");
}

// A stored ConfigMap is held to the credential slots refused before it could have been
// saved (validateModelCredentialReferences' `stored`), so a document an older release saved
// under a later rule still reads and can be replaced; writes and deployment check them all.
function checkConfiguration(configuration: Configuration, stored: boolean): void {
  const resource = asRecord(configuration);
  if (resource === undefined) {
    throw new ConfigurationValidationError("Configuration is required.");
  }
  validateReference(configuration);
  if (resource.kind !== "agent") {
    throw new ConfigurationValidationError("Configuration kind must identify an Agent.");
  }
  if (!Number.isSafeInteger(resource.generation) || Number(resource.generation) < 1) {
    throw new ConfigurationValidationError(
      "Configuration generation must be a positive safe integer.",
    );
  }
  const createdAt = requiredString(resource.createdAt, "Configuration creation time");
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new ConfigurationValidationError("Configuration creation time must be valid.");
  }
  checkValues(configuration.values, stored);
}

function checkValues(
  document: OpenClawConfigurationDocument,
  stored: boolean,
  options?: ConfigurationValidationOptions,
): void {
  const values = asRecord(document);
  if (values === undefined) {
    throw new ConfigurationValidationError("Configuration values must be a JSON object.");
  }
  validateModelCredentialReferences(document, { ...options, stored });
  checkSize(values);
}

function checkSize(values: Readonly<Record<string, unknown>>): void {
  if (Buffer.byteLength(JSON.stringify(values), "utf8") >= MAX_CONFIGMAP_BYTES) {
    throw new ConfigurationSizeError(MAX_CONFIGMAP_BYTES);
  }
}

export function kubernetesConfigurationName(configurationId: string): string {
  const id = requiredString(configurationId, "Configuration ID");
  if (!id.startsWith("cfg_")) {
    throw new ConfigurationValidationError("Configuration IDs must use the cfg_ prefix.");
  }
  const slug =
    id
      .slice(4)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 46)
      .replace(/-+$/g, "") || "config";
  return `cfg-${slug}-${sha256Hex(id, 12)}`;
}

export class KubernetesConfigurationDriver implements ConfigurationDriver {
  static readonly configurationSchema: JSONSchema = createKubernetesAuthenticationOptionsSchema();

  static validateConfiguration(
    configuration: Readonly<KubernetesConfigurationDriverOptions>,
  ): readonly ErrorDetail[] {
    try {
      validateKubernetesAuthentication(
        configuration.authentication,
        (message) => new ConfigurationValidationError(message),
      );

      return [];
    } catch (error) {
      return error instanceof SharedConfigurationValidationError
        ? error.error.details
        : [
            {
              path: "",
              code: "INVALID_VALUE",
              message: "Configuration violates the Driver's constraints.",
            },
          ];
    }
  }

  readonly id: string;
  readonly capability = "configuration" as const;
  readonly implementation: string;
  private readonly stockNamespace: StockKubernetesNamespace | undefined;
  private readonly preprovisionedNamespace: PreprovisionedKubernetesNamespace | undefined;
  private readonly options: KubernetesConfigurationDriverOptions;
  private client: Promise<CoreV1Api> | undefined;

  constructor(
    options: KubernetesConfigurationDriverOptions,
    selection: KubernetesConfigurationDriverSelection = {},
  ) {
    options = requireConfiguration(KubernetesConfigurationDriver, options);
    this.id = requiredString(selection.id ?? "config-kubernetes", "Configuration Driver ID");
    this.implementation = selection.implementation ?? IMPLEMENTATION;
    if (this.implementation !== IMPLEMENTATION) {
      throw new ConfigurationValidationError(
        "Unsupported Kubernetes configuration implementation.",
      );
    }
    this.preprovisionedNamespace = selection.preprovisionedNamespace;
    this.stockNamespace = selection.stockNamespace;
    this.options = Object.freeze({ authentication: Object.freeze({ ...options.authentication }) });
  }

  async validate(configuration: Configuration): Promise<void> {
    checkConfiguration(configuration, false);
  }

  async validateValues(
    document: OpenClawConfigurationDocument,
    options?: ConfigurationValidationOptions,
  ): Promise<void> {
    checkValues(document, false, options);
  }

  async validateSize(document: OpenClawConfigurationDocument): Promise<void> {
    // Values that are not an object are left to validate, which refuses them.
    const values = asRecord(document);
    if (values !== undefined) {
      checkSize(values);
    }
  }

  async create(configuration: Configuration): Promise<Configuration> {
    await this.validate(configuration);
    const client = await this.core();
    const namespace = await this.controlNamespace(client, configuration.namespaceId);
    const observed = await this.request(
      () =>
        client.createNamespacedConfigMap({
          namespace,
          body: this.manifest(configuration, namespace),
        }),
      "create",
      { mutating: true },
    );
    return this.checkedConfiguration(observed, configuration, namespace);
  }

  async createExact(configuration: Configuration): Promise<Configuration> {
    await this.validate(configuration);
    const client = await this.core();
    const namespace = await this.controlNamespace(client, configuration.namespaceId);
    try {
      const observed = await this.request(
        () =>
          client.createNamespacedConfigMap({
            namespace,
            body: this.manifest(configuration, namespace),
          }),
        "create",
        { mutating: true },
      );
      return this.checkedConfiguration(observed, configuration, namespace);
    } catch (error) {
      if (numericErrorStatus(error) === 409) {
        throw new ConfigurationConflictError("The Kubernetes ConfigMap create conflicted.");
      }
      throw error;
    }
  }

  async inspectExact(configuration: Configuration): Promise<Configuration | undefined> {
    await this.validate(configuration);
    const client = await this.core();
    const namespace = await this.controlNamespace(client, configuration.namespaceId);
    let recovered: Configuration;
    try {
      const observed = await this.request(
        () =>
          client.readNamespacedConfigMap({
            name: kubernetesConfigurationName(configuration.id),
            namespace,
          }),
        "read",
      );
      recovered = await this.checkedConfiguration(observed, configuration, namespace);
    } catch (error) {
      if (numericErrorStatus(error) === 404) {
        return undefined;
      }
      if (error instanceof ConfigurationOwnershipError) {
        throw new ConfigurationConflictError(
          "Existing ConfigMap does not match the requested Configuration identity.",
        );
      }
      throw error;
    }
    if (!isDeepStrictEqual(recovered.values, configuration.values)) {
      throw new ConfigurationConflictError(
        "Existing ConfigMap does not match the requested Configuration values.",
      );
    }
    return recovered;
  }

  async read(reference: ConfigurationReference): Promise<Configuration> {
    validateReference(reference);
    const client = await this.core();
    const namespace = await this.controlNamespace(client, reference.namespaceId);
    const observed = await this.request(
      () =>
        client.readNamespacedConfigMap({
          name: kubernetesConfigurationName(reference.id),
          namespace,
        }),
      "read",
    );
    return this.checkedConfiguration(observed, reference, namespace);
  }

  async update(configuration: Configuration): Promise<Configuration> {
    await this.validate(configuration);
    const client = await this.core();
    const namespace = await this.controlNamespace(client, configuration.namespaceId);
    const name = kubernetesConfigurationName(configuration.id);
    const existing = await this.request(
      () => client.readNamespacedConfigMap({ name, namespace }),
      "read",
    );
    const current = await this.checkedConfiguration(
      existing,
      { id: configuration.id, namespaceId: configuration.namespaceId },
      namespace,
    );
    if (current.createdAt !== configuration.createdAt) {
      throw new ConfigurationOwnershipError("Configuration creation time cannot be changed.");
    }
    if (current.kind !== configuration.kind) {
      throw new ConfigurationOwnershipError("Configuration kind cannot be changed.");
    }
    if (Math.abs(current.generation - configuration.generation) !== 1) {
      throw new ConfigurationOwnershipError(
        "Configuration generation must advance or roll back exactly once.",
      );
    }
    const resourceVersion = existing.metadata?.resourceVersion;
    if (typeof resourceVersion !== "string" || resourceVersion.length === 0) {
      throw new ConfigurationOwnershipError(
        "Configuration resource version is required for update.",
      );
    }
    const desired = this.manifest(configuration, namespace);
    desired.metadata = { ...desired.metadata, resourceVersion };
    const observed = await this.request(
      () => client.replaceNamespacedConfigMap({ name, namespace, body: desired }),
      "update",
      { mutating: true },
    );
    return this.checkedConfiguration(observed, configuration, namespace);
  }

  async delete(reference: ConfigurationReference): Promise<void> {
    validateReference(reference);
    const client = await this.core();
    const namespace = await this.controlNamespace(client, reference.namespaceId);
    const name = kubernetesConfigurationName(reference.id);
    const existing = await this.request(
      () => client.readNamespacedConfigMap({ name, namespace }),
      "read",
    );
    await this.checkedConfiguration(existing, reference, namespace);
    const uid = existing.metadata?.uid;
    await this.request(
      () =>
        client.deleteNamespacedConfigMap({
          name,
          namespace,
          ...(typeof uid === "string" ? { body: { preconditions: { uid } } } : {}),
        }),
      "delete",
      { mutating: true },
    );
  }

  readonly gatewayImportRecovery: GatewayConfigurationRecovery = {
    create: async (operation, dispatch) => {
      const permit = () => {
        dispatch.signal.throwIfAborted();
        if (!Number.isFinite(dispatch.until) || performance.now() >= dispatch.until) {
          throw new ConfigurationBackendUnavailableError("Import dispatch expired.");
        }
      };
      let sent = false;
      let confirmedReservation: string | undefined;
      try {
        const target = await this.importTarget(operation);
        const { client, namespace, name, mark } = target;
        const body = this.manifest(operation.configuration, namespace);
        const metadata = {
          ...body.metadata,
          annotations: { ...body.metadata?.annotations, [IMPORT_OPERATION]: mark },
        };
        // Kubernetes assigns the UID. Reserve the name without the document, then publish
        // the document and its own UID atomically. Copying all marks to a replacement
        // cannot make its server UID match, even before OCC has received a receipt.
        const reserved = await this.request(
          () => {
            permit();
            sent = true;
            return client.createNamespacedConfigMap({
              namespace,
              body: { apiVersion: "v1", kind: "ConfigMap", metadata },
            });
          },
          "reserve import",
          { mutating: true },
        );
        const reservation = exactReservation(reserved, metadata, mark);
        if (!reservation) {
          return { outcome: "unknown" };
        }
        const { uid, resourceVersion } = reservation;
        confirmedReservation = reservation.receipt;
        const stored = await this.request(
          () => {
            permit();
            // From this point on a lost response cannot exclude a late publication.
            confirmedReservation = undefined;
            return client.replaceNamespacedConfigMap({
              name,
              namespace,
              body: {
                ...reserved,
                data: body.data!,
                metadata: {
                  ...reserved.metadata,
                  uid,
                  resourceVersion,
                  annotations: { ...reserved.metadata?.annotations, [IMPORT_UID]: uid },
                },
              },
            });
          },
          "store import",
          { mutating: true },
        );
        if (stored.metadata?.uid !== uid) {
          return { outcome: "unknown" };
        }
        const result = await this.importEvidence(stored, operation, target);
        return result.outcome === "stored" ? result : { outcome: "unknown" };
      } catch {
        if (confirmedReservation && !dispatch.signal.aborted) {
          return { outcome: "reserved", receipt: confirmedReservation };
        }
        return { outcome: sent ? "unknown" : "not-sent" };
      }
    },
    inspect: async (operation) => {
      try {
        const target = await this.importTarget(operation);
        const observed = await this.readImport(target);
        return await this.importEvidence(observed, operation, target);
      } catch {
        // Even an authoritative 404 cannot exclude an earlier create still in flight.
        return { outcome: "unknown" };
      }
    },
    compensate: async (operation, receipt, signal) => {
      try {
        signal.throwIfAborted();
        const target = await this.importTarget(operation);
        const kind = importReceiptKind(receipt, target.mark);
        if (!kind) {
          return { outcome: "changed" };
        }
        let current: V1ConfigMap;
        try {
          current = await this.readImport(target);
        } catch (error) {
          return { outcome: numericErrorStatus(error) === 404 ? "absent" : "unknown" };
        }
        if (kind === "reserved") {
          const expected = this.manifest(operation.configuration, target.namespace).metadata!;
          if (exactReservation(current, expected, target.mark)?.receipt !== receipt) {
            return { outcome: "changed" };
          }
        } else {
          const evidence = await this.importEvidence(current, operation, target);
          if (evidence.outcome !== "stored") {
            return evidence;
          }
          if (receipt !== evidence.receipt) {
            return { outcome: "changed" };
          }
        }
        const { uid, resourceVersion } = current.metadata!;
        try {
          await this.request(
            () => {
              signal.throwIfAborted();
              return target.client.deleteNamespacedConfigMap({
                name: target.name,
                namespace: target.namespace,
                body: { preconditions: { uid: uid!, resourceVersion: resourceVersion! } },
              });
            },
            "delete import",
            { mutating: true },
          );
        } catch (error) {
          const status = numericErrorStatus(error);
          if (status === 404) {
            return { outcome: "absent" };
          }
          return { outcome: status === 409 ? "changed" : "unknown" };
        }
        // A successful DELETE may just set deletionTimestamp when a finalizer holds the object.
        try {
          const after = await this.readImport(target);
          return { outcome: after.metadata?.uid === uid ? "unknown" : "changed" };
        } catch (error) {
          return { outcome: numericErrorStatus(error) === 404 ? "deleted" : "unknown" };
        }
      } catch {
        return { outcome: "unknown" };
      }
    },
  };

  private async importTarget(operation: GatewayConfigurationOperation) {
    await this.validate(operation.configuration);
    requiredString(operation.workId, "Import work ID");
    requiredString(operation.operationId, "Import operation ID");
    const client = await this.core();
    const placement = await this.controlNamespaceIdentity(
      client,
      operation.configuration.namespaceId,
    );
    const uid = requiredString(placement.uid, "Import storage Namespace UID");
    // Hash the canonical document, not raw serialized key order. The receipt contains
    // no document, Credential Source reference, Kubernetes credential, or endpoint.
    const mark = sha256Hex(
      canonicalProvisioningJson([this.id, this.implementation, placement.name, uid, operation]),
    );
    return {
      client,
      namespace: placement.name,
      name: kubernetesConfigurationName(operation.configuration.id),
      mark,
    };
  }

  private readImport(target: { client: CoreV1Api; namespace: string; name: string }) {
    return this.request(
      () =>
        target.client.readNamespacedConfigMap({
          name: target.name,
          namespace: target.namespace,
        }),
      "inspect import",
    );
  }

  private async importEvidence(
    observed: V1ConfigMap,
    operation: GatewayConfigurationOperation,
    target: { namespace: string; mark: string },
  ): ReturnType<GatewayConfigurationRecovery["inspect"]> {
    const metadata = observed.metadata;
    if (metadata?.annotations?.[IMPORT_OPERATION] !== target.mark) {
      return { outcome: "changed" };
    }
    const { uid, resourceVersion } = metadata;
    if (
      !isNonEmptyString(uid) ||
      !isNonEmptyString(resourceVersion) ||
      metadata.deletionTimestamp !== undefined ||
      metadata.annotations[IMPORT_UID] === undefined
    ) {
      return { outcome: "unknown" };
    }
    if (metadata.annotations[IMPORT_UID] !== uid) {
      return { outcome: "changed" };
    }
    try {
      const stored = await this.checkedConfiguration(
        observed,
        operation.configuration,
        target.namespace,
      );
      if (!isDeepStrictEqual(stored.values, operation.configuration.values)) {
        return { outcome: "changed" };
      }
    } catch {
      return { outcome: "changed" };
    }
    return {
      outcome: "stored",
      receipt: importReceipt(
        "stored",
        target.mark,
        sha256Hex(JSON.stringify([uid, resourceVersion])),
      ),
    };
  }

  private manifest(configuration: Configuration, namespace: string): V1ConfigMap {
    return {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: kubernetesConfigurationName(configuration.id),
        namespace,
        labels: {
          "app.kubernetes.io/managed-by": MANAGER,
          [NAMESPACE_LABEL]: configuration.namespaceId,
          [CONFIGURATION_LABEL]: configuration.id,
        },
        annotations: {
          [NAMESPACE_ANNOTATION]: configuration.namespaceId,
          [CONFIGURATION_ANNOTATION]: configuration.id,
          [KIND_ANNOTATION]: configuration.kind,
          [GENERATION_ANNOTATION]: String(configuration.generation),
          [CREATED_AT_ANNOTATION]: configuration.createdAt,
        },
      },
      data: { [CONFIGURATION_DOCUMENT]: JSON.stringify(configuration.values) },
    };
  }

  private toConfiguration(
    observed: V1ConfigMap,
    reference: ConfigurationReference,
    namespace: string,
  ): Configuration {
    const metadata = observed.metadata;
    const labels = metadata?.labels;
    const annotations = metadata?.annotations;
    if (
      metadata?.name !== kubernetesConfigurationName(reference.id) ||
      metadata.namespace !== namespace ||
      labels?.["app.kubernetes.io/managed-by"] !== MANAGER ||
      labels[NAMESPACE_LABEL] !== reference.namespaceId ||
      labels[CONFIGURATION_LABEL] !== reference.id ||
      annotations?.[NAMESPACE_ANNOTATION] !== reference.namespaceId ||
      annotations[CONFIGURATION_ANNOTATION] !== reference.id
    ) {
      throw new ConfigurationOwnershipError(
        "ConfigMap does not belong to the exact requested Namespace configuration.",
      );
    }
    const createdAt = requiredString(
      annotations[CREATED_AT_ANNOTATION],
      "Configuration creation time",
    );
    if (annotations[KIND_ANNOTATION] !== "agent") {
      throw new ConfigurationOwnershipError("Configuration kind annotation is unsupported.");
    }
    const serializedGeneration = annotations[GENERATION_ANNOTATION];
    if (typeof serializedGeneration !== "string" || !/^[1-9]\d*$/.test(serializedGeneration)) {
      throw new ConfigurationOwnershipError("Configuration generation annotation is invalid.");
    }
    const generation = Number(serializedGeneration);
    if (!Number.isSafeInteger(generation)) {
      throw new ConfigurationOwnershipError("Configuration generation annotation is invalid.");
    }
    if (observed.binaryData !== undefined && Object.keys(observed.binaryData).length !== 0) {
      throw new ConfigurationOwnershipError("Configuration ConfigMaps cannot contain binary data.");
    }
    const data = asRecord(observed.data);
    if (
      data === undefined ||
      Object.keys(data).length !== 1 ||
      !Object.hasOwn(data, CONFIGURATION_DOCUMENT) ||
      typeof data[CONFIGURATION_DOCUMENT] !== "string"
    ) {
      throw new ConfigurationOwnershipError("Configuration ConfigMap data is missing or invalid.");
    }
    const document = data[CONFIGURATION_DOCUMENT];
    if (Buffer.byteLength(document, "utf8") >= MAX_CONFIGMAP_BYTES) {
      throw new ConfigurationOwnershipError("Configuration ConfigMap exceeds its size limit.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(document);
    } catch {
      throw new ConfigurationOwnershipError("Configuration ConfigMap contains malformed JSON.");
    }
    const values = asRecord(parsed);
    if (values === undefined) {
      throw new ConfigurationOwnershipError("Configuration ConfigMap document must be an object.");
    }
    return {
      id: reference.id,
      namespaceId: reference.namespaceId,
      kind: "agent",
      generation,
      values: values as Configuration["values"],
      createdAt,
    };
  }

  private async checkedConfiguration(
    observed: V1ConfigMap,
    reference: ConfigurationReference,
    namespace: string,
  ): Promise<Configuration> {
    const configuration = this.toConfiguration(observed, reference, namespace);
    const expected = reference as Partial<Configuration>;
    if (
      (expected.kind !== undefined && configuration.kind !== expected.kind) ||
      (expected.generation !== undefined && configuration.generation !== expected.generation) ||
      (expected.createdAt !== undefined && configuration.createdAt !== expected.createdAt)
    ) {
      throw new ConfigurationOwnershipError(
        "ConfigMap does not match its expected Configuration kind, generation, or creation time.",
      );
    }
    try {
      checkConfiguration(configuration, true);
    } catch {
      throw new ConfigurationOwnershipError(
        "The stored ConfigMap violates Configuration security boundaries.",
      );
    }
    return configuration;
  }

  private async controlNamespace(client: CoreV1Api, namespaceId: string): Promise<string> {
    return (await this.controlNamespaceIdentity(client, namespaceId)).name;
  }

  private controlNamespaceIdentity(client: CoreV1Api, namespaceId: string) {
    return this.request(
      () =>
        this.preprovisionedNamespace?.readIdentity(client, namespaceId) ??
        resolveKubernetesControlNamespaceIdentity(client, namespaceId, this.stockNamespace),
      "namespace verification",
    );
  }

  /**
   * One API call under the shared Kubernetes deadline and read retry (the Secret
   * driver's since #1808). Other failures keep the client's error, whose status
   * callers read (404, 409); a cancellation keeps the owner's abort reason.
   */
  private request<T>(
    operation: () => Promise<T>,
    action: string,
    options: { readonly mutating?: boolean } = {},
  ): Promise<T> {
    return kubernetesRequest(
      operation,
      {
        cancelled: (reason) => reason,
        timedOut: () =>
          new ConfigurationBackendUnavailableError(
            `The Kubernetes ConfigMap ${action} outcome is unknown after timeout.`,
          ),
        deadlineElapsed: () =>
          new ConfigurationBackendUnavailableError(
            `The Kubernetes ConfigMap ${action} was not sent: the request ran out of time.`,
          ),
        failed: (error) => error,
      },
      options,
    );
  }

  private async core(): Promise<CoreV1Api> {
    if (this.client === undefined) {
      this.client = this.createCore();
    }
    return this.client;
  }

  private async createCore(): Promise<CoreV1Api> {
    const { sdk, clientConfiguration } = await createKubernetesClientConfiguration(
      this.options.authentication,
      (message) => new ConfigurationValidationError(message),
    );
    return new sdk.CoreV1Api(clientConfiguration);
  }
}
