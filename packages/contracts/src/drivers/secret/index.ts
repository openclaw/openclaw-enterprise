import type { CredentialInputRead, VersionedSecretValue } from "../credential-proxy/index.ts";
import type { Driver } from "../index.ts";
import type { Secret, SecretBackendRef, SecretIdentity } from "../../index.ts";

/** Stable private identity reserved by OCC before the backend receives secret material. */
export interface PrivateSecretRef {
  readonly installationId: string;
  /** Opaque address that identifies the resource and its logical owner within the Installation. */
  readonly id: string;
}

export interface SecretDriver extends Driver {
  readonly capability: "secret";
  // TODO: Remove the Namespace Secret inputs and projection after their last callers retire.
  create(identity: SecretIdentity, value: string): Promise<SecretBackendRef>;
  create(ref: PrivateSecretRef, value: string): Promise<void>;
  update(secret: Secret | PrivateSecretRef, value: string): Promise<void>;
  /** Replace an exact current value atomically. */
  compareAndSwap(
    secret: Secret | PrivateSecretRef,
    expected: string,
    value: string,
  ): Promise<boolean>;
  /** The private address also supports cleanup when create succeeded but its response was lost. */
  delete(secret: Secret | PrivateSecretRef): Promise<void>;
  /** Authoritative, versioned read confined to trusted credential resolution. */
  readCredentialInput?(input: CredentialInputRead): Promise<VersionedSecretValue>;
  /** Verify live exact ownership and return only safe projection identity. */
  resolve(secret: Secret): Promise<SecretBackendRef>;
  /** Verify live ownership and use the current value only within a transient server-side operation. */
  withValue<T>(secret: Secret | PrivateSecretRef, use: (value: string) => Promise<T>): Promise<T>;
}
