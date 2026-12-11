import { isDeepStrictEqual } from "node:util";
import {
  isName,
  resolveInferenceGrant,
  type AuditEvent,
  type CredentialSourceReference,
  type InferenceCredentialSource,
  type RegisterInferenceTokenServiceSourceBody,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { clientRegistration } from "./credential-client-instance.ts";
import { credentialSourceRef, inferenceSourceMetadata } from "./credential-source-metadata.ts";
import { driverOperation } from "./driver-operation.ts";
import {
  DependencyUnavailableError,
  NamespaceNotReadyError,
  ResourceStateConflictError,
} from "./errors.ts";
import type { InferenceEnrollmentStep } from "./ports/credential-sources.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { lockNamespace, namespaceIdentity } from "./resource-scope.ts";

type Enrollment = NonNullable<TokenServiceDriver["inferenceEnrollment"]>;
type Placement = NonNullable<Awaited<ReturnType<Enrollment["placement"]>>>;

function locationOf({ backendId, storeIdentity, workspace, workspaceId }: Placement) {
  return { backendId, storeIdentity, workspace, workspaceId };
}

function conflict() {
  return new ResourceStateConflictError(
    "The inference enrollment does not match the current registration.",
  );
}

interface Dependencies {
  readonly installationId: string;
  readonly transactions: Pick<ControllerTransactions, "transact" | "requireIndependentMutation">;
  readonly authority: Pick<ControllerAuthority, "authorize" | "holdAuthority" | "requireSession">;
  readonly clock: () => Date;
  readonly tokenServiceTimeoutMs: number;
}

/** Commit each dispatch before calling the Driver. Only an original receipt can advance the Source. */
export function createInferenceEnrollment(
  { transactions, authority, installationId, clock, tokenServiceTimeoutMs }: Dependencies,
  ownedDriver: (instanceId: string, storeIdentity?: string) => TokenServiceDriver,
) {
  return async function enrollInferenceSource(
    actorId: string,
    namespaceId: string,
    input: RegisterInferenceTokenServiceSourceBody,
    audit: (resource: CredentialSourceReference, phase: string) => AuditEvent,
  ) {
    transactions.requireIndependentMutation("Inference enrollment");
    const holdSession = authority.requireSession();
    namespaceIdentity(namespaceId);
    if (input.type !== "oauth2-client-credentials" || !isName(input.name)) {
      throw conflict();
    }
    const signal = () => AbortSignal.timeout(tokenServiceTimeoutMs);

    async function authorize(state: PlatformUnitOfWork) {
      await authority.holdAuthority(state);
      await authority.authorize(actorId, "administer", {
        kind: "installation",
        id: installationId,
      });
      await authority.authorize(actorId, "create", {
        kind: "credential_source",
        namespaceId,
        id: namespaceId,
      });
    }

    // Read Committed observes revocation or retirement that committed while waiting for a lock.
    function locked<T>(
      expected: InferenceCredentialSource | undefined,
      work: (
        state: PlatformUnitOfWork,
        source: InferenceCredentialSource,
        owner: Enrollment,
      ) => Promise<T>,
    ) {
      return transactions.transact(
        async (state) => {
          await authorize(state);
          const namespace = await lockNamespace(state, namespaceId);
          if (namespace.status !== "ready") {
            throw new NamespaceNotReadyError();
          }
          const client = await state.credentialClients.lock(input.clientId);
          const template = await state.connectionTemplates.lockInferenceConnectionTemplate(
            input.connectionTemplateId,
          );
          if (
            !client?.tokenServiceInstanceId ||
            !client.registrationRef ||
            !client.backendRef ||
            !template
          ) {
            throw conflict();
          }
          const grant = resolveInferenceGrant(
            {
              namespaceId,
              credentialClientId: input.clientId,
              templateId: input.connectionTemplateId,
              templateVersion: input.templateVersion,
              scope: input.scope,
            },
            client,
            template,
          );
          if (!grant) {
            throw conflict();
          }
          const driver = ownedDriver(client.tokenServiceInstanceId);
          const owner = driver.inferenceEnrollment;
          if (
            !driver.clientScopes["oauth2-client-credentials"]?.includes("namespace") ||
            !owner ||
            typeof owner.placement !== "function" ||
            typeof owner.importProfile !== "function" ||
            typeof owner.createEmptyProvider !== "function"
          ) {
            throw new DependencyUnavailableError(
              "TokenService does not support inference enrollment.",
            );
          }

          const sources = state.credentialSources;
          let id = expected?.id;
          if (!id) {
            const matches = (await sources.listCredentialSources(namespaceId)).filter(
              (s) => s.name === input.name,
            );
            if (matches.length > 1) {
              throw conflict();
            }
            id = matches[0]?.id;
          }
          const saved = id ? await sources.lockCredentialSource(namespaceId, id) : undefined;
          if (id && !saved) {
            throw conflict();
          }
          if (
            saved &&
            (saved.type !== "oauth2-client-credentials" ||
              saved.state !== "registering" ||
              saved.id !== id ||
              saved.namespaceId !== namespaceId ||
              saved.name !== input.name ||
              saved.credentialClientId !== client.id ||
              saved.connectionTemplateId !== template.id ||
              saved.tokenServiceInstanceId !== client.tokenServiceInstanceId ||
              saved.enrollment.actorId !== actorId ||
              !isDeepStrictEqual(saved.grant, grant) ||
              (expected && !isDeepStrictEqual(saved, expected)))
          ) {
            throw conflict();
          }

          const placement = await driverOperation(
            () =>
              owner.placement(
                namespace,
                immutableCopy(grant),
                signal(),
                clientRegistration(client),
              ),
            "TokenService",
          );
          if (!placement || !Object.values(locationOf(placement)).every(isNonEmptyString)) {
            throw new DependencyUnavailableError(
              "TokenService cannot establish the inference placement.",
            );
          }
          await authorize(state);
          if (driver !== ownedDriver(client.tokenServiceInstanceId, placement.storeIdentity)) {
            throw conflict();
          }
          if (saved) {
            if (!isDeepStrictEqual(locationOf(saved.enrollment), locationOf(placement))) {
              throw conflict();
            }
            return work(state, saved, owner);
          }

          const source: InferenceCredentialSource = {
            id: `cs_${crypto.randomUUID()}`,
            name: input.name,
            namespaceId,
            createdAt: clock().toISOString(),
            ownerCapability: "token_service",
            tokenServiceInstanceId: client.tokenServiceInstanceId,
            type: "oauth2-client-credentials",
            state: "registering",
            credentialClientId: client.id,
            connectionTemplateId: template.id,
            grant,
            enrollment: {
              ...locationOf(placement),
              actorId,
              profileRequestId: crypto.randomUUID(),
              providerRequestId: crypto.randomUUID(),
              profileDispatched: false,
              providerDispatched: false,
            },
          };
          if (!isDeepStrictEqual(await sources.createCredentialSource(source), source)) {
            throw conflict();
          }
          await state.audit.append(audit(credentialSourceRef(source), "registration_started"));
          return work(state, source, owner);
        },
        { readCommitted: true },
      );
    }

    async function advance(
      state: PlatformUnitOfWork,
      source: InferenceCredentialSource,
      step: InferenceEnrollmentStep,
    ) {
      const next = await state.credentialSources.advanceInferenceEnrollment(source, step);
      if (!next) {
        throw conflict();
      }
      await state.audit.append(audit(credentialSourceRef(source), step.kind));
      return next;
    }

    let current: InferenceCredentialSource | undefined;
    for (const part of ["profile", "provider"] as const) {
      const claim = await locked(current, async (state, source) => {
        const saved = source.enrollment;
        const dispatched = part === "profile" ? saved.profileDispatched : saved.providerDispatched;
        if (dispatched) {
          return { source, dispatch: false };
        }
        const next = await advance(state, source, {
          kind: part === "profile" ? "dispatch-profile" : "dispatch-provider",
        });
        return { source: next, dispatch: true };
      });
      if (claim.source.enrollment[part]) {
        current = claim.source;
        continue;
      }
      // A transaction retry must never repeat the external request.
      let attempted = false;
      current = await locked(claim.source, async (state, source, owner) => {
        const saved = source.enrollment;
        const original = immutableCopy(source);
        if (attempted) {
          throw conflict();
        }
        // A lock excludes sign-out, but the last IAM decision can outlast the session.
        await holdSession(state);
        attempted = true;
        const receipt = await driverOperation(async () => {
          if (!claim.dispatch) {
            return owner.lookupCreation?.(original, part, signal());
          }
          return part === "profile"
            ? owner.importProfile(original, signal())
            : owner.createEmptyProvider(original, signal());
        }, "TokenService");
        if (!claim.dispatch && receipt === undefined) {
          return source;
        }
        const requestId = part === "profile" ? saved.profileRequestId : saved.providerRequestId;
        if (
          !receipt ||
          receipt.requestId !== requestId ||
          receipt.sourceId !== source.id ||
          !isDeepStrictEqual(locationOf(receipt), locationOf(saved))
        ) {
          throw conflict();
        }
        const { profileName, profileVersion } = receipt;
        if (part === "profile") {
          if ("providerId" in receipt || "providerVersion" in receipt) {
            throw conflict();
          }
          return advance(state, source, { kind: "confirm-profile", profileName, profileVersion });
        }
        if (
          !("providerId" in receipt) ||
          !("providerVersion" in receipt) ||
          !isNonEmptyString(receipt.providerId) ||
          !isNonEmptyString(receipt.providerVersion) ||
          !isDeepStrictEqual(saved.profile, { profileName, profileVersion })
        ) {
          throw conflict();
        }
        return advance(state, source, {
          kind: "confirm-provider",
          providerId: receipt.providerId,
          providerVersion: receipt.providerVersion,
        });
      });
      if (!current.enrollment[part]) {
        return inferenceSourceMetadata(current);
      }
    }
    if (!current) {
      throw conflict();
    }
    return inferenceSourceMetadata(current);
  };
}
