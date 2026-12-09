import type { Namespace, NamespaceStatus } from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";

export interface NamespaceReadRepository {
  findNamespace(namespaceId: string): Promise<Readonly<Namespace> | undefined>;
  listNamespaces(): Promise<readonly Readonly<Namespace>[]>;
  /**
   * The full live row, including persistence-only facts the public projection omits.
   * Only the lifecycle decision reads it; public reads never return this shape.
   */
  findNamespaceRecord(namespaceId: string): Promise<Readonly<PersistedNamespace> | undefined>;
}

/**
 * The full stored row. Persistence-only fields stay internal: project the record with
 * {@link publicNamespaceShape} before exposing the Namespace to a Driver or a public read.
 */
export interface PersistedNamespace extends Namespace {
  readonly deletedAt?: string;
  /**
   * Whether Compute completed this Namespace's ensure at least once, so participants may have
   * run and hold effects outside the backing namespace.
   */
  readonly platformReady?: readonly string[];
  readonly participantsRan?: boolean;
  /** Fingerprint of the original cleanup owner and placement, when required. */
  readonly cleanupOwner?: string;
}

/**
 * The public Namespace projection: persistence-only fields never reach a Driver or a public read.
 * Owns the strip list so every `PersistedNamespace` consumer projects the same shape.
 */
export function publicNamespaceShape(record: Readonly<PersistedNamespace>): Readonly<Namespace> {
  const {
    platformReady: _platformReady,
    participantsRan: _participantsRan,
    cleanupOwner: _cleanupOwner,
    deletedAt: _deletedAt,
    ...namespace
  } = record;
  return immutableCopy(namespace);
}

export interface NamespaceRepository extends NamespaceReadRepository {
  markPlatformReady(namespaceId: string, driverId: string): Promise<void>;
  createNamespace(namespace: Namespace): Promise<Readonly<Namespace>>;
  lockNamespace(
    namespaceId: string,
    options?: { readonly includeDeleted?: boolean },
  ): Promise<Readonly<PersistedNamespace> | undefined>;
  hasAgents(namespaceId: string): Promise<boolean>;
  hasConfigurations(namespaceId: string): Promise<boolean>;
  /** IDs of the Namespace's Configurations, oldest first; nothing else lists them. */
  listConfigurationIds(namespaceId: string): Promise<readonly string[]>;
  hasPresets(namespaceId: string): Promise<boolean>;
  hasServiceAccounts(namespaceId: string): Promise<boolean>;
  hasCredentialSources(namespaceId: string): Promise<boolean>;
  transitionNamespaceStatus(
    namespaceId: string,
    expected: NamespaceStatus | readonly NamespaceStatus[],
    next: NamespaceStatus,
  ): Promise<Readonly<PersistedNamespace> | undefined>;
  /**
   * Record possible participant effects before setup. Retries must supply the same owner.
   */
  noteParticipantsRan(namespaceId: string, cleanupOwner?: string): Promise<void>;
  markNamespaceDeleted(
    namespaceId: string,
    deletedAt: string,
  ): Promise<Readonly<PersistedNamespace> | undefined>;
}
