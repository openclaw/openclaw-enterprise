import { appModule } from "./runtime.ts";

type AppModules = {
  "drivers/repo/github/access/client/operator": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/github/access/client/operator.ts"),
    "callControl"
  >;
  "composition/repository-credentials/service": Pick<
    typeof import("../../../apps/controller/src/composition/repository-credentials/service.ts"),
    "runService"
  >;
  "drivers/repo/github/access/client/config": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/github/access/client/config.ts"),
    "writeClientConfiguration"
  >;
  "drivers/repo/github/access/warm-registry-factory": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/github/access/warm-registry-factory.ts"),
    "createPreparedGitHubRegistryFactory"
  >;
  "drivers/repo/github/access/registry": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/github/access/registry.ts"),
    "resolveGitHubRepositoryBinding" | "validateGitHubRepositoryRegistry"
  >;
  "composition/repository-credentials/registry": Pick<
    typeof import("../../../apps/controller/src/composition/repository-credentials/registry.ts"),
    "loadGitHubRepositoryRegistry"
  >;
  "drivers/repo/access/server": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/access/server.ts"),
    "startListeners"
  >;
  "drivers/repo/access/clock": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/access/clock.ts"),
    "createSystemClock"
  >;
  "drivers/repo/access/service": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/access/service.ts"),
    "createCredentialService"
  >;
  "drivers/repo/access/session-construction": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/access/session-construction.ts"),
    "preparedSessionConstructor"
  >;
  "drivers/repo/access/owned-session": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/access/owned-session.ts"),
    "ownedSessionConstructor"
  >;
  "drivers/repo/access/configuration": Pick<
    typeof import("../../../apps/controller/src/drivers/repo/access/configuration.ts"),
    "validateServiceConfig"
  >;
};

export async function appFunction<
  Path extends keyof AppModules,
  Name extends keyof AppModules[Path],
>(path: Path, name: Name): Promise<AppModules[Path][Name]> {
  const module = await appModule(path);
  const entry: unknown =
    module !== null && typeof module === "object" ? Reflect.get(module, name) : undefined;
  if (typeof entry !== "function") {
    throw new TypeError(`Credential fixture export is unavailable: ${path}.${String(name)}`);
  }
  // runtime.ts selects either this source module or its emitted JavaScript.
  return entry as AppModules[Path][Name];
}
