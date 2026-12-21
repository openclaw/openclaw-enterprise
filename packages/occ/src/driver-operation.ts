import {
  CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE,
  ClientRegistrationRefusedError,
  DependencyUnavailableError,
  CredentialDeliveryFailedError,
  CredentialIssuanceFailedError,
  PostgresCommitOutcomeUnknownError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
  TokenServiceSourceInputError,
} from "./errors.ts";

// Fixed static-update refusals that name only the step to take; any other state conflict text is redacted.
const SOURCE_STATE_REFUSALS = new Set([
  CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE,
  "Stop all Agents using this static credential before replacing it.",
  "Retire the target before replacing its credential.",
]);

export async function driverOperation<T>(
  operation: () => Promise<T>,
  capability: "Configuration" | "ServiceAccount" | "Compute" | "TokenService" = "Configuration",
  { preserveCommitOutcome = false }: { preserveCommitOutcome?: boolean } = {},
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (capability === "TokenService") {
      // Driver errors can contain the material supplied to it. Retain only the error category.
      if (preserveCommitOutcome && error instanceof PostgresCommitOutcomeUnknownError) {
        throw new PostgresCommitOutcomeUnknownError();
      }
      if (error instanceof ClientRegistrationRefusedError) {
        throw new ClientRegistrationRefusedError();
      }
      if (error instanceof CredentialIssuanceFailedError) {
        throw new CredentialIssuanceFailedError();
      }
      if (error instanceof CredentialDeliveryFailedError) {
        throw new CredentialDeliveryFailedError();
      }
      if (error instanceof TokenServiceSourceInputError) {
        const reason =
          error.reason === "line_break_not_allowed" ||
          error.reason === "client_secret_invalid" ||
          error.reason === "client_endpoints_invalid" ||
          error.reason === "repository_token_invalid" ||
          error.reason === "repository_source_unsupported" ||
          error.reason === "jwt_bearer_unsupported"
            ? error.reason
            : undefined;
        throw new TokenServiceSourceInputError(
          "The TokenService rejected the source input.",
          reason,
        );
      }
      if (error instanceof ResourceStateConflictError) {
        throw new ResourceStateConflictError(
          SOURCE_STATE_REFUSALS.has(error.message)
            ? error.message
            : "The TokenService cannot complete this source operation.",
        );
      }
      if (error instanceof ResourceConflictError) {
        throw new ResourceConflictError("The TokenService source conflicts with current state.");
      }
      if (error instanceof ScopeViolationError) {
        throw new ScopeViolationError("The TokenService source is unavailable to this operation.");
      }
      throw new DependencyUnavailableError("The selected TokenService Driver is unavailable.");
    }
    if (
      error instanceof DependencyUnavailableError ||
      error instanceof ScopeViolationError ||
      error instanceof ResourceConflictError
    ) {
      throw error;
    }
    throw new DependencyUnavailableError(`The selected ${capability} Driver is unavailable.`);
  }
}
