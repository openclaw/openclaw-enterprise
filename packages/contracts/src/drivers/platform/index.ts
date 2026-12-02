import type { Driver } from "../index.ts";
import type {
  Namespace,
  NamespaceLifecycleContext,
  NamespaceDeleteResult,
  SecretBackendRef,
} from "../../index.ts";
import type { NamespaceLifecycleHooks } from "../namespace-lifecycle.ts";

export interface PlatformScope {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
}

/** Only the controller can resolve a logical reference to its physical owner. */
export interface PlatformSecret {
  readonly namespaceId: string;
  readonly id: string;
  readonly driverId: string;
  readonly backend: SecretBackendRef;
  readonly version: string;
  readonly digest: string;
}

export interface PlatformRuntime {
  readonly secrets: readonly {
    readonly source: PlatformSecret;
    readonly volume: string;
    readonly file: string;
  }[];
  readonly ephemeral: readonly { readonly name: string; readonly maxMiB: number }[];
  readonly mounts: readonly {
    readonly target: "companion" | "harness";
    readonly volume: string;
    readonly path: string;
    readonly readOnly: boolean;
    readonly toolReadable?: true;
  }[];
  readonly environment: readonly {
    readonly target: "companion" | "harness";
    readonly name: string;
    readonly value: string;
  }[];
  readonly companion: { readonly image: string; readonly command: readonly string[] };
  readonly condition: { readonly path: string; readonly maxAgeSeconds: number };
  readonly egress: readonly {
    readonly address: string;
    readonly port: number;
    readonly protocol: "TCP" | "UDP";
    readonly toolDestination?: true;
  }[];
}

export interface PlatformSnapshot extends PlatformScope {
  readonly id: string;
  readonly implementation: string;
  readonly runtime: PlatformRuntime;
  readonly settings: Readonly<Record<string, string>>;
}

/** Only authoritative refusals permanently withdraw a saved revision. */
export type PlatformCheckpoint = "allowed" | "withdrawn" | "unavailable";

export class PlatformCheckpointError extends Error {
  readonly outcome: Exclude<PlatformCheckpoint, "allowed">;

  constructor(outcome: Exclude<PlatformCheckpoint, "allowed">) {
    super("Platform execution authority is " + outcome + ".");
    this.outcome = outcome;
  }
}

export interface PlatformDriver extends Driver {
  readonly capability: "platform";
  readonly namespaceLifecycleHooks: NamespaceLifecycleHooks;
  uninstallNamespace(context: NamespaceLifecycleContext): Promise<NamespaceDeleteResult>;
  admit(
    scope: PlatformScope,
    resolve: (id: string, digest: string) => Promise<PlatformSecret>,
  ): Promise<PlatformSnapshot>;
  authorize(snapshot: Readonly<PlatformSnapshot>): Promise<PlatformCheckpoint>;
  prepare(
    namespace: Readonly<Namespace>,
    snapshot: Readonly<PlatformSnapshot>,
    signal: AbortSignal,
  ): Promise<void>;
  cleanup(
    scope: PlatformScope,
    snapshot: Readonly<PlatformSnapshot>,
    signal: AbortSignal,
  ): Promise<void>;
}

/** Persisted uninstall progress contains identifiers only, never Driver configuration. */
export interface PlatformUninstall {
  readonly driverId: string;
  readonly implementation: string;
  readonly state: "uninstalling" | "failed" | "uninstalled";
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly attempt: number;
  readonly dependentAgents: readonly { readonly namespaceId: string; readonly agentId: string }[];
  readonly remainingRevisions: readonly PlatformScope[];
  readonly remainingNamespaces: readonly string[];
  readonly failure?: string;
}
