/** A definitive Compute configuration refusal, independent of the selected Driver. */
export class ConfigurationFailure extends Error {}

/** Distinguishes known Gateway projection failures from unexpected renderer errors. */
export class GatewayProjectionError extends Error {}
