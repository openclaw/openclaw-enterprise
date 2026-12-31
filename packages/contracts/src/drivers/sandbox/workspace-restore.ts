import type { RevisionHarnessDescriptor } from "../../index.ts";
import type { SandboxHarnessContext, SandboxNamespaceContext } from "./index.ts";

export interface SandboxWorkspaceRestoreLimits {
  readonly maxManifestBytes: number;
  readonly maxWorkspaceBytes: number;
  readonly maxFileBytes: number;
  readonly maxFiles: number;
}

/** Wire format of the protected UTF-8 JSON manifest. Order matches the one-use file stream. */
export interface SandboxApprovedWorkspaceManifest {
  readonly version: 1;
  readonly files: readonly {
    readonly kind: "instruction" | "document";
    readonly destination: string;
    readonly size: number;
    readonly sha256: string;
  }[];
}

/** Safe to keep with work; no filenames, staging locators, keys, or file contents. */
export interface SandboxWorkspaceRestoreSetup {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
  readonly setupId: string;
  readonly archiveDigest: string;
  readonly approvedManifestDigest: string;
  readonly expiresAt: string;
  readonly limits: SandboxWorkspaceRestoreLimits;
  /** Digest-pinned initializer image from the reviewed Installation. */
  readonly image: string;
}

/** Provider-observed identities. Names, paths and a Sandbox host key alone are insufficient. */
export interface SandboxWorkspaceReservation extends SandboxWorkspaceRestoreSetup {
  readonly sandboxInstanceId: string;
  readonly storageId: string;
  readonly processGeneration: string;
  readonly receiverKeyFingerprint: string;
  readonly controllerKeyFingerprint: string;
}

export interface SandboxWorkspaceRestoreReceipt {
  readonly reservation: SandboxWorkspaceReservation;
  /** Identifier of durable completion on the verified volume, not a transfer acknowledgment. */
  readonly receiptId: string;
}

/** Protected in-process handoff. Never serialize this value into work or bootstrap material. */
export interface SandboxApprovedWorkspaceFiles {
  /** Atomically consume for this exact reservation or refuse without opening any data. */
  consume(
    reservation: SandboxWorkspaceReservation,
    signal: AbortSignal,
  ): Promise<{
    /** Exact approved manifest bytes whose SHA-256 digest the reservation binds. */
    readonly manifest: Uint8Array;
    /** Regular files in manifest order. No archive access or path-selected read operation. */
    readonly files: AsyncIterable<AsyncIterable<Uint8Array>>;
  }>;
}

export interface SandboxWorkspaceRestore {
  /** Side-effect-free placement and capacity admission. No commissioning or image inspection. */
  validate(
    context: SandboxNamespaceContext,
    input: {
      readonly harness: Readonly<RevisionHarnessDescriptor>;
      readonly limits: SandboxWorkspaceRestoreLimits;
    },
  ): Promise<void>;

  /** Reserve a fresh provider-owned workspace. No enrollment, user execution or Harness credentials. */
  reserve(
    context: SandboxNamespaceContext,
    setup: SandboxWorkspaceRestoreSetup,
  ): Promise<SandboxWorkspaceReservation>;

  /** Authenticate the live receiver and lock the target before consuming the one-use handoff. */
  stage(
    context: SandboxNamespaceContext,
    reservation: SandboxWorkspaceReservation,
    approved: SandboxApprovedWorkspaceFiles,
  ): Promise<SandboxWorkspaceRestoreReceipt>;

  /** Read the durable receipt only. Missing or changed evidence refuses recovery; never replay. */
  recover(
    context: SandboxNamespaceContext,
    reservation: SandboxWorkspaceReservation,
  ): Promise<SandboxWorkspaceRestoreReceipt>;

  /** Redeem fresh node-only setup after OCC and Compute confirm the two stores. No worker execution. */
  enroll(context: SandboxHarnessContext, receipt: SandboxWorkspaceRestoreReceipt): Promise<void>;

  /** Reverify both stores, authorized node enrollment and model delivery before starting the worker. */
  activate(context: SandboxHarnessContext, receipt: SandboxWorkspaceRestoreReceipt): Promise<void>;

  /** Reconcile expiry or refusal only against the exact reservation; never touch its replacement. */
  release(
    context: SandboxNamespaceContext,
    reservation: SandboxWorkspaceReservation,
  ): Promise<void>;
}
