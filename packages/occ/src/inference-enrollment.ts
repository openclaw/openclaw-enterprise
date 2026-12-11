import { isDeepStrictEqual } from "node:util";
import {
  isName,
  resolveInferenceGrant,
  type AuditEvent,
  type CredentialSourceReference,
  type InferenceExchange,
  type Namespace,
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
import type { StoredCredentialClient } from "./ports/credential-clients.ts";
import { validEnrollment } from "./state/inference-enrollment.ts";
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

type OwnedDriver = (instanceId: string, storeIdentity?: string) => TokenServiceDriver;
interface LockedApproval {
  namespace: Namespace;
  client: StoredCredentialClient;
  template: Parameters<typeof resolveInferenceGrant>[2];
}

/** Read under the caller's current Namespace, Client, Template and Source locks.
 * No cached receipt proves that a Provider can still serve a request. */
export async function currentInferenceExchange(
  source: InferenceCredentialSource,
  { namespace, client, template }: LockedApproval,
  ownedDriver: OwnedDriver,
  signal: AbortSignal,
  reauthorize: () => Promise<void>,
  clock: () => Date,
): Promise<InferenceExchange | undefined> {
  const { firstMint, ...enrollment } = source.enrollment;
  const instance = source.tokenServiceInstanceId;
  const driver = ownedDriver(instance, enrollment.storeIdentity);
  const owner = driver.inferenceEnrollment;
  const capability = owner?.exchange;
  if (!owner || !capability) {
    return undefined;
  }
  if (
    source.type !== "oauth2-client-credentials" ||
    source.state !== (firstMint ? "ready" : "registering") ||
    !validEnrollment(source.enrollment) ||
    !enrollment.provider ||
    namespace.status !== "ready" ||
    namespace.id !== source.namespaceId ||
    source.grant.namespaceId !== namespace.id ||
    client.id !== source.credentialClientId ||
    template.id !== source.connectionTemplateId ||
    client.tokenServiceInstanceId !== instance ||
    !client.registrationRef ||
    !client.backendRef ||
    !isDeepStrictEqual(source.grant, resolveInferenceGrant(source.grant, client, template))
  ) {
    throw conflict();
  }
  const registration = immutableCopy(clientRegistration(client));
  const { maxLifetimeSeconds, skewSeconds } = capability;
  const observedAt = clock().getTime();
  const proof = await driverOperation(
    () => capability.current(immutableCopy(source), registration, signal),
    "TokenService",
  );
  if (proof === undefined) {
    return undefined;
  }
  if (!proof) {
    throw conflict();
  }
  const { expiresInSeconds, exchange, ...binding } = proof;
  if (
    !isDeepStrictEqual(binding, {
      sourceId: source.id,
      enrollment,
      grant: source.grant,
      client: registration,
    }) ||
    !exchange ||
    !validEnrollment({ ...enrollment, firstMint: exchange }) ||
    !Number.isSafeInteger(maxLifetimeSeconds * 1000) ||
    !Number.isSafeInteger(maxLifetimeSeconds) ||
    !Number.isSafeInteger(skewSeconds) ||
    skewSeconds <= 0 ||
    !Number.isSafeInteger(expiresInSeconds) ||
    expiresInSeconds <= skewSeconds ||
    expiresInSeconds > maxLifetimeSeconds ||
    exchange.usableUntilMs !== exchange.startedAtMs + (expiresInSeconds - skewSeconds) * 1000 ||
    !(exchange.startedAtMs >= Date.parse(source.createdAt)) ||
    !(exchange.startedAtMs <= observedAt && observedAt < exchange.usableUntilMs) ||
    (firstMint &&
      !isDeepStrictEqual(exchange, firstMint) &&
      (exchange.generation <= firstMint.generation ||
        exchange.startedAtMs <= firstMint.startedAtMs))
  ) {
    throw conflict();
  }
  const receipt = immutableCopy(exchange);
  const placement = await driverOperation(
    () => owner.placement(namespace, immutableCopy(source.grant), signal, registration),
    "TokenService",
  );
  await reauthorize();
  const now = clock().getTime();
  if (
    !placement ||
    !isDeepStrictEqual(locationOf(placement), locationOf(enrollment)) ||
    ownedDriver(instance, enrollment.storeIdentity) !== driver ||
    !driver.clientScopes["oauth2-client-credentials"]?.includes("namespace") ||
    driver.inferenceEnrollment !== owner ||
    owner.exchange !== capability ||
    capability.maxLifetimeSeconds !== maxLifetimeSeconds ||
    capability.skewSeconds !== skewSeconds ||
    signal.aborted ||
    !(observedAt <= now && now < receipt.usableUntilMs)
  ) {
    throw conflict();
  }
  return receipt;
}

/** Commit each dispatch before calling the Driver. Only an original receipt can advance the Source. */
export function createInferenceEnrollment(
  { transactions, authority, installationId, clock, tokenServiceTimeoutMs }: Dependencies,
  ownedDriver: OwnedDriver,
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
        approval: LockedApproval,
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
              (saved.state !== "registering" && saved.state !== "ready") ||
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
            return work(state, saved, owner, { namespace, client, template });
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
          return work(state, source, owner, { namespace, client, template });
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
    return locked(current, async (state, source, owner, approval) => {
      const capability = owner.exchange;
      const deadline = signal();
      const exchange = await currentInferenceExchange(
        source,
        approval,
        ownedDriver,
        deadline,
        async () => {
          await authorize(state);
          await holdSession(state);
        },
        clock,
      );
      if (source.state === "ready") {
        if (!exchange) {
          throw conflict();
        }
        return inferenceSourceMetadata(source);
      }
      if (!exchange) {
        return inferenceSourceMetadata(source);
      }
      const ready = await advance(state, source, { kind: "confirm-exchange", exchange });
      await holdSession(state);
      const now = clock().getTime();
      if (
        deadline.aborted ||
        ownedDriver(source.tokenServiceInstanceId, source.enrollment.storeIdentity)
          .inferenceEnrollment !== owner ||
        owner.exchange !== capability ||
        !(exchange.startedAtMs <= now && now < exchange.usableUntilMs)
      ) {
        throw conflict();
      }
      return inferenceSourceMetadata(ready);
    });
  };
}
