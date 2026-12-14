import type { RepositoryServiceFactory } from "../../drivers/repo/access/backend-contracts.ts";
import type { ServiceConfig } from "../../drivers/repo/access/service-contracts.ts";
import type { TlsMaterial } from "../../drivers/repo/access/internal-contracts.ts";

export interface LoadedConfiguration {
  readonly config: ServiceConfig;
  readonly tls: TlsMaterial;
  readonly factory: RepositoryServiceFactory;
  readonly trustedUpstreamOrigins: ReadonlySet<string>;
  readonly upstreamCa?: Uint8Array;
  close(): void;
}
