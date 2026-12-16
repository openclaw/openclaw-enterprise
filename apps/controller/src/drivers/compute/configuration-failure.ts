import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";

/** A definitive Compute configuration refusal, independent of the selected Driver. */
export class ConfigurationFailure extends Error {}

/** Distinguishes known Gateway projection failures from unexpected renderer errors. */
export class GatewayProjectionError extends Error {}

/**
 * A revision's immutable Gateway tool, skill, or agents setting cannot be projected by Compute.
 * Deployment admission reports it as HTTP 400 (`ConfigurationHarnessError`); for an already
 * admitted revision, no retry changes the saved Configuration, so the worker fails it at once
 * instead of retrying as unavailable (issue 8792).
 */
export class RevisionGatewayConfigurationError extends ConfigurationHarnessError {
  readonly code = "INVALID_GATEWAY_CONFIGURATION";

  constructor(message: string) {
    super(message);
    this.name = "RevisionGatewayConfigurationError";
  }
}
