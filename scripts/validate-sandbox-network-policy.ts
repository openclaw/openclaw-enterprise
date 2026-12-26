import {
  ConfigurationValidationError,
  parseSandboxNetworkPolicyDefaults,
  requireConfiguration,
  validateSandboxNetworkGrants,
} from "../packages/contracts/src/index.ts";
import { asRecord } from "../packages/utils/src/index.ts";
import {
  type OpenShellSandboxDriverOptions,
  configurationSchema,
  validateConfiguration,
  validateOpenShellSandboxNetworkPolicyDefaults,
} from "../apps/controller/src/drivers/sandbox/openshell/driver.ts";

try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (process.argv[2] === "--ceiling") {
    validateSandboxNetworkGrants(input, "/grants");
  } else {
    const installation = asRecord(input);
    const options = requireConfiguration<OpenShellSandboxDriverOptions>(
      { configurationSchema, validateConfiguration },
      installation?.configuration,
    );
    validateOpenShellSandboxNetworkPolicyDefaults(
      options,
      parseSandboxNetworkPolicyDefaults(installation?.sandboxNetworkPolicyDefaults),
    );
  }
} catch (error) {
  process.stderr.write(
    error instanceof ConfigurationValidationError
      ? `${JSON.stringify(error.error)}\n`
      : "Sandbox network policy validation failed.\n",
  );
  process.exitCode = 1;
}
