import {
  auditContentCipher,
  effectiveCapturePolicy,
  type AuditContentSecret,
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
  readonly partial?: boolean;
  readonly redacted?: boolean;
}
export interface CaptureStartupSnapshot {
  readonly installation: VersionedPolicy<InstallationAuditCapturePolicy>;
  readonly namespaces: readonly { readonly id: string; readonly policy: EffectiveCapturePolicy }[];
  readonly completeOverrides: boolean;
  readonly recentNamespaces?: readonly {
    readonly id: string;
    readonly policy: EffectiveCapturePolicy;
  }[];
}
interface Snapshot {
  readonly policy: EffectiveCapturePolicy;
  readonly refreshedAt: number;
}
const MAX_AGE_MS = 3000;
const REFRESH_MS = 1000;

/** Bounded policy cache and ciphertext-only delivery; callers never wait on a lookup. */
export class AuditCaptureObserver {
  private installation: VersionedPolicy<InstallationAuditCapturePolicy> | undefined;
  private installationRefreshedAt = 0;
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly recent = new Map<string, Snapshot>();
  private readonly recentlyUsed = new Map<string, true>();
  private readonly refreshing = new Map<string, AbortController>();
  private closed = false;
  private generation = 0;
  private completeOverrides = false;
  private prewarmPromise: Promise<void> | undefined;
  private owners = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly options: {
    readonly load: (
      installationId: string,
      namespaceId: string,
      signal: AbortSignal,
    ) => Promise<EffectiveCapturePolicy>;
    readonly startup: (
      installationId: string,
      signal: AbortSignal,
      recentNamespaceIds: readonly string[],
    ) => Promise<CaptureStartupSnapshot>;
    readonly deliver: (event: AuditEvent, content: readonly SealedAuditContent[]) => void;
    readonly loss: (reason: string) => void;
    readonly failure: (reason: string) => void;
  };
  constructor(options: AuditCaptureObserver["options"]) {
    this.options = options;
  }

  async start(installationId: string): Promise<void> {
    if (this.closed) {
      return;
    }
    this.owners++;
    this.timer ??= setInterval(() => {
      void this.prewarm(installationId);
    }, REFRESH_MS).unref();
    await this.prewarm(installationId);
  }
  stop(): void {
    this.owners = Math.max(0, this.owners - 1);
    if (!this.owners) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  private prewarm(installationId: string): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    if (this.prewarmPromise !== undefined) {
      return this.prewarmPromise;
    }
    const generation = this.generation;
    const run = (async () => {
      try {
        const loaded = await this.options.startup(installationId, AbortSignal.timeout(250), [
          ...this.recentlyUsed.keys(),
        ]);
        if (this.closed || generation !== this.generation) {
          return;
        }
        this.rememberInstallation(loaded.installation);
        this.snapshots.clear();
        for (const namespace of loaded.namespaces.slice(0, 1024)) {
          this.snapshots.set(namespace.id, { policy: namespace.policy, refreshedAt: Date.now() });
        }
        for (const namespace of loaded.recentNamespaces ?? []) {
          if (this.recentlyUsed.has(namespace.id)) {
            this.recent.set(namespace.id, { policy: namespace.policy, refreshedAt: Date.now() });
          }
        }
        this.completeOverrides = loaded.completeOverrides;
      } catch {
        this.options.failure("AUDIT_POLICY_LOOKUP_UNAVAILABLE");
      }
    })().finally(() => {
      if (this.prewarmPromise === run) {
        this.prewarmPromise = undefined;
      }
    });
    this.prewarmPromise = run;
    return run;
  }
  rememberInstallation(record: VersionedPolicy<InstallationAuditCapturePolicy>): void {
    if (this.installation?.version !== record.version) {
      this.snapshots.clear();
      this.recent.clear();
      for (const abort of this.refreshing.values()) {
        abort.abort();
      }
      this.refreshing.clear();
      this.generation++;
      this.completeOverrides = false;
    }
    this.installation = record;
    this.installationRefreshedAt = Date.now();
  }
  rememberNamespace(namespaceId: string, policy: EffectiveCapturePolicy): void {
    this.generation++;
    this.refreshing.get(namespaceId)?.abort();
    this.refreshing.delete(namespaceId);
    this.save(namespaceId, policy);
  }
  private current(namespaceId: string): EffectiveCapturePolicy | undefined {
    this.touch(namespaceId);
    const now = Date.now();
    const snapshot = this.recent.get(namespaceId) ?? this.snapshots.get(namespaceId);
    if (snapshot) {
      return now - snapshot.refreshedAt <= MAX_AGE_MS ? snapshot.policy : undefined;
    }
    const installation = this.installation;
    if (
      installation &&
      now - this.installationRefreshedAt <= MAX_AGE_MS &&
      (!installation.policy.allowNamespaceOverride || this.completeOverrides)
    ) {
      return effectiveCapturePolicy(installation);
    }
    return undefined;
  }
  maximum(namespaceId: string): number | undefined {
    const policy = this.current(namespaceId);
    return policy?.enabled ? policy.maxItemBytes : undefined;
  }
  private save(namespaceId: string, policy: EffectiveCapturePolicy): void {
    this.touch(namespaceId);
    this.recent.set(namespaceId, { policy, refreshedAt: Date.now() });
  }
  private touch(namespaceId: string): void {
    this.recentlyUsed.delete(namespaceId);
    this.recentlyUsed.set(namespaceId, true);
    if (this.recentlyUsed.size > 256) {
      const oldest = this.recentlyUsed.keys().next().value!;
      this.recentlyUsed.delete(oldest);
      this.recent.delete(oldest);
    }
  }
  private warm(installationId: string, namespaceId: string): void {
    if (this.closed || this.refreshing.has(namespaceId) || this.refreshing.size >= 32) {
      return;
    }
    const generation = this.generation;
    const abort = new AbortController();
    this.refreshing.set(namespaceId, abort);
    void this.options
      .load(installationId, namespaceId, abort.signal)
      .then((policy) => {
        if (
          !this.closed &&
          !abort.signal.aborted &&
          generation === this.generation &&
          this.refreshing.get(namespaceId) === abort
        ) {
          this.save(namespaceId, policy);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.refreshing.get(namespaceId) === abort) {
          this.refreshing.delete(namespaceId);
        }
      });
  }
  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const abort of this.refreshing.values()) {
      abort.abort();
    }
    this.refreshing.clear();
  }
  observe(event: AuditEvent, items: readonly CaptureItem[], secret: AuditContentSecret): void {
    const namespaceId = event.namespaceId;
    if (!namespaceId || event.resource.kind !== "agent" || items.length > 16) {
      this.options.loss("AUDIT_CONTENT_INVALID");
      this.options.deliver(event, []);
      return;
    }
    const policy = this.current(namespaceId);
    if (!policy) {
      this.warm(event.installationId, namespaceId);
    }
    this.observeWithPolicy(event, items, secret, policy);
  }

  /** Runtime ingestion validates the exact policy independently of the cache. */
  observeWithPolicy(
    event: AuditEvent,
    items: readonly CaptureItem[],
    secret: AuditContentSecret,
    policy: EffectiveCapturePolicy | undefined,
    stableRuntime = false,
  ): void {
    const namespaceId = event.namespaceId;
    if (!namespaceId || event.resource.kind !== "agent" || items.length > 16) {
      this.options.loss("AUDIT_CONTENT_INVALID");
      this.options.deliver(event, []);
      return;
    }
    const content: SealedAuditContent[] = [];
    const cipher = policy ? auditContentCipher(secret) : undefined;
    const descriptors = items.map(({ kind, value, available, partial, redacted }, ordinal) => {
      if (!policy) {
        if (!stableRuntime) {
          this.options.loss("AUDIT_CONTENT_POLICY_UNAVAILABLE");
        }
        return { kind, status: "unavailable" as const, capturePolicyVersion: "unknown" };
      }
      if (policy.enabled && available === false) {
        if (!stableRuntime) {
          this.options.loss("AUDIT_CONTENT_UNAVAILABLE");
        }
        return { kind, status: "unavailable" as const, capturePolicyVersion: policy.version };
      }
      const item = cipher!.protect(
        {
          installationId: event.installationId,
          namespaceId,
          agentId: event.resource.id,
          eventId: event.id,
        },
        kind,
        value,
        policy,
        stableRuntime ? new Date(event.occurredAt) : new Date(),
        stableRuntime ? ordinal : undefined,
        stableRuntime
          ? {
              value,
              ...(available !== undefined ? { available } : {}),
              ...(partial !== undefined ? { partial } : {}),
              ...(redacted !== undefined ? { redacted } : {}),
            }
          : undefined,
      );
      if (item.payload && partial && "ref" in item.descriptor && item.descriptor.ref) {
        const descriptor = {
          kind,
          capturePolicyVersion: policy.version,
          status: "truncated" as const,
          ref: item.descriptor.ref,
        };
        content.push({ ...item.payload, descriptor });
        if (!stableRuntime) {
          this.options.loss("AUDIT_CONTENT_PARTIAL");
        }
        return descriptor;
      }
      if (
        item.payload &&
        redacted &&
        item.descriptor.status === "captured" &&
        "ref" in item.descriptor
      ) {
        const descriptor = { ...item.descriptor, status: "redacted" as const };
        content.push({ ...item.payload, descriptor });
        return descriptor;
      }
      if (item.payload) {
        content.push(item.payload);
      } else if (item.descriptor.status === "unavailable" && !stableRuntime) {
        this.options.loss("AUDIT_CONTENT_UNAVAILABLE");
      }
      return item.descriptor;
    });
    this.options.deliver({ ...event, content: descriptors }, content);
  }
}
