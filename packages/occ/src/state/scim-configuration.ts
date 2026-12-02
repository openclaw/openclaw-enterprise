import { createHash, randomUUID } from "node:crypto";
import type {
  ScimConfigurationAvailability,
  ScimConfigurationMutationResult,
  ScimConfigurationStatus,
  ScimTokenResult,
} from "@openclaw-enterprise/contracts";
import { coversInstallationAdministrator, evaluateAuthorization } from "@openclaw-enterprise/iam";
import { AuthorizationDeniedError, ResourceStateConflictError } from "../errors.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import type {
  HumanAuthenticationActor,
  PostgresHumanAuthentication,
} from "./human-authentication.ts";
import type { PostgresPlatformState } from "./postgres-state.ts";
import { ScimError } from "./scim-users.ts";

export interface AuthorizedScimContext {
  readonly unit: PlatformUnitOfWork;
  readonly installationId: string;
  readonly sourceId: string;
  readonly providerId: string;
  readonly groupsEnabled: boolean;
}

export type ScimAdministrationActor =
  | { readonly kind: "human"; readonly actor: HumanAuthenticationActor }
  | { readonly kind: "service"; readonly principalId: string };

export interface ScimOperatorConfiguration {
  readonly baseUrl: string;
  readonly source?: {
    readonly id: string;
  };
  readonly oidc?: {
    readonly providerId: string;
    readonly displayName: string;
    readonly issuer: string;
    readonly clientId: string;
  };
  readonly recoveryOnly: boolean;
}

interface SourceRow {
  installation_id: string;
  source_id: string;
  provider_id: string;
  groups_enabled: boolean;
  enrollment_blocked: boolean;
  enabled: boolean;
  version: number;
  generation: number;
  token_active: boolean;
}

type Operation = NonNullable<ScimConfigurationStatus["lastOperation"]>;

/** The Installation's persisted provisioning configuration and shared bearer admission. */
export class PostgresScimConfiguration {
  private readonly state: PostgresPlatformState;
  private readonly humanAuthentication: PostgresHumanAuthentication;
  private readonly installationId: string;
  private readonly operator: ScimOperatorConfiguration;
  private readonly nativeIamDriverId: string;

  constructor(
    state: PostgresPlatformState,
    humanAuthentication: PostgresHumanAuthentication,
    installationId: string,
    operator: ScimOperatorConfiguration,
    nativeIamDriverId: string,
  ) {
    this.state = state;
    this.humanAuthentication = humanAuthentication;
    this.installationId = installationId;
    this.operator = operator;
    this.nativeIamDriverId = nativeIamDriverId;
  }

  private async source(unit: PlatformUnitOfWork) {
    if (this.operator.source === undefined) {
      return undefined;
    }
    const result = await this.state.queryInTransaction(
      unit,
      `SELECT * FROM occ.scim_source_status WHERE installation_id=$1 AND source_id=$2`,
      [this.installationId, this.operator.source.id],
    );
    return result.rows[0] as SourceRow | undefined;
  }

  private async holdConfiguration(unit: PlatformUnitOfWork, write: boolean) {
    await this.state.queryInTransaction(unit, "SET LOCAL lock_timeout = '5s'");
    await this.state.queryInTransaction(unit, "SET LOCAL statement_timeout = '10s'");
    await this.state.queryInTransaction(
      unit,
      `SELECT pg_advisory_xact_lock${write ? "" : "_shared"}(hashtextextended($1,0))`,
      [
        JSON.stringify([
          "scim-configuration",
          this.installationId,
          this.operator.source?.id ?? null,
        ]),
      ],
    );
  }

  private async availability(
    unit: PlatformUnitOfWork,
    source: SourceRow | undefined,
  ): Promise<ScimConfigurationAvailability> {
    if (!this.operator.oidc) {
      return { available: false, reason: "missing_oidc" };
    }
    if (!this.operator.recoveryOnly) {
      return { available: false, reason: "missing_recovery" };
    }
    if (!this.operator.source) {
      return { available: false, reason: "missing_source" };
    }
    if (source && source.provider_id !== this.operator.oidc.providerId) {
      return { available: false, reason: "provider_mismatch" };
    }
    const result = await this.state.queryInTransaction(
      unit,
      `SELECT r.principal_id FROM occ.human_authentication_recovery r
       JOIN occ.human_authentication_accounts h USING(user_id,installation_id,principal_id)
       JOIN occ.account m ON m.id=r.method_id AND m.user_id=r.user_id
       WHERE r.installation_id=$1 AND NOT h.disabled AND m.provider_id='credential'
         AND NOT EXISTS (SELECT FROM occ.scim_users WHERE user_id=h.user_id)
         AND m.password IS NOT NULL AND m.password<>''`,
      [this.installationId],
    );
    const principalId = (result.rows[0] as { principal_id?: string } | undefined)?.principal_id;
    if (typeof principalId !== "string") {
      return { available: false, reason: "missing_recovery" };
    }
    const state = await this.state.loadNativeIAMStateInTransaction(unit, this.installationId);
    return evaluateAuthorization(
      {
        principalId,
        action: "administer",
        resource: { kind: "installation", id: this.installationId },
      },
      state,
    ).allowed
      ? { available: true }
      : { available: false, reason: "missing_recovery" };
  }

  private async status(unit: PlatformUnitOfWork, source: SourceRow | undefined) {
    const { oidc } = this.operator;
    const receipt =
      source &&
      (await this.state.queryInTransaction(
        unit,
        `SELECT substring(action FROM length('authentication.scim.configuration.')+1) AS operation
       FROM occ.audit_events WHERE action LIKE 'authentication.scim.configuration.%'
         AND resource_id=$1 AND details->>'sourceId'=$2 AND details->>'version'=$3
         AND kind='mutation' AND outcome='success' LIMIT 2`,
        [this.installationId, source.source_id, String(source.version)],
      ));
    return {
      configured: source !== undefined,
      enrollmentBlocked: source?.enrollment_blocked ?? false,
      lastOperation:
        receipt?.rows.length === 1 ? (receipt.rows[0] as { operation: Operation }).operation : null,
      enabled: source?.enabled ?? false,
      version: source?.version ?? 0,
      sourceId: source?.source_id ?? null,
      providerId: source?.provider_id ?? null,
      baseUrl: this.operator.baseUrl,
      oidc: oidc
        ? { displayName: oidc.displayName, issuer: oidc.issuer, clientId: oidc.clientId }
        : null,
      token: {
        active: source?.token_active ?? false,
        generation: source?.generation ?? 0,
      },
      capabilities: { users: true, groups: source?.groups_enabled ?? false },
      availability: await this.availability(unit, source),
    } satisfies ScimConfigurationStatus;
  }

  private async authorize(
    unit: PlatformUnitOfWork,
    actor: ScimAdministrationActor,
  ): Promise<string> {
    if (actor.kind === "human") {
      await this.humanAuthentication.authorizeAdministration(unit, actor.actor);
      return actor.actor.principalId;
    }
    await unit.installations.holdIAMConfiguration("shared");
    await this.state.holdNativeIAMPolicyForRead(unit, this.installationId);
    const resource = { kind: "installation" as const, id: this.installationId };
    const decision = evaluateAuthorization(
      { principalId: actor.principalId, action: "administer", resource },
      await this.state.loadNativeIAMStateInTransaction(unit, this.installationId),
      this.nativeIamDriverId,
    );
    if (!decision.allowed) {
      throw new AuthorizationDeniedError(
        decision.reason,
        decision.evidence,
        { action: "administer", resource },
        actor.principalId,
      );
    }
    return actor.principalId;
  }

  async read(actor: ScimAdministrationActor): Promise<ScimConfigurationStatus> {
    return this.state.transactReadCommitted(async (unit) => {
      await this.holdConfiguration(unit, false);
      const source = await this.source(unit);
      await this.authorize(unit, actor);
      return this.status(unit, source);
    });
  }

  async change(
    operation: Exclude<Operation, "issue" | "rotate">,
    expectedVersion: number,
    actor: ScimAdministrationActor,
  ): Promise<ScimConfigurationMutationResult>;
  async change(
    operation: "issue" | "rotate",
    expectedVersion: number,
    actor: ScimAdministrationActor,
  ): Promise<ScimTokenResult>;
  async change(
    operation: Operation,
    expectedVersion: number,
    actor: ScimAdministrationActor,
  ): Promise<ScimConfigurationMutationResult | ScimTokenResult>;
  async change(
    operation: Operation,
    expectedVersion: number,
    actor: ScimAdministrationActor,
  ): Promise<ScimConfigurationMutationResult | ScimTokenResult> {
    return this.state.transactReadCommitted(async (unit) => {
      await this.state.queryInTransaction(unit, "SET LOCAL lock_timeout = '5s'");
      await this.state.queryInTransaction(
        unit,
        "SELECT pg_advisory_xact_lock(1868785005,hashtext($1))",
        [this.installationId],
      );
      await this.holdConfiguration(unit, true);
      const previous = await this.source(unit);
      if (operation === "groups.enable") {
        await unit.installations.holdIAMConfiguration("exclusive");
      }
      const principalId = await this.authorize(unit, actor);
      if (
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0 ||
        (previous?.version ?? 0) !== expectedVersion
      ) {
        throw new ResourceStateConflictError(
          "The SCIM configuration version changed. Read its current state before a new action.",
        );
      }
      if (
        ["enable", "issue", "rotate", "groups.enable", "enrollment.restore"].includes(operation)
      ) {
        // The same bearer can later manage membership of any Installation Group,
        // including Groups created after the token was issued.
        const policy = await this.state.loadNativeIAMStateInTransaction(unit, this.installationId);
        if (!coversInstallationAdministrator(principalId, policy)) {
          throw new AuthorizationDeniedError(
            "Delegating provisioning requires every unscoped Installation administrator grant.",
          );
        }
        const availability = await this.availability(unit, previous);
        if (!availability.available) {
          throw new ResourceStateConflictError(`SCIM is unavailable: ${availability.reason}.`);
        }
      }
      if (operation !== "enable" && !previous) {
        throw new ResourceStateConflictError("SCIM is not configured.");
      }
      if (
        ["issue", "rotate", "groups.enable", "groups.disable"].includes(operation) &&
        !previous?.enabled
      ) {
        throw new ResourceStateConflictError("SCIM is disabled.");
      }
      if (operation === "enrollment.restore" && previous?.enabled) {
        throw new ResourceStateConflictError("Disable SCIM before restoring sign-in enrollment.");
      }
      if (
        (operation === "issue" && previous?.token_active) ||
        (operation === "rotate" && !previous?.token_active)
      ) {
        throw new ResourceStateConflictError("The token state does not allow this operation.");
      }
      const result = await this.state.queryInTransaction(
        unit,
        "SELECT occ.change_scim_source($1,$2,$3,$4,$5) AS bearer",
        [
          this.installationId,
          this.operator.source!.id,
          previous?.provider_id ?? this.operator.oidc!.providerId,
          expectedVersion,
          operation,
        ],
      );
      const bearer = (result.rows[0] as { bearer: string | null }).bearer;
      const source = (await this.source(unit))!;
      await unit.audit.append({
        id: "aud_" + randomUUID(),
        installationId: this.installationId,
        occurredAt: new Date().toISOString(),
        kind: "mutation",
        actorId: principalId,
        action: "authentication.scim.configuration." + operation,
        resource: { kind: "installation", id: this.installationId },
        outcome: "success",
        details: {
          sourceId: source.source_id,
          version: source.version,
          tokenGeneration: source.generation,
        },
      });
      const status = await this.status(unit, source);
      // Enabling saved directory Groups can replace several native memberships at once.
      if (operation === "groups.enable" && !status.availability.available) {
        throw new ResourceStateConflictError(
          "Group provisioning would remove recovery administrator access.",
        );
      }
      return bearer === null ? { status } : { status, bearer };
    });
  }

  async authorized<T>(
    token: string,
    work: (context: AuthorizedScimContext) => Promise<T>,
  ): Promise<T> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new ScimError(401, "Invalid provisioning credential.");
    }
    const digest = createHash("sha256").update(token).digest();
    const { source, oidc, recoveryOnly } = this.operator;
    if (!source || !oidc || !recoveryOnly) {
      throw new ScimError(401, "Invalid provisioning credential.");
    }
    return this.state.transactReadCommitted(async (unit) => {
      await this.holdConfiguration(unit, false);
      const result = await this.state.queryInTransaction(
        unit,
        "SELECT groups_enabled FROM occ.admit_scim_source($1,$2,$3,$4)",
        [this.installationId, source.id, oidc.providerId, digest],
      );
      if (result.rows.length !== 1) {
        throw new ScimError(401, "Invalid provisioning credential.");
      }
      return work({
        unit,
        installationId: this.installationId,
        sourceId: source.id,
        providerId: oidc.providerId,
        groupsEnabled: (result.rows[0] as { groups_enabled: boolean }).groups_enabled,
      });
    });
  }
}
