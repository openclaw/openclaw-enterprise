import { type ErrorDetail } from "@openclaw-enterprise/contracts";
import { requireConfiguration, ConfigurationValidationError } from "@openclaw-enterprise/contracts";
/// <reference lib="es2024.string" />

import { isNonEmptyString, numericErrorStatus, sha256Hex } from "@openclaw-enterprise/utils";
import type { CoreV1Api, V1Secret } from "@kubernetes/client-node";
import type { PrivateSecretRef, JSONSchema, SecretDriver } from "@openclaw-enterprise/contracts";
import {
  SecretBackendMissingError,
  SecretBackendUnavailableError,
  ResourceConflictError,
  ScopeViolationError,
} from "@openclaw-enterprise/occ";
import { createKubernetesClientConfiguration } from "../../kubernetes/client.ts";
import { kubernetesRequest } from "../../kubernetes/request.ts";
import { withoutMutationDeadline } from "../../../admission/mutation-deadline.ts";
import {
  createKubernetesAuthenticationOptionsSchema,
  validateKubernetesAuthentication,
  type KubernetesAuthentication,
} from "../../kubernetes/authentication.ts";

export interface KubernetesSecretDriverOptions {
  readonly authentication: KubernetesAuthentication;
}

interface KubernetesSecretDriverSelection {
  readonly installationSecretNamespace?: string | undefined;
  readonly id?: string;
  readonly implementation?: string;
  readonly role?: "api" | "worker" | undefined;
}

export class SecretValidationError extends ScopeViolationError {}
export class SecretOwnershipError extends ScopeViolationError {}
export { SecretBackendUnavailableError };
export class SecretConflictError extends ResourceConflictError {}
const MANAGER = "openclaw-enterprise";
const IMPLEMENTATION = "occ/kubernetes-secret";
const SECRET_KEY = "value";
const RETIRED_VALUE = JSON.stringify({ removed: true });
const RETIRED_ENCODED = Buffer.from(RETIRED_VALUE, "utf8").toString("base64");
const MAX_SECRET_VALUE_BYTES = 65_536;
const DRIVER_ANNOTATION = "openclaw.dev/secret-driver-id";

function required(value: unknown, description: string): string {
  if (!isNonEmptyString(value)) {
    throw new SecretValidationError(`${description} must be a nonempty string.`);
  }
  return value;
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

// Deletion retries must still be able to check ownership and the exact Kubernetes UID.
function requireUsable(observed: V1Secret): void {
  if (observed.metadata?.deletionTimestamp) {
    throw new SecretBackendUnavailableError("The Kubernetes Secret is being deleted.");
  }
}

function decodedValue(observed: V1Secret): string {
  requireUsable(observed);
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
  static readonly configurationSchema: JSONSchema = createKubernetesAuthenticationOptionsSchema();

  static validateConfiguration(
    configuration: Readonly<KubernetesSecretDriverOptions>,
  ): readonly ErrorDetail[] {
    try {
      validateKubernetesAuthentication(
        configuration.authentication,
        (message, path) =>
          new ConfigurationValidationError([{ path, code: "INVALID_FORMAT", message }]),
      );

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
  readonly implementation: string;
  private readonly installationSecretNamespace: string;
  private readonly options: KubernetesSecretDriverOptions;
  private readonly eraseBeforeDelete: boolean;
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
    this.installationSecretNamespace =
      selection.installationSecretNamespace ?? "oce-installation-secrets";
    this.options = Object.freeze({ authentication: Object.freeze({ ...options.authentication }) });
    this.eraseBeforeDelete = selection.role !== "worker";
  }

  private credentialAddress(ref: PrivateSecretRef): { name: string; namespace: string } {
    return {
      name: `occ-private-${sha256Hex(JSON.stringify([ref.installationId, ref.id]), 40)}`,
      namespace: this.installationSecretNamespace,
    };
  }

  private storageAnnotations(ref: PrivateSecretRef): Record<string, string> {
    return {
      "openclaw.dev/installation-id": ref.installationId,
      "openclaw.dev/private-secret-id": ref.id,
      [DRIVER_ANNOTATION]: this.id,
    };
  }

  private checkStoredCredential(observed: V1Secret, ref: PrivateSecretRef): void {
    const { name, namespace } = this.credentialAddress(ref);
    const metadata = observed.metadata;
    if (
      metadata?.namespace !== namespace ||
      metadata.name !== name ||
      !isNonEmptyString(metadata.uid) ||
      !isNonEmptyString(metadata.resourceVersion) ||
      observed.type !== "Opaque" ||
      observed.immutable === true ||
      metadata.labels?.["app.kubernetes.io/managed-by"] !== MANAGER ||
      Object.entries(this.storageAnnotations(ref)).some(
        ([key, value]) => metadata.annotations?.[key] !== value,
      )
    ) {
      throw new SecretOwnershipError(
        "Installation Secret does not match its private registration.",
      );
    }
  }

  async create(ref: PrivateSecretRef, value: string): Promise<void> {
    validateValue(value);
    const client = await this.core();
    const requested = this.credentialAddress(ref);
    const observed = await this.request(
      () =>
        client.createNamespacedSecret({
          namespace: requested.namespace,
          body: {
            metadata: {
              ...requested,
              labels: { "app.kubernetes.io/managed-by": MANAGER },
              annotations: this.storageAnnotations(ref),
            },
            type: "Opaque",
            stringData: { [SECRET_KEY]: value },
          },
        }),
      "create",
      { mutating: true },
    );
    try {
      this.checkStoredCredential(observed, ref);
    } catch (error) {
      await withoutMutationDeadline(() =>
        this.discardRefusedCreate(client, requested.namespace, requested.name, observed),
      );
      throw error;
    }
  }

  // Admission can rewrite the object so it fails our ownership checks. Only the
  // returned UID and version authorize cleanup. Never adopt a later object.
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
    const address = { namespace, name };
    try {
      await this.request(
        () =>
          client.deleteNamespacedSecret({
            ...address,
            body: { preconditions: { uid, resourceVersion } },
          }),
        "delete",
        { mutating: true },
      );
    } catch (error) {
      // A missing requested name cannot settle a reply that named another object.
      if (error instanceof SecretBackendMissingError && observed.metadata?.name === name) {
        return;
      }
      throw this.unknownCreateOutcome();
    }
    try {
      // A finalizer can retain the value after Kubernetes accepts the exact deletion.
      await this.request(() => client.readNamespacedSecret(address), "read");
    } catch (error) {
      if (error instanceof SecretBackendMissingError) {
        return;
      }
    }
    throw this.unknownCreateOutcome();
  }

  private unknownCreateOutcome(): Error {
    return new SecretBackendUnavailableError(
      "The Kubernetes Secret create outcome is unknown, and its cleanup could not finish.",
    );
  }

  async update(secret: PrivateSecretRef, value: string): Promise<void> {
    validateValue(value);
    const observed = await this.readStoredCredential(secret);
    await this.replaceOwnedSecret(secret, observed, value);
  }

  async compareAndSwap(
    secret: PrivateSecretRef,
    expected: string,
    value: string,
  ): Promise<boolean> {
    validateValue(expected);
    validateValue(value);
    const observed = await this.readStoredCredential(secret);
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
    secret: PrivateSecretRef,
    existing: V1Secret,
    value: string,
  ): Promise<V1Secret> {
    requireUsable(existing);
    const client = await this.core();
    const address = this.credentialAddress(secret);
    const metadata = existing.metadata;
    if (!metadata || !isNonEmptyString(metadata.resourceVersion)) {
      throw new SecretOwnershipError("Secret resource version is required for update.");
    }
    const desired: V1Secret = {
      apiVersion: "v1",
      kind: "Secret",
      metadata,
      type: "Opaque",
      immutable: false,
      stringData: { [SECRET_KEY]: value },
    };
    const observed = await this.request(
      () => client.replaceNamespacedSecret({ ...address, body: desired }),
      "update",
      { mutating: true },
    );
    this.checkStoredCredential(observed, secret);
    return observed;
  }

  async delete(secret: PrivateSecretRef): Promise<void> {
    try {
      let observed = await this.readStoredCredential(secret);
      // Erase material before DELETE: a finalizer can retain the Secret after Kubernetes accepts it.
      // A retry must not write another version when the value was already erased.
      if (this.eraseBeforeDelete && observed.data?.[SECRET_KEY] !== RETIRED_ENCODED) {
        observed = await this.replaceOwnedSecret(secret, observed, RETIRED_VALUE);
      }
      const uid = required(observed.metadata?.uid, "Secret backend UID");
      const resourceVersion = observed.metadata?.resourceVersion;
      if (!isNonEmptyString(resourceVersion)) {
        throw new SecretOwnershipError("Secret resource version is required for delete.");
      }
      const client = await this.core();
      await this.request(
        () =>
          client.deleteNamespacedSecret({
            ...this.credentialAddress(secret),
            body: { preconditions: { uid, resourceVersion } },
          }),
        "delete",
        { mutating: true },
      );
      // Kubernetes can acknowledge DELETE while a finalizer retains the value.
      // Keep the owner's record until the exact address is absent.
      await this.readStoredCredential(secret);
      throw new SecretBackendUnavailableError("The Kubernetes Secret deletion is still pending.");
    } catch (error) {
      if (!(error instanceof SecretBackendMissingError)) {
        throw error;
      }
    }
  }

  async withValue<T>(ref: PrivateSecretRef, use: (value: string) => Promise<T>): Promise<T> {
    const observed = await this.readStoredCredential(ref);
    return use(decodedValue(observed));
  }

  private async readStoredCredential(secret: PrivateSecretRef): Promise<V1Secret> {
    const client = await this.core();
    const observed = await this.request(
      () => client.readNamespacedSecret(this.credentialAddress(secret)),
      "read",
    );
    this.checkStoredCredential(observed, secret);
    return observed;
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
          new SecretBackendUnavailableError(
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
