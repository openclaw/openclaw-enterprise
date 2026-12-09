import type { Namespace } from "../../index.ts";
import type { NetworkDestinationRule } from "../../network-destination.ts";
import type { Driver } from "../index.ts";
import type { PrivateSecretRef, SecretDriver } from "../secret/index.ts";

export interface PlatformRegistration {
  readonly id: string;
  readonly manifestPath: string;
}

export interface PlatformBinding extends PlatformDriver {
  readonly registration: PlatformRegistration;
  readonly manifest: PlatformManifest;
}

export interface PlatformNamespaceContext {
  readonly installationId: string;
  readonly namespace: Readonly<Namespace>;
  readonly registration: PlatformRegistration;
  readonly settings: PlatformManifest;
  readonly secrets: SecretDriver | undefined;
  readonly signal: AbortSignal;
}

export interface PlatformFile {
  readonly format: string;
  readonly ref: PrivateSecretRef;
  readonly store: string;
  readonly version: string;
  readonly digest: string;
  readonly subject: string;
}

export interface PlatformSnapshot {
  readonly registration: PlatformRegistration;
  readonly id: string;
  readonly implementation: string;
  readonly manifest: PlatformManifest;
  readonly digest: string;
  readonly configMaps: readonly {
    readonly name: string;
    readonly uid: string;
    readonly digest: string;
  }[];
  readonly file?: PlatformFile;
}

export interface PlatformRevisionContext extends PlatformNamespaceContext {
  readonly agentId: string;
  readonly revisionId: string;
  readonly frozen: PlatformSnapshot;
}

export interface PlatformMount {
  readonly name: string;
  readonly mountPath: string;
  readonly readOnly?: boolean;
}

export interface PlatformConsumer {
  readonly env?: readonly { readonly name: string; readonly value: string }[];
  readonly volumeMounts?: readonly PlatformMount[];
}

export interface PlatformProbe {
  readonly exec: { readonly command: readonly string[] };
  readonly initialDelaySeconds?: number;
  readonly periodSeconds?: number;
  readonly timeoutSeconds?: number;
  readonly failureThreshold?: number;
  readonly successThreshold?: number;
}

export interface PlatformContainer extends PlatformConsumer {
  readonly name: string;
  readonly image: string;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly resources?: { readonly limits: { readonly cpu: string; readonly memory: string } };
  readonly startupProbe?: PlatformProbe;
  readonly readinessProbe?: PlatformProbe;
  readonly livenessProbe?: PlatformProbe;
}

interface MemoryVolume {
  readonly emptyDir: { readonly medium: "Memory"; readonly sizeLimit: string };
}
interface ConfigVolume {
  readonly configMap: { readonly name: string };
}
interface FileVolume {
  readonly secretRef: { readonly input: string; readonly file: string };
}
interface TokenVolume {
  readonly projected: {
    readonly sources: readonly [
      {
        readonly serviceAccountToken: {
          readonly audience: string;
          readonly expirationSeconds: number;
          readonly path: string;
        };
      },
    ];
  };
}
export type PlatformVolume = { readonly name: string } & (
  MemoryVolume | ConfigVolume | FileVolume | TokenVolume
);

export interface PlatformManifest {
  readonly version: 1;
  readonly destinations?: readonly NetworkDestinationRule[];
  readonly credential?: {
    readonly name: string;
    readonly format: string;
    readonly target: string;
    readonly subjectEnv: string;
  };
  readonly volumes?: readonly PlatformVolume[];
  readonly initContainers?: readonly PlatformContainer[];
  readonly sidecars?: readonly PlatformContainer[];
  readonly harness?: PlatformConsumer;
}

export interface RuntimeContribution {
  readonly registrationId: string;
  readonly manifest: PlatformManifest;
  readonly file?: PlatformFile & { readonly mode: 0o440 };
}

export interface PlatformDriver extends Driver {
  readonly capability: "platform";
  enableRouting(): readonly NetworkDestinationRule[];
  ensureNamespace(context: PlatformNamespaceContext): Promise<void>;
  prepareRevision(context: PlatformRevisionContext): Promise<RuntimeContribution>;
  cleanupRevision(context: PlatformRevisionContext): Promise<void>;
  deleteNamespace(context: PlatformNamespaceContext): Promise<void>;
}
