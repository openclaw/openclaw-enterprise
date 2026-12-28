import { createPostgresReadinessCheck } from "./postgres-readiness.ts";
import { closeDriverResources } from "./close-resources.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "./installation-config.ts";
import {
  installTokenServiceDriver,
  scheduleTokenServiceMaintenance,
  gatewayStartupSourceDelivery,
} from "./token-service.ts";
import {
  installSelectedSandboxDrivers,
  requireCredentialProxySelection,
} from "./sandbox-drivers.ts";
import {
  CONTROL_PLANE_AUDIT_WRITE_TIMEOUT_MS,
  controlPlaneAuditDatabaseOptions,
  postgresAgentAuditState,
  validateOpenShellAuditPool,
} from "./control-plane-audit.ts";
import type { AuditEventFactory } from "@openclaw-enterprise/audit";
import type { ComputeDriver, ConfigurationDriver } from "@openclaw-enterprise/contracts";
import { NativeIAMDriver, validatePersistedNativeIAMState } from "@openclaw-enterprise/iam";
import {
  createPostgresPool,
  OpenClawController,
  PostgresPlatformState,
  type ScimGroupAllowlist,
} from "@openclaw-enterprise/occ";
import {
  createPostgresAuthAccountProvisioner,
  createPostgresControllerAuth,
  scimGroupBindingOptions,
  type ConfiguredOidcProvider,
  type GoogleSignInConfiguration,
  type OidcSignInConfiguration,
} from "../auth/index.ts";
import { oauthIssuerOperations } from "../connections/oauth-issuer.ts";
import { createDockerDevelopmentComputeDriverFromEnv } from "../drivers/compute/docker/index.ts";
import { createFilesystemDevelopmentConfigurationDriverFromEnv } from "../drivers/configuration/filesystem/index.ts";
import { createFastifyApp } from "../index.ts";
import type { ConsoleTheme } from "../console-theme.ts";
import { createChannelProviders } from "../drivers/channel/index.ts";
import type {
  InstallationRuntimeDrivers,
  ServiceAccountDriverFactory,
} from "./installation-config.ts";
import {
  initializeInstallationPresets,
  backendSummariesFromDefinitions,
} from "./installation-config.ts";
import {
  emitOccLogEvent,
  skippedUserLogFields,
  type LoggingConfiguration,
  type OccLogger,
} from "../logging.ts";
import { resolveApprovedHarness } from "./production-harness.ts";
import type { CompositionDependencies } from "./production.ts";
import type { ControllerWorkspaceFilesAccess } from "../gateway/contracts.ts";
import type { NativeAdminAccessConfig } from "../gateway/native-admin.ts";
import {
  createWorkspaceFilesAccess,
  readWorkspaceFilesApiKey,
  validateWorkspaceFilesApiKeyPath,
} from "./workspace-files.ts";

export interface PostgresDevelopmentConfig {
  readonly consoleTheme?: ConsoleTheme;
  readonly metrics?: import("../metrics/index.ts").OccMetrics;
  readonly mode: "development";
  readonly host: "127.0.0.1" | "::1" | "0.0.0.0";
  readonly databaseUrl: string;
  readonly authSecret: string;
  readonly auditContentSecret?: import("@openclaw-enterprise/audit").AuditContentSecret;
  readonly authBaseURL: string;
  readonly google?: GoogleSignInConfiguration;
  readonly oidc?: OidcSignInConfiguration;
  readonly oidcProviders?: readonly ConfiguredOidcProvider<OidcSignInConfiguration>[];
  readonly scimSource?: string;
  readonly scimBaseURL?: string;
  readonly scimGroupAllowlist?: ScimGroupAllowlist;
  /** OCC_AUTH_PASSWORD_SIGN_IN=recovery-only; requires GitHub, Google or OIDC sign-in. */
  readonly passwordSignIn?: "recovery-only";
  readonly poolMax?: number;
  readonly logger?: OccLogger;
  readonly logging?: LoggingConfiguration;
  readonly observabilityUrl?: string;
  readonly trustedDevelopmentBridgeCidr?: string;
  readonly trustedDevelopmentForwarderCidr?: string;
  readonly workspaceFilesAccess?: ControllerWorkspaceFilesAccess;
  readonly gatewayApiKeyPath?: string;
  readonly privateGatewayRuntimeAudit?: boolean;
  readonly openShellAuditHeaders?: string;
  readonly nativeAdmin?: NativeAdminAccessConfig;
  /** Default: enabled. `false` makes both runtime routes answer 501. */
  readonly agentRuntimeLogsEnabled?: boolean;
  readonly controlPlaneAuditEnabled?: boolean;
  readonly requireDisclosureReceipt?: boolean;
}

export type PostgresDevelopmentRuntimeOptions =
  | InstallationRuntimeDrivers
  | {
      readonly computeDriver?: ComputeDriver;
      readonly configurationDriver?: ConfigurationDriver;
      readonly auditEventFactory?: AuditEventFactory;
    };

export function createDevelopmentDockerComputeDriver(
  environment: NodeJS.ProcessEnv = process.env,
): ComputeDriver {
  return createDockerDevelopmentComputeDriverFromEnv(environment);
}

export async function composePostgresDevelopment(
  config: PostgresDevelopmentConfig,
  options: PostgresDevelopmentRuntimeOptions = {},
  serviceAccountDriverFactory?: ServiceAccountDriverFactory,
  dependencies: CompositionDependencies = {},
) {
  const drivers = "installation" in options ? options : undefined;
  const auditEventFactory = "auditEventFactory" in options ? options.auditEventFactory : undefined;
  const driverId = drivers?.installation.drivers.iam.id ?? "native-iam";
  const serviceAccountSelection = drivers?.installation.drivers.service_account;
  if ((serviceAccountSelection === undefined) !== (serviceAccountDriverFactory === undefined)) {
    throw new Error(
      "The selected ServiceAccount Driver requires API-only PostgreSQL initialization.",
    );
  }

  if (config.google !== undefined && config.nativeAdmin?.enabled === true) {
    throw new Error("Google sign-in does not support native administration.");
  }

  const auditEnabled = config.controlPlaneAuditEnabled !== false;
  const openShellAuditHeaders =
    auditEnabled && config.privateGatewayRuntimeAudit ? config.openShellAuditHeaders : undefined;
  const pool = await createPostgresPool(config.databaseUrl, {
    ...(config.poolMax === undefined ? {} : { max: config.poolMax }),
  });

  // Operation observations remain active even when optional control-plane recording is off.
  const auditPool = await createPostgresPool(config.databaseUrl, {
    ...controlPlaneAuditDatabaseOptions,
    max: 1,
  });
  const close = (database: { close(): Promise<void> }) => closeDriverResources(drivers, database);
  try {
    if (openShellAuditHeaders !== undefined) {
      validateOpenShellAuditPool(pool);
    }
    const state = new PostgresPlatformState(pool, {
      auditPool,
      auditDelivery: {
        report: (health) => config.logger?.warn({ event: "audit.delivery_health", ...health }),
      },
      auditWriteTimeoutMs: CONTROL_PLANE_AUDIT_WRITE_TIMEOUT_MS,
    });
    const persistedInstallation = await state.loadInstallation();
    if (persistedInstallation === undefined) {
      throw new Error("The platform Installation must be bootstrapped before development startup.");
    }
    const installationId = persistedInstallation.id;
    await state.read(({ revisions }) =>
      requireCredentialProxySelection(revisions, drivers?.credentialDeliveryRegistration?.ref),
    );

    const computeDriver = options.computeDriver ?? createDevelopmentDockerComputeDriver();
    if (drivers !== undefined && computeDriver.preflight !== undefined) {
      const result = await computeDriver.preflight();
      if (result !== undefined && config.logger !== undefined) {
        for (const warning of result.warnings) {
          emitOccLogEvent(config.logger, {
            event: "compute.preflight-warning",
            computeDriverId: computeDriver.id,
            ...warning,
          });
        }
      }
    }
    const sandboxDriver = drivers?.sandboxDriver;
    const configurationDriver =
      options.configurationDriver ??
      ("installation" in options
        ? options.configurationDriver
        : createFilesystemDevelopmentConfigurationDriverFromEnv());
    const iamState = await state.loadNativeIAMState(installationId);

    validatePersistedNativeIAMState(iamState);
    const iamDriver =
      drivers === undefined
        ? new NativeIAMDriver(state, { id: driverId, implementation: "native" })
        : drivers.createIAMDriver(state);
    const bootstrapPrincipal = iamState.identities.find(
      (identity) => identity.kind === "principal",
    );
    if (bootstrapPrincipal === undefined || bootstrapPrincipal.kind !== "principal") {
      throw new Error("The configured development administrator is absent from native IAM policy.");
    }
    const principal = await iamDriver.lookupIdentity({
      issuer: bootstrapPrincipal.issuer,
      subject: bootstrapPrincipal.subject,
    });
    if (!principal || principal.kind !== "principal" || principal.id !== bootstrapPrincipal.id) {
      throw new Error("The configured development Principal is absent from persisted IAM policy.");
    }
    const provisionAuthAccount = createPostgresAuthAccountProvisioner({
      state,
      installationId: installationId,
    });

    const loggingLevel = config.logging?.level ?? drivers?.installation.logging.level;
    const controller = OpenClawController.forInstallation(
      persistedInstallation,
      {
        oauthIssuer: oauthIssuerOperations,
        authenticationStateEncryptionSecret: config.authSecret,
        ...installationControllerOptions(drivers),
        ...scimGroupBindingOptions(state, installationId, config),
        credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
        gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(drivers),
        namespaceLifecycleBindings: drivers?.namespaceLifecycleBindings,
        state,
        ...(auditEnabled
          ? { agentAuditState: postgresAgentAuditState(state, config.requireDisclosureReceipt) }
          : {}),
        recordOperations: true,
        defaultPresets: drivers?.defaultPresets ?? [],
        bundledPresetVersions: drivers?.bundledPresetVersions ?? [],
        refreshBundledDefaultPresets: drivers?.installation.presets?.includeDefaults === true,
        ...(loggingLevel === undefined ? {} : { loggingLevel }),
        ...(drivers === undefined ? {} : { backends: drivers.installation.backend }),
      },
      drivers?.repositoryAdmission,
    );
    const ceilingInitialization = await controller.initializeSandboxNetworkPolicyCeiling();
    controller.registerDriver(iamDriver);
    controller.selectDriver("iam", driverId);
    controller.registerDriver(computeDriver);
    controller.selectDriver("compute", computeDriver.id);
    controller.installPlatformDrivers(drivers?.platformDrivers ?? []);
    controller.installChannelDrivers(
      drivers?.channelDrivers ?? createChannelProviders(undefined, { expectProxy: true }),
    );
    if (drivers) {
      installSelectedSandboxDrivers(controller, drivers);
    }
    if (configurationDriver !== undefined) {
      controller.registerDriver(configurationDriver);
      controller.selectDriver("configuration", configurationDriver.id);
    }
    if (drivers?.secretDriver !== undefined) {
      controller.registerDriver(drivers.secretDriver);
      controller.selectDriver("secret", drivers.secretDriver.id);
    }
    const tokenService = await installTokenServiceDriver(
      controller,
      drivers,
      state,
      config.logger === undefined ? undefined : { logger: config.logger },
    );
    controller.installPluginDrivers(drivers?.pluginDrivers ?? []);
    if (drivers?.repositoryPolicy !== undefined) {
      const driver = drivers.repositoryPolicy;
      controller.registerDriver(driver);
      controller.selectDriver("repo", driver.id);
    }
    serviceAccountDriverFactory?.(controller, state);
    await controller.validateBackendConfiguration();
    await controller.applyIAMConfiguration();
    const auth = await createPostgresControllerAuth({
      mode: config.mode,
      installationId,
      secret: config.authSecret,
      baseURL: config.authBaseURL,
      pool,
      state,
      iamDriver,
      defaultUserGroupIds: controller.defaultUserGroupIds,
      bindScimGroup: (unit, groupId) => controller.bindScimGroup(unit, groupId),
      ...(config.google === undefined ? {} : { google: config.google }),
      ...(config.oidc === undefined ? {} : { oidc: config.oidc }),
      ...(config.oidcProviders === undefined ? {} : { oidcProviders: config.oidcProviders }),
      ...(config.scimSource === undefined ? {} : { scimSource: config.scimSource }),
      ...(config.scimBaseURL === undefined ? {} : { scimBaseURL: config.scimBaseURL }),
      ...(config.scimGroupAllowlist === undefined
        ? {}
        : { scimGroupAllowlist: config.scimGroupAllowlist }),
      ...(config.passwordSignIn === undefined ? {} : { passwordSignIn: config.passwordSignIn }),
      ...(config.logger === undefined
        ? {}
        : {
            onWarning: (warning) => emitOccLogEvent(config.logger!, warning),
            onOperationalEvent: (event) => emitOccLogEvent(config.logger!, event),
          }),
      ...(config.metrics === undefined
        ? {}
        : {
            onUnmatchedCallback: (provider) =>
              config.metrics!.observeUnmatchedSignInCallback(provider),
          }),

      agentDomain: config.nativeAdmin?.domain ?? "",
      sessionMode: config.nativeAdmin?.sessionMode ?? "shared-cookie",
      ...(dependencies.passwordHasher === undefined
        ? {}
        : { passwordHasher: dependencies.passwordHasher }),
    });

    if (auth.activationSkipped !== undefined && config.logger !== undefined) {
      emitOccLogEvent(config.logger, {
        event: "authentication.activation-warning",
        reason: "Accounts without a Principal or exactly one password were not enrolled.",
        ...skippedUserLogFields(auth.activationSkipped),
      });
    }
    if (auth.withoutExternalIdentity !== undefined && config.logger !== undefined) {
      // Recovery-only password sign-in: these accounts cannot sign in until an
      // administrator attaches a Google or OIDC identity.
      emitOccLogEvent(config.logger, {
        event: "authentication.password-sign-in-warning",
        code: "EXTERNAL_IDENTITY_MISSING",
        ...skippedUserLogFields(auth.withoutExternalIdentity),
      });
    }
    if (config.logger !== undefined) {
      for (const shadowed of drivers?.shadowedDefaultPresets ?? []) {
        emitOccLogEvent(config.logger, { event: "presets.bundled-default-shadowed", ...shadowed });
      }
    }
    await initializeInstallationPresets(
      controller,
      iamDriver,
      iamState.identities,
      drivers?.defaultPresets ?? [],
      config.logger === undefined
        ? undefined
        : (warning) => emitOccLogEvent(config.logger!, warning),
    );

    let workspaceFilesAccess = config.workspaceFilesAccess;
    if (workspaceFilesAccess === undefined && config.gatewayApiKeyPath !== undefined) {
      const gatewayApiKeyPath = config.gatewayApiKeyPath;
      await validateWorkspaceFilesApiKeyPath(gatewayApiKeyPath);
      workspaceFilesAccess = createWorkspaceFilesAccess(computeDriver, gatewayApiKeyPath);
    }
    if (config.nativeAdmin?.enabled === true && config.gatewayApiKeyPath === undefined) {
      throw new Error("Native admin UI access requires OCC_GATEWAY_API_KEY_PATH.");
    }

    const observabilityUrl = config.observabilityUrl ?? drivers?.installation.observability?.url;
    const app = createFastifyApp({
      ...(config.consoleTheme === undefined ? {} : { consoleTheme: config.consoleTheme }),
      ...(config.metrics === undefined ? {} : { metrics: config.metrics }),
      controller,
      iamDriver,
      computeDriver,
      publicOrigin: config.authBaseURL,
      ...(config.nativeAdmin === undefined ? {} : { nativeAdmin: config.nativeAdmin }),
      agentRuntimeLogs: {
        enabled: config.agentRuntimeLogsEnabled !== false,
        cursorSecret: config.authSecret,
      },
      ...(config.gatewayApiKeyPath !== undefined
        ? { nativeAdminGatewayApiKey: () => readWorkspaceFilesApiKey(config.gatewayApiKeyPath!) }
        : {}),
      ...(configurationDriver === undefined ? {} : { configurationDriver }),
      ...(sandboxDriver === undefined ? {} : { sandboxDriver }),
      resolveHarness: resolveApprovedHarness,
      auditSink: state.auditSink,
      ...(auditEnabled
        ? {
            durableRequestAuditSink: state.auditSink,
            agentAuditCursorSecret: config.authSecret,
            auditContentSecret: config.auditContentSecret ?? config.authSecret,
            ...(config.privateGatewayRuntimeAudit ? { gatewayRuntimeAuditWriter: state } : {}),
            ...(openShellAuditHeaders === undefined
              ? {}
              : { openShellRuntimeAudit: { writer: state, headers: openShellAuditHeaders } }),
          }
        : {}),
      ...(drivers === undefined
        ? {}
        : { backendSummaries: backendSummariesFromDefinitions(drivers.installation.backend) }),
      ...(observabilityUrl === undefined ? {} : { observabilityUrl }),
      auth,
      ...(config.logger === undefined ? {} : { logger: config.logger }),
      provisionAuthAccount,
      ...(auditEventFactory === undefined ? {} : { auditEventFactory }),
      development: {
        enabled: true,
        installationId,
        browserOrigin: config.authBaseURL,
        ...(config.trustedDevelopmentBridgeCidr === undefined
          ? {}
          : {
              trustedCidrs: [
                config.trustedDevelopmentBridgeCidr,
                ...(config.trustedDevelopmentForwarderCidr === undefined
                  ? []
                  : [config.trustedDevelopmentForwarderCidr]),
              ],
            }),
      },
      ...(workspaceFilesAccess === undefined ? {} : { workspaceFilesAccess }),
    });
    if (ceilingInitialization.seedIgnored) {
      app.log.warn(
        "The startup network policy ceiling is seed-only. Use Installation Settings to change the saved ceiling.",
      );
    }
    app.get("/healthz", async () => ({ status: "ok" }));
    const checkDatabaseReadiness = createPostgresReadinessCheck(pool);
    app.get("/readyz", async () => {
      await checkDatabaseReadiness();
      return { status: "ready" };
    });
    const stopTokenMaintenance = tokenService
      ? scheduleTokenServiceMaintenance(app, tokenService, controller, config.logger)
      : undefined;
    app.addHook("onClose", async () => {
      await stopTokenMaintenance?.();
      await close(state);
    });
    return app;
  } catch (error) {
    // Preserve the startup failure after attempting each cleanup.
    await close({
      close: async () => {
        await auditPool?.end();
        await pool.end();
      },
    }).catch(() => undefined);
    throw error;
  }
}
