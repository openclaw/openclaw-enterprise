import { type ErrorDetail } from "@openclaw-enterprise/contracts";
import { requireConfiguration, ConfigurationValidationError } from "@openclaw-enterprise/contracts";
/// <reference lib="es2024.string" />

import type { CredentialInputRead, VersionedSecretValue } from "@openclaw-enterprise/contracts";

import {
  asRecord,
  isNonEmptyString,
  numericErrorStatus,
  sha256Hex,
} from "@openclaw-enterprise/utils";
import { randomUUID } from "node:crypto";
import type { CoreV1Api, V1ObjectMeta, V1Secret } from "@kubernetes/client-node";
import type {
  PrivateSecretRef,
  PrivateSecretStore,
  JSONSchema,
  Secret,
  SecretBackendRef,
  SecretDriver,
  SecretIdentity,
} from "@openclaw-enterprise/contracts";
import {
  DependencyUnavailableError,
  ResourceConflictError,
  ScopeViolationError,
  type PlatformStateStore,
} from "@openclaw-enterprise/occ";
import {
  type PreprovisionedKubernetesNamespace,
  resolveKubernetesControlNamespace,
} from "../../compute/kubernetes/index.ts";
import { withComputeOperationDeadline } from "../../compute/operation-context.ts";
import { createKubernetesClientConfiguration } from "../../kubernetes/client.ts";
import { kubernetesRequest } from "../../kubernetes/request.ts";
import { VaultPrivateSecretStore } from "../vault.ts";
import {
  vaultPrivateStoreSchema,
  type VaultPrivateStoreConfiguration,
} from "../vault-configuration.ts";
import { withoutMutationDeadline } from "../../../admission/mutation-deadline.ts";
import {
  createKubernetesAuthenticationOptionsSchema,
  validateKubernetesAuthentication,
  type KubernetesAuthentication,
} from "../../kubernetes/authentication.ts";

export interface KubernetesSecretDriverOptions {
  readonly authentication: KubernetesAuthentication;
  readonly privateSecrets?: {
    readonly id: "vault-kv-v2";
    readonly configuration: VaultPrivateStoreConfiguration;
  };
}

interface KubernetesSecretDriverSelection {
  readonly installationSecretNamespace?: string | undefined;
  readonly preprovisionedNamespace?: PreprovisionedKubernetesNamespace | undefined;
  readonly id?: string;
  readonly implementation?: string;
}

export class SecretValidationError extends ScopeViolationError {}
export class SecretOwnershipError extends ScopeViolationError {}
export class SecretBackendUnavailableError extends DependencyUnavailableError {}
export class SecretConflictError extends ResourceConflictError {}
class SecretBackendMissingError extends SecretBackendUnavailableError {}
// A request refused before it was sent: the API write's deadline left too little time.
class SecretRequestNotSentError extends SecretBackendUnavailableError {}

const MANAGER = "openclaw-enterprise";
const IMPLEMENTATION = "occ/kubernetes-secret";
const SECRET_KEY = "value";
const MAX_SECRET_VALUE_BYTES = 65_536;
const NAMESPACE_LABEL = "openclaw.dev/namespace";
const SECRET_LABEL = "openclaw.dev/secret";
const NAMESPACE_ANNOTATION = "openclaw.dev/namespace-id";
const SECRET_ANNOTATION = "openclaw.dev/secret-id";
const SECRET_NAME_ANNOTATION = "openclaw.dev/secret-name";
const DRIVER_ANNOTATION = "openclaw.dev/secret-driver-id";

function required(value: unknown, description: string): string {
  if (!isNonEmptyString(value)) {
    throw new SecretValidationError(`${description} must be a nonempty string.`);
  }
  return value;
}

function kubernetesSecretName(identity: SecretIdentity): string {
  return `secret-${sha256Hex(identity.namespaceId, 12)}-${sha256Hex(identity.id, 12)}-${sha256Hex(randomUUID(), 12)}`;
}

function validateIdentity(identity: SecretIdentity): void {
  const value = asRecord(identity);
  if (value === undefined) {
    throw new SecretValidationError("Secret identity is required.");
  }
  const id = required(value.id, "Secret ID");
  const namespaceId = required(value.namespaceId, "Secret Namespace ID");
  required(value.name, "Secret name");
  if (!id.startsWith("sec_")) {
    throw new SecretValidationError("Secret IDs must use the sec_ prefix.");
  }
  if (!namespaceId.startsWith("ns_")) {
    throw new SecretValidationError("Secret Namespace IDs must use the ns_ prefix.");
  }
}

function validateValue(value: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new SecretValidationError("Secret value must be a nonempty UTF-8 string.");
  }
  if (value.includes("\0")) {
    throw new SecretValidationError("Secret value cannot contain NUL.");
  }
  if (!value.isWellFormed()) {
    throw new SecretValidationError("Secret value must be well-formed UTF-16 for UTF-8 storage.");
  }
  if (Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) {
    throw new SecretValidationError("Secret value exceeds the application Secret size limit.");
  }
}

function validateBackendRef(reference: SecretBackendRef): void {
  const value = asRecord(reference);
  if (value === undefined) {
    throw new SecretValidationError("Secret backend reference is required.");
  }
  required(value.namespaceName, "Secret backend namespace");
  required(value.name, "Secret backend name");
  const key = required(value.key, "Secret backend key");
  required(value.uid, "Secret backend UID");
  if (key !== SECRET_KEY) {
    throw new SecretOwnershipError("Secret backend key is unsupported.");
  }
}

function decodedValue(observed: V1Secret): string {
  const encoded = observed.data?.[SECRET_KEY];
  try {
    if (
      typeof encoded !== "string" ||
      encoded.length > 4 * Math.ceil(MAX_SECRET_VALUE_BYTES / 3) ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
    ) {
      throw new Error("Invalid encoding.");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded) {
      throw new Error("Invalid encoding.");
    }
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    validateValue(value);
    return value;
  } catch {
    throw new SecretBackendUnavailableError("The Kubernetes Secret value is invalid.");
  }
}

function sanitizedFailure(error: unknown, action: string): Error {
  const code = numericErrorStatus(error);
  if (code === 404) {
    return new SecretBackendMissingError("The Kubernetes Secret backend is unavailable.");
  }
  if (code === 409) {
    return new SecretConflictError(`The Kubernetes Secret ${action} conflicted.`);
  }
  if (code === 401 || code === 403) {
    return new SecretBackendUnavailableError(
      "The Kubernetes Secret backend is not authorized for this operation.",
    );
  }
  return new SecretBackendUnavailableError(`The Kubernetes Secret ${action} failed.`);
}

function timeoutFailure(action: string): Error {
  return new SecretBackendUnavailableError(
    `The Kubernetes Secret ${action} outcome is unknown after timeout.`,
  );
}

export class KubernetesSecretDriver implements SecretDriver {
  static readonly configurationSchema: JSONSchema = (() => {
    const schema = createKubernetesAuthenticationOptionsSchema();
    return Object.freeze({
      ...schema,
      properties: { ...asRecord(schema.properties), privateSecrets: vaultPrivateStoreSchema },
    });
  })();

  static validateConfiguration(
    configuration: Readonly<KubernetesSecretDriverOptions>,
  ): readonly ErrorDetail[] {
    try {
      validateKubernetesAuthentication(
        configuration.authentication,
        (message, path) =>
          new ConfigurationValidationError([{ path, code: "INVALID_FORMAT", message }]),
      );

      if (configuration.privateSecrets !== undefined) {
        const origin = configuration.privateSecrets.configuration.origin;
        try {
          const url = new URL(origin);
          if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password) {
            throw new Error();
          }
        } catch {
          return [
            {
              path: "/privateSecrets/configuration/origin",
              code: "INVALID_FORMAT",
              message: "Use an HTTPS origin without credentials, a path, query, or fragment.",
            },
          ];
        }
      }
      return [];
    } catch (error) {
      return error instanceof ConfigurationValidationError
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
  readonly capability = "secret" as const;
  private privateStore: PrivateSecretStore | undefined;
  private readonly privateSelection: KubernetesSecretDriverOptions["privateSecrets"];
  readonly implementation: string;
  private readonly preprovisionedNamespace: PreprovisionedKubernetesNamespace | undefined;
  private readonly options: KubernetesSecretDriverOptions;
  private client: Promise<CoreV1Api> | undefined;

  constructor(
    options: KubernetesSecretDriverOptions,
    selection: KubernetesSecretDriverSelection = {},
  ) {
    options = requireConfiguration(KubernetesSecretDriver, options);
    this.id = required(selection.id ?? "secret-kubernetes", "Secret Driver ID");
    this.implementation = selection.implementation ?? IMPLEMENTATION;
    if (this.implementation !== IMPLEMENTATION) {
      throw new SecretValidationError("Unsupported Kubernetes Secret implementation.");
    }
    this.preprovisionedNamespace = selection.preprovisionedNamespace;
    this.privateSelection = options.privateSecrets;
    this.privateStore =
      options.privateSecrets === undefined
        ? this.privateSecretStore(
            selection.installationSecretNamespace ?? "oce-installation-secrets",
          )
        : undefined;
    this.options = Object.freeze({ authentication: Object.freeze({ ...options.authentication }) });
  }

  get privateSecrets(): PrivateSecretStore {
    if (this.privateStore === undefined) {
      throw new SecretBackendUnavailableError(
        "The selected private Secret store is not initialized.",
      );
    }
    return this.privateStore;
  }

  async initializePrivateSecrets(state: PlatformStateStore): Promise<void> {
    if (this.privateStore === undefined && this.privateSelection !== undefined) {
      this.privateStore = await VaultPrivateSecretStore.create(
        this.privateSelection.configuration,
        state,
        this.id,
      );
    }
  }

  /** TokenService Secrets live outside tenant placement and are never inventoried as Namespace Secrets. */
  private privateSecretStore(namespace: string): PrivateSecretStore {
    const identity = (ref: PrivateSecretRef) => ({
      name: `occ-private-${sha256Hex(JSON.stringify([ref.installationId, ref.id]), 40)}`,
      namespace,
    });
    const ownership = (ref: PrivateSecretRef) => ({
      "openclaw.dev/installation-id": ref.installationId,
      "openclaw.dev/private-secret-id": ref.id,
      [DRIVER_ANNOTATION]: this.id,
    });
    const verify = (secret: V1Secret, ref: PrivateSecretRef) => {
      const metadata = secret.metadata;
      if (
        metadata?.namespace !== namespace ||
        metadata.name !== identity(ref).name ||
        !isNonEmptyString(metadata.uid) ||
        !isNonEmptyString(metadata.resourceVersion) ||
        secret.type !== "Opaque" ||
        secret.immutable === true ||
        metadata.labels?.["app.kubernetes.io/managed-by"] !== MANAGER ||
        Object.entries(ownership(ref)).some(([key, value]) => metadata.annotations?.[key] !== value)
      ) {
        throw new SecretOwnershipError(
          "Installation Secret does not match its private registration.",
        );
      }
      return metadata;
    };
    const read = async (ref: PrivateSecretRef) => {
      const client = await this.core();
      const secret = await this.request(() => client.readNamespacedSecret(identity(ref)), "read");
      const metadata = verify(secret, ref);
      return { client, secret, metadata };
    };
    const replace = async (
      ref: PrivateSecretRef,
      { client, metadata }: Awaited<ReturnType<typeof read>>,
      value: string,
    ) => {
      const secret = await this.request(
        () =>
          client.replaceNamespacedSecret({
            ...identity(ref),
            body: { metadata, type: "Opaque", stringData: { [SECRET_KEY]: value } },
          }),
        "update",
        { mutating: true },
      );
      verify(secret, ref);
    };
    return {
      create: async (ref, value) => {
        validateValue(value);
        const client = await this.core();
        const requested = identity(ref);
        const secret = await this.request(
          () =>
            client.createNamespacedSecret({
              namespace,
              body: {
                metadata: {
                  ...requested,
                  labels: { "app.kubernetes.io/managed-by": MANAGER },
                  annotations: ownership(ref),
                },
                type: "Opaque",
                stringData: { [SECRET_KEY]: value },
              },
            }),
          "create",
          { mutating: true },
        );
        try {
          verify(secret, ref);
        } catch (error) {
          await withoutMutationDeadline(() =>
            this.discardRefusedCreate(client, requested.namespace, requested.name, secret),
          );
          throw error;
        }
      },
      update: async (ref, value) => {
        validateValue(value);
        await replace(ref, await read(ref), value);
      },
      compareAndSwap: async (ref, expected, value) => {
        validateValue(expected);
        validateValue(value);
        const current = await read(ref);
        if (decodedValue(current.secret) !== expected) {
          return false;
        }
        try {
          await replace(ref, current, value);
          return true;
        } catch (error) {
          if (error instanceof SecretConflictError) {
            return false;
          }
          throw error;
        }
      },
      withValue: async (ref, use) => use(decodedValue((await read(ref)).secret)),
      delete: async (ref) => {
        try {
          const current = await read(ref);
          // Erase bytes before Kubernetes deletion, which can wait on a finalizer.
          await replace(ref, current, JSON.stringify({ removed: true }));
          const { client, metadata } = await read(ref);
          await this.request(
            () =>
              client.deleteNamespacedSecret({
                ...identity(ref),
                body: {
                  preconditions: { uid: metadata.uid!, resourceVersion: metadata.resourceVersion! },
                },
              }),
            "delete",
            { mutating: true },
          );
        } catch (error) {
          if (!(error instanceof SecretBackendMissingError)) {
            throw error;
          }
        }
      },
    };
  }

  async create(identity: SecretIdentity, value: string): Promise<SecretBackendRef> {
    validateIdentity(identity);
    validateValue(value);
    const client = await this.core();
    const namespace = await this.readyNamespace(client, identity.namespaceId);

    const name = kubernetesSecretName(identity);
    let observed: V1Secret;
    try {
      observed = await this.request(
        () =>
          client.createNamespacedSecret({
            namespace,
            body: this.manifest(identity, namespace, name, value),
          }),
        "create",
        { mutating: true },
      );
    } catch (error) {
      // A create refused before it was sent stored nothing: a cleanup read would only delay
      // the answer and, if it failed, report a clean "not sent" as "outcome unknown". Any other
      // failure is cleaned up, even when the request's deadline ended the create.
      if (!(error instanceof SecretRequestNotSentError)) {
        await withoutMutationDeadline(() =>
          this.discardFailedCreate(client, namespace, name, identity),
        );
      }
      throw error;
    }
    try {
      const reference = this.checkedBackendRef(observed, identity, namespace);
      // An answer under another name would record a backendRef that does not name what this
      // create stored, so it is refused like any other nonconforming answer (finding 1121).
      if (reference.name !== name) {
        throw new SecretOwnershipError("Secret backend does not match exact OCC ownership.");
      }
      return reference;
    } catch (error) {
      await withoutMutationDeadline(() =>
        this.discardRefusedCreate(client, namespace, name, observed),
      );
      throw error;
    }
  }

  /**
   * A create the API server stored but answered with an object that fails the ownership check
   * (a mutating admission webhook rewrote it, or a nonconforming server) is refused, yet the
   * stored object holds the value and no OCC metadata names it (finding 1111). Re-checking
   * ownership, as discardFailedCreate does, would find the same rewrite and keep it. So the
   * driver deletes the object it was answered with, by its own name with the answered uid and
   * resourceVersion as preconditions: a different object under that name, or a later version,
   * is never deleted. When that delete cannot finish, the outcome is reported as unknown, as it
   * is when nothing is found under that name but the answer named another object, which may
   * be where it was stored (finding 1121).
   */
  private async discardRefusedCreate(
    client: CoreV1Api,
    namespace: string,
    name: string,
    observed: V1Secret,
  ): Promise<void> {
    const uid = observed.metadata?.uid;
    const resourceVersion = observed.metadata?.resourceVersion;
    if (!isNonEmptyString(uid) || !isNonEmptyString(resourceVersion)) {
      throw this.unknownCreateOutcome();
    }
    try {
      await this.request(
        () =>
          client.deleteNamespacedSecret({
            namespace,
            name,
            body: { preconditions: { uid, resourceVersion } },
          }),
        "delete",
        { mutating: true },
      );
    } catch (error) {
      if (error instanceof SecretBackendMissingError && observed.metadata?.name === name) {
        return;
      }
      throw this.unknownCreateOutcome();
    }
  }

  /**
   * A create that applied but answered with an error (the request deadline, a lost response)
   * would leave a Secret no OCC metadata names, under a name only this call knows (finding
   * 916). So a failed create reads its own name and deletes the object it finds, but only when
   * it carries this exact identity's ownership; an absent object, or one that is not this
   * Secret's, means the create never applied and its own error stands. When that cannot be
   * checked, the outcome is reported as unknown and uncleaned. A create still in flight that
   * lands after this read is not covered.
   */
  private async discardFailedCreate(
    client: CoreV1Api,
    namespace: string,
    name: string,
    identity: SecretIdentity,
  ): Promise<void> {
    let existing: V1Secret;
    let uid: string;
    try {
      existing = await this.request(() => client.readNamespacedSecret({ namespace, name }), "read");
    } catch (error) {
      if (error instanceof SecretBackendMissingError) {
        return;
      }
      throw this.unknownCreateOutcome();
    }
    try {
      ({ uid } = this.checkedBackendRef(existing, identity, namespace));
    } catch {
      // Someone else's object under this name: nothing of this create's is stored.
      return;
    }
    try {
      const resourceVersion = existing.metadata?.resourceVersion;
      if (!isNonEmptyString(resourceVersion)) {
        throw new SecretOwnershipError("Secret resource version is required for delete.");
      }
      await this.request(
        () =>
          client.deleteNamespacedSecret({
            namespace,
            name,
            body: { preconditions: { uid, resourceVersion } },
          }),
        "delete",
        { mutating: true },
      );
    } catch (error) {
      if (error instanceof SecretBackendMissingError) {
        return;
      }
      throw this.unknownCreateOutcome();
    }
  }

  private unknownCreateOutcome(): Error {
    return new SecretBackendUnavailableError(
      "The Kubernetes Secret create outcome is unknown, and its cleanup could not finish.",
    );
  }

  async update(secret: Secret, value: string): Promise<void> {
    validateValue(value);
    const { observed } = await this.readOwnedSecret(secret);
    await this.replaceOwnedSecret(secret, observed, value);
  }

  async compareAndSwap(secret: Secret, expected: string, value: string): Promise<boolean> {
    validateValue(expected);
    validateValue(value);
    const { observed } = await this.readOwnedSecret(secret);
    if (decodedValue(observed) !== expected) {
      return false;
    }
    try {
      await this.replaceOwnedSecret(secret, observed, value);
      return true;
    } catch (error) {
      if (error instanceof SecretConflictError) {
        return false;
      }
      throw error;
    }
  }

  private async replaceOwnedSecret(
    secret: Secret,
    existing: V1Secret,
    value: string,
  ): Promise<void> {
    const client = await this.core();
    const namespace = secret.backendRef.namespaceName;
    const desired: V1Secret = {
      apiVersion: "v1",
      kind: "Secret",
      metadata: this.retainedMetadata(existing.metadata, secret, namespace),
      type: "Opaque",
      immutable: false,
      stringData: { [SECRET_KEY]: value },
    };
    const observed = await this.request(
      () =>
        client.replaceNamespacedSecret({ namespace, name: secret.backendRef.name, body: desired }),
      "update",
      { mutating: true },
    );
    this.checkedBackendRef(observed, secret, namespace, secret.backendRef);
  }

  async delete(secret: Secret): Promise<void> {
    validateIdentity(secret);
    validateBackendRef(secret.backendRef);
    const client = await this.core();
    const namespace = await this.readyNamespace(client, secret.namespaceId);
    if (secret.backendRef.namespaceName !== namespace) {
      throw new SecretOwnershipError("Secret backend namespace no longer matches placement.");
    }
    let existing: V1Secret;
    try {
      existing = await this.request(
        () => client.readNamespacedSecret({ namespace, name: secret.backendRef.name }),
        "read",
      );
    } catch (error) {
      if (error instanceof SecretBackendMissingError) {
        return;
      }
      throw error;
    }
    this.checkedBackendRef(existing, secret, namespace, secret.backendRef);
    const resourceVersion = existing.metadata?.resourceVersion;
    if (typeof resourceVersion !== "string" || resourceVersion.length === 0) {
      throw new SecretOwnershipError("Secret resource version is required for delete.");
    }
    await this.request(
      () =>
        client.deleteNamespacedSecret({
          namespace,
          name: secret.backendRef.name,
          body: {
            preconditions: {
              uid: secret.backendRef.uid,
              resourceVersion,
            },
          },
        }),
      "delete",
      { mutating: true },
    );
  }

  async resolve(secret: Secret): Promise<SecretBackendRef> {
    const { reference } = await this.readOwnedSecret(secret);
    return reference;
  }

  async readCredentialInput(input: CredentialInputRead): Promise<VersionedSecretValue> {
    if (input.retention !== "none") {
      throw new SecretOwnershipError("Credential read retention must be none.");
    }
    // Namespace verification, Secret GET and retries share the effective enclosing lifetime.
    return withComputeOperationDeadline(input.lifetime, async (lifetime) => {
      const { observed } = await this.readOwnedSecret(input.secret);
      lifetime.signal.throwIfAborted();
      const version = observed.metadata?.resourceVersion;
      if (!isNonEmptyString(version) || lifetime.deadline <= Date.now()) {
        throw new SecretOwnershipError("Versioned credential material is unavailable.");
      }
      return {
        value: decodedValue(observed),
        version,
        authoritativeObservedAt: new Date().toISOString(),
      };
    });
  }

  async withValue<T>(secret: Secret, use: (value: string) => Promise<T>): Promise<T> {
    const { observed } = await this.readOwnedSecret(secret);
    return use(decodedValue(observed));
  }

  private async readOwnedSecret(
    secret: Secret,
  ): Promise<{ observed: V1Secret; reference: SecretBackendRef }> {
    validateIdentity(secret);
    validateBackendRef(secret.backendRef);
    if (secret.driverId !== this.id) {
      throw new SecretOwnershipError("Secret Driver identity changed.");
    }
    const client = await this.core();
    const namespace = await this.readyNamespace(client, secret.namespaceId);
    if (secret.backendRef.namespaceName !== namespace) {
      throw new SecretOwnershipError("Secret backend namespace no longer matches placement.");
    }
    const observed = await this.request(
      () => client.readNamespacedSecret({ namespace, name: secret.backendRef.name }),
      "read",
    );
    const reference = this.checkedBackendRef(observed, secret, namespace, secret.backendRef);
    return { observed, reference };
  }

  private manifest(
    identity: SecretIdentity,
    namespace: string,
    name: string,
    value: string,
  ): V1Secret {
    return {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name,
        namespace,
        labels: this.labels(identity),
        annotations: this.annotations(identity),
      },
      immutable: false,
      type: "Opaque",
      stringData: { [SECRET_KEY]: value },
    };
  }

  private labels(identity: SecretIdentity): Record<string, string> {
    return {
      "app.kubernetes.io/managed-by": MANAGER,
      [NAMESPACE_LABEL]: identity.namespaceId,
      [SECRET_LABEL]: identity.id,
    };
  }

  private annotations(identity: SecretIdentity): Record<string, string> {
    return {
      [NAMESPACE_ANNOTATION]: identity.namespaceId,
      [SECRET_ANNOTATION]: identity.id,
      [SECRET_NAME_ANNOTATION]: identity.name,
      [DRIVER_ANNOTATION]: this.id,
    };
  }

  private retainedMetadata(
    existing: V1ObjectMeta | undefined,
    secret: Secret,
    namespace: string,
  ): V1ObjectMeta {
    if (existing === undefined || !isNonEmptyString(existing.resourceVersion)) {
      throw new SecretOwnershipError("Secret resource version is required for update.");
    }
    return {
      ...existing,
      name: secret.backendRef.name,
      namespace,
      uid: secret.backendRef.uid,
      resourceVersion: existing.resourceVersion,
      labels: { ...existing.labels, ...this.labels(secret) },
      annotations: { ...existing.annotations, ...this.annotations(secret) },
    };
  }

  private checkedBackendRef(
    observed: V1Secret,
    identity: SecretIdentity,
    namespace: string,
    expected?: SecretBackendRef,
  ): SecretBackendRef {
    const metadata = observed.metadata;
    const labels = metadata?.labels;
    const annotations = metadata?.annotations;
    const data = asRecord(observed.data);
    const name = required(metadata?.name, "Secret backend name");
    const uid = required(metadata?.uid, "Secret backend UID");
    if (
      observed.type !== "Opaque" ||
      observed.immutable === true ||
      metadata?.namespace !== namespace ||
      labels?.["app.kubernetes.io/managed-by"] !== MANAGER ||
      labels[NAMESPACE_LABEL] !== identity.namespaceId ||
      labels[SECRET_LABEL] !== identity.id ||
      annotations?.[NAMESPACE_ANNOTATION] !== identity.namespaceId ||
      annotations[SECRET_ANNOTATION] !== identity.id ||
      annotations[DRIVER_ANNOTATION] !== this.id ||
      data === undefined ||
      !Object.hasOwn(data, SECRET_KEY)
    ) {
      throw new SecretOwnershipError("Secret backend does not match exact OCC ownership.");
    }
    const resolved = Object.freeze({ namespaceName: namespace, name, key: SECRET_KEY, uid });
    if (
      expected !== undefined &&
      (expected.namespaceName !== resolved.namespaceName ||
        expected.name !== resolved.name ||
        expected.key !== resolved.key ||
        expected.uid !== resolved.uid)
    ) {
      throw new SecretOwnershipError("Secret backend identity changed.");
    }
    return resolved;
  }

  private async readyNamespace(client: CoreV1Api, namespaceId: string): Promise<string> {
    try {
      const placement = await this.request(
        () =>
          this.preprovisionedNamespace?.read(client, namespaceId) ??
          resolveKubernetesControlNamespace(client, namespaceId),
        "namespace verification",
      );
      return placement.name;
    } catch (error) {
      throw sanitizedFailure(error, "namespace verification");
    }
  }

  private async request<T>(
    operation: () => Promise<T>,
    action: string,
    options: { readonly mutating?: boolean } = {},
  ): Promise<T> {
    return kubernetesRequest(
      operation,
      {
        cancelled: () =>
          new SecretBackendUnavailableError(`The Kubernetes Secret ${action} was cancelled.`),
        timedOut: () => timeoutFailure(action),
        deadlineElapsed: () =>
          new SecretRequestNotSentError(
            `The Kubernetes Secret ${action} was not sent: the request ran out of time.`,
          ),
        failed: (error) => sanitizedFailure(error, action),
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
      (message) => new SecretValidationError(message),
    );
    return new sdk.CoreV1Api(clientConfiguration);
  }
}
