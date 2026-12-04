import {
  auditContentCipher,
  effectiveCapturePolicy,
  type EffectiveCapturePolicy,
  type VersionedPolicy,
  type SealedAuditContent,
} from "@openclaw-enterprise/audit";
import type {
  AuditContentKind,
  AuditEvent,
  InstallationAuditCapturePolicy,
} from "@openclaw-enterprise/contracts";

export interface CaptureItem {
  readonly kind: AuditContentKind;
  readonly value: unknown;
  readonly available?: boolean;
}
interface Snapshot {
  readonly policy: EffectiveCapturePolicy;
  readonly refreshedAt: number;
}

/** No policy lookup or delivery wait executes on the caller's operation. Only sealed
 * content is handed to the bounded delivery queue. A missing snapshot is honest. */
export class AuditCaptureObserver {
  private installation: VersionedPolicy<InstallationAuditCapturePolicy> | undefined;
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly refreshing = new Map<string, AbortController>();
  private closed = false;
  private generation = 0;
  private readonly options: {
    readonly load: (installationId: string, namespaceId: string, signal: AbortSignal) => Promise<EffectiveCapturePolicy>;
    readonly deliver: (event: AuditEvent, content: readonly SealedAuditContent[]) => void;
    readonly loss: (reason: string) => void;
  };
  constructor(options: AuditCaptureObserver["options"]) {
    this.options = options;
  }

  rememberInstallation(record: VersionedPolicy<InstallationAuditCapturePolicy>): void {
    if (this.installation?.version !== record.version) {
      this.snapshots.clear();
      this.generation++;
    }
    this.installation = record;
  }
  rememberNamespace(namespaceId: string, policy: EffectiveCapturePolicy): void {
    this.save(namespaceId, policy);
  }
  private current(namespaceId: string): EffectiveCapturePolicy | undefined {
    const installation = this.installation;
    return (
      this.snapshots.get(namespaceId)?.policy ??
      (installation && (!installation.policy.enabled || !installation.policy.allowNamespaceOverride)
        ? effectiveCapturePolicy(installation)
        : undefined)
    );
  }
  maximum(namespaceId: string): number | undefined {
    const policy = this.current(namespaceId);
    return policy?.enabled ? policy.maxItemBytes : undefined;
  }
  private save(namespaceId: string, policy: EffectiveCapturePolicy) {
    if (this.snapshots.size >= 1024 && !this.snapshots.has(namespaceId)) {
      this.snapshots.delete(this.snapshots.keys().next().value!);
    }
    this.snapshots.set(namespaceId, { policy, refreshedAt: Date.now() });
  }
  private warm(installationId: string, namespaceId: string) {
    if (this.closed || this.refreshing.has(namespaceId) || this.refreshing.size >= 32) {return;}
    const generation = this.generation;
    const abort = new AbortController();
    this.refreshing.set(namespaceId, abort);
    void this.options
      .load(installationId, namespaceId, abort.signal)
      .then((policy) => {
        if (!this.closed && generation === this.generation) {this.save(namespaceId, policy);}
      })
      .catch(() => {})
      .finally(() => this.refreshing.delete(namespaceId));
  }
  close(): void {
    this.closed = true;
    for (const abort of this.refreshing.values()) {abort.abort();}
    this.refreshing.clear();
  }
  observe(event: AuditEvent, items: readonly CaptureItem[], secret: string): void {
    const namespaceId = event.namespaceId;
    if (!namespaceId || event.resource.kind !== "agent" || items.length > 16) {
      this.options.loss("AUDIT_CONTENT_INVALID");
      this.options.deliver(event, []);
      return;
    }
    const snapshot = this.snapshots.get(namespaceId);
    if (!snapshot || Date.now() - snapshot.refreshedAt > 1000)
      {this.warm(event.installationId, namespaceId);}
    const installation = this.installation;
    const policy = this.current(namespaceId);
    const content: SealedAuditContent[] = [];
    const descriptors = items.map(({ kind, value, available }) => {
      if (!policy) {
        if (installation?.policy.enabled) {this.options.loss("AUDIT_CONTENT_POLICY_UNAVAILABLE");}
        return {
          kind,
          status: "unavailable" as const,
          capturePolicyVersion: installation?.version ?? "unknown",
        };
      }
      if (policy.enabled && available === false) {
        this.options.loss("AUDIT_CONTENT_UNAVAILABLE");
        return { kind, status: "unavailable" as const, capturePolicyVersion: policy.version };
      }
      const item = auditContentCipher(secret).protect(
        {
          installationId: event.installationId,
          namespaceId,
          agentId: event.resource.id,
          eventId: event.id,
        },
        kind,
        value,
        policy,
      );
      if (item.payload) {content.push(item.payload);}
      else if (item.descriptor.status === "unavailable")
        {this.options.loss("AUDIT_CONTENT_UNAVAILABLE");}
      return item.descriptor;
    });
    this.options.deliver({ ...event, content: descriptors }, content);
  }
}
