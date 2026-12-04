import {
  ClientRegistrationRefusedError,
  DependencyUnavailableError,
  CredentialDeliveryFailedError,
  PostgresCommitOutcomeUnknownError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
  CredentialServiceSourceInputError,
} from "./errors.ts";

// Fixed static-update refusals that name only the step to take; any other state conflict text is redacted.
const SOURCE_STATE_REFUSALS = new Set([
  "Stop the approved Agent before replacing this static credential.",
  "Retire the target before replacing its credential.",
]);

export async function driverOperation<T>(
  operation: () => Promise<T>,
  capability:
    "Configuration" | "ServiceAccount" | "Compute" | "CredentialService" = "Configuration",
  { preserveCommitOutcome = false }: { preserveCommitOutcome?: boolean } = {},
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (capability === "CredentialService") {
      // Driver errors can contain the material supplied to it. Retain only the error category.
      if (preserveCommitOutcome && error instanceof PostgresCommitOutcomeUnknownError) {
        throw new PostgresCommitOutcomeUnknownError();
      }
      if (error instanceof ClientRegistrationRefusedError) {
        throw new ClientRegistrationRefusedError();
      }
      if (error instanceof CredentialDeliveryFailedError) {
        throw new CredentialDeliveryFailedError();
      }
      if (error instanceof CredentialServiceSourceInputError) {
        const reason =
          error.reason === "line_break_not_allowed" ||
          error.reason === "client_secret_invalid" ||
          error.reason === "client_endpoints_invalid"
            ? error.reason
            : undefined;
        throw new CredentialServiceSourceInputError(
          "The CredentialService rejected the source input.",
          reason,
        );
      }
      if (error instanceof ResourceStateConflictError) {
        throw new ResourceStateConflictError(
          SOURCE_STATE_REFUSALS.has(error.message)
            ? error.message
            : "The CredentialService cannot complete this source operation.",
        );
      }
      if (error instanceof ResourceConflictError) {
        throw new ResourceConflictError(
          "The CredentialService source conflicts with current state.",
        );
      }
      if (error instanceof ScopeViolationError) {
        throw new ScopeViolationError(
          "The CredentialService source is unavailable to this operation.",
        );
      }
      throw new DependencyUnavailableError("The selected CredentialService Driver is unavailable.");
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
