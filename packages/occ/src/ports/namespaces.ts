import type { Namespace, NamespaceStatus } from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";

export interface NamespaceReadRepository {
  findNamespace(namespaceId: string): Promise<Readonly<Namespace> | undefined>;
  listNamespaces(): Promise<readonly Readonly<Namespace>[]>;
  /**
   * The stored row, including persistence-only facts the public projection omits.
   * Uninstall may include a tombstone to finish external Namespace cleanup.
   * Only the lifecycle decision reads it; public reads never return this shape.
   */
  findNamespaceRecord(
    namespaceId: string,
    options?: { readonly includeDeleted?: boolean },
  ): Promise<Readonly<PersistedNamespace> | undefined>;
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
  readonly participantsRan?: boolean;
}

/**
 * The public Namespace projection: persistence-only fields never reach a Driver or a public read.
 * Owns the strip list so every `PersistedNamespace` consumer projects the same shape.
 */
export function publicNamespaceShape(record: Readonly<PersistedNamespace>): Readonly<Namespace> {
  const { participantsRan: _participantsRan, deletedAt: _deletedAt, ...namespace } = record;
  return immutableCopy(namespace);
}

export interface NamespaceRepository extends NamespaceReadRepository {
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
  hasSecrets(namespaceId: string): Promise<boolean>;
  hasCredentialSources(namespaceId: string): Promise<boolean>;
  transitionNamespaceStatus(
    namespaceId: string,
    expected: NamespaceStatus | readonly NamespaceStatus[],
    next: NamespaceStatus,
  ): Promise<Readonly<PersistedNamespace> | undefined>;
  /**
   * Record durably that participants may hold effects for this Namespace. Idempotent: it only
   * ever sets the fact, never clears it.
   */
  noteParticipantsRan(namespaceId: string): Promise<void>;
  markNamespaceDeleted(
    namespaceId: string,
    deletedAt: string,
  ): Promise<Readonly<PersistedNamespace> | undefined>;
}
