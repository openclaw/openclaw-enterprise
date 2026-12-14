import { pathToFileURL } from "node:url";
import type { SafeConfigurationSummary } from "../../drivers/repo/access/service-contracts.ts";
import { loadConfiguration, preparedAuthority, RetiredGitHubAuthorityError } from "./config.ts";
import { createSystemClock } from "../../drivers/repo/access/clock.ts";

export async function checkConfiguration(path: string): Promise<SafeConfigurationSummary> {
  const loaded = await loadConfiguration(path, createSystemClock());
  try {
    return Object.freeze({
      valid: true,
      gatewayOrigin: loaded.config.gateway.publicOrigin,
      profiles: loaded.config.sessionPolicy.allowedProfiles,
      maximumDurationSeconds: loaded.config.sessionPolicy.maximumDurationSeconds,
      authority: preparedAuthority,
    });
  } finally {
    loaded.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes("--development-authority")) {
    process.stderr.write(new RetiredGitHubAuthorityError("github-token").message + "\n");
    process.exitCode = 1;
  } else if (args.length !== 2 || args[0] !== "--check-config") {
    process.stderr.write("usage: check-config --check-config FILE\n");
    process.exitCode = 2;
  } else {
    try {
      process.stdout.write(`${JSON.stringify(await checkConfiguration(args[1]!))}\n`);
    } catch (error) {
      process.stderr.write(
        error instanceof RetiredGitHubAuthorityError
          ? `${error.message}\n`
          : "invalid-configuration\n",
      );
      process.exitCode = 1;
    }
  }
}
