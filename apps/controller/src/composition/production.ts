import { createPostgresReadinessCheck } from "./postgres-readiness.ts";
import { validateAuthSecret } from "../auth/configuration.ts";
import {
  CONTROL_PLANE_AUDIT_WRITE_TIMEOUT_MS,
  controlPlaneAuditDatabaseOptions,
  postgresAgentAuditState,
  validateOpenShellAuditPool,
} from "./control-plane-audit.ts";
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
import { validatePersistedNativeIAMState } from "@openclaw-enterprise/iam";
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
  type ClientAddressConfiguration,
  type ConfiguredOidcProvider,
  type GoogleSignInConfiguration,
  type OidcSignInConfiguration,
  type PasswordHasher,
  type PasswordSlowLaneFloors,
} from "../auth/index.ts";
import { createFastifyApp } from "../index.ts";
import type { ConsoleTheme } from "../console-theme.ts";
import { createChannelProviders } from "../drivers/channel/index.ts";
import type { GitHubAppIssuerOptions } from "../connections/github-app-issuer.ts";
import { oauthIssuerOperations } from "../connections/oauth-issuer.ts";
import type {
  InstallationRuntimeDrivers,
  ServiceAccountDriverFactory,
} from "./installation-config.ts";
import {
  initializeInstallationPresets,
  backendSummariesFromDefinitions,
} from "./installation-config.ts";
import { emitOccLogEvent, skippedUserLogFields, type OccLogger } from "../logging.ts";
import { resolveApprovedProductionHarness } from "./production-harness.ts";
import type { ControllerWorkspaceFilesAccess } from "../gateway/contracts.ts";
import type { NativeAdminAccessConfig } from "../gateway/native-admin.ts";
import {
  createWorkspaceFilesAccess,
  readWorkspaceFilesApiKey,
  validateWorkspaceFilesApiKeyPath,
} from "./workspace-files.ts";

export interface ProductionConfig {
  readonly consoleTheme?: ConsoleTheme;
  readonly metrics?: import("../metrics/index.ts").OccMetrics;
  readonly mode: "production";
  readonly host: string;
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
  readonly clientAddress?: ClientAddressConfiguration;
  /** Test seam: shortens or observes sign-in pacing; unset in the server (see auth/index.ts). */
  readonly passwordSlowLaneFloors?: PasswordSlowLaneFloors;
  readonly poolMax?: number;
  readonly drivers: InstallationRuntimeDrivers;
  readonly logger?: OccLogger;
  readonly serviceAccountDriverFactory?: ServiceAccountDriverFactory;
  readonly workspaceFilesAccess?: ControllerWorkspaceFilesAccess;
  readonly gatewayApiKeyPath?: string;
  readonly privateGatewayRuntimeAudit?: boolean;
  readonly openShellAuditHeaders?: string;
  readonly nativeAdmin?: NativeAdminAccessConfig;
  /** Default: enabled. `false` makes both runtime routes answer 501. */
  readonly agentRuntimeLogsEnabled?: boolean;
  readonly controlPlaneAuditEnabled?: boolean;
  readonly requireDisclosureReceipt?: boolean;
  /** Receives each composition phase's wall-clock duration, in order, for the startup log. */
  readonly onStartupPhase?: (phase: ProductionStartupPhase, durationMs: number) => void;
}

export type ProductionStartupPhase =
  "database" | "authentication" | "identity" | "computePreflight" | "controller" | "routes";

/**
 * Code-only dependencies, kept out of `ProductionConfig` so that no setting can supply them:
 * api-startup.ts passes none. Tests pass a cheap `passwordHasher`; without one the
 * controller hashes with `scryptPasswordHasher`.
 */
export interface CompositionDependencies {
  readonly passwordHasher?: PasswordHasher;
  readonly githubAppIssuerOptions?: GitHubAppIssuerOptions;
}

export async function composeProduction(
  config: ProductionConfig,
  dependencies: CompositionDependencies = {},
) {
  if (config.mode !== "production") {
    throw new Error("Production OCC composition requires explicit production mode.");
  }
  validateAuthSecret(config.authSecret);
  const {
    installation,
    computeDriver,
    configurationDriver,
    secretDriver,
    sandboxDriver,
    pluginDrivers,
    repositoryPolicy,
    createIAMDriver,
  } = config.drivers;
  if (
    (installation.drivers.service_account === undefined) !==
    (config.serviceAccountDriverFactory === undefined)
  ) {
    throw new Error(
      "The selected ServiceAccount Driver requires API-only PostgreSQL initialization.",
    );
  }

  const driverId = installation.drivers.iam.id;
  if (config.google !== undefined && config.nativeAdmin?.enabled === true) {
    throw new Error("Google sign-in does not support native administration.");
  }

  let phaseStartedAt = performance.now();
  const phaseCompleted = (phase: ProductionStartupPhase) => {
    const now = performance.now();
    config.onStartupPhase?.(phase, Math.round(now - phaseStartedAt));
    phaseStartedAt = now;
  };

  const auditEnabled = config.controlPlaneAuditEnabled === true;
  if (config.drivers.agentWorkload && !auditEnabled) {
    throw new Error("The Agent workload listener requires control-plane auditing.");
  }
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
  const close = (database: { close(): Promise<void> }) =>
    closeDriverResources(config.drivers, database);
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
      throw new Error("The singleton Installation must be bootstrapped before production startup.");
    }

    await state.read(({ revisions }) =>
      requireCredentialProxySelection(
        revisions,
        config.drivers.credentialDeliveryRegistration?.ref,
      ),
    );

    const iamState = await state.loadNativeIAMState(persistedInstallation.id);
    validatePersistedNativeIAMState(iamState);
    phaseCompleted("database");
    const iamDriver = createIAMDriver(state);
    const provisionAuthAccount = createPostgresAuthAccountProvisioner({
      state,
      installationId: persistedInstallation.id,
    });

    const principal = iamState.identities.find((identity) => identity.kind === "principal");
    if (
      principal === undefined ||
      principal.kind !== "principal" ||
      principal.issuer.trim().length === 0 ||
      principal.subject.trim().length === 0
    ) {
      throw new Error("Production startup requires at least one persisted IAM Principal.");
    }

    const resolved = await iamDriver.lookupIdentity({
      issuer: principal.issuer,
      subject: principal.subject,
    });
    if (!resolved || resolved.kind !== "principal" || resolved.id !== principal.id) {
      throw new Error("The persisted IAM Principal cannot be resolved uniquely.");
    }
    phaseCompleted("identity");

    const preflight = computeDriver.preflight;
    if (preflight !== undefined && typeof preflight !== "function") {
      throw new Error("The selected Compute Driver exposes an invalid production preflight.");
    }
    if (
      config.drivers.installation.drivers.compute.package === undefined &&
      preflight === undefined
    ) {
      throw new Error("The bundled Kubernetes Compute Driver requires production preflight.");
    }
    if (preflight !== undefined) {
      const result = await preflight.call(computeDriver);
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

    phaseCompleted("computePreflight");
    const controller = OpenClawController.forInstallation(
      persistedInstallation,
      {
        oauthIssuer: oauthIssuerOperations,
        authenticationStateEncryptionSecret: config.authSecret,
        ...installationControllerOptions(config.drivers),
        ...scimGroupBindingOptions(state, persistedInstallation.id, config),
        credentialSourceDelivery: credentialSourceDeliveryBinding(config.drivers),
        gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(config.drivers),
        namespaceLifecycleBindings: config.drivers.namespaceLifecycleBindings,
        state,
        ...(auditEnabled
          ? { agentAuditState: postgresAgentAuditState(state, config.requireDisclosureReceipt) }
          : {}),
        recordOperations: true,
        backends: installation.backend,
        defaultPresets: config.drivers.defaultPresets ?? [],
        bundledPresetVersions: config.drivers.bundledPresetVersions ?? [],
        refreshBundledDefaultPresets: config.drivers.installation.presets?.includeDefaults === true,
        loggingLevel: config.drivers.installation.logging.level,
      },
      config.drivers.repositoryAdmission,
    );
    const ceilingInitialization = await controller.initializeSandboxNetworkPolicyCeiling();
    controller.registerDriver(iamDriver);
    controller.selectDriver("iam", driverId);
    controller.registerDriver(computeDriver);
    controller.selectDriver("compute", computeDriver.id);
    if (secretDriver) {
      controller.registerDriver(secretDriver);
      controller.selectDriver("secret", secretDriver.id);
    }
    controller.installPlatformDrivers(config.drivers.platformDrivers ?? []);
    controller.installChannelDrivers(
      config.drivers.channelDrivers ?? createChannelProviders(undefined, { expectProxy: true }),
    );
    installSelectedSandboxDrivers(controller, config.drivers);
    const tokenService = await installTokenServiceDriver(controller, config.drivers, state, {
      ...(dependencies.githubAppIssuerOptions === undefined
        ? {}
        : { githubAppIssuerOptions: dependencies.githubAppIssuerOptions }),
      ...(config.logger === undefined ? {} : { logger: config.logger }),
    });
    controller.registerDriver(configurationDriver);
    controller.selectDriver("configuration", configurationDriver.id);
    config.serviceAccountDriverFactory?.(controller, state);
    controller.installPluginDrivers(pluginDrivers ?? []);
    if (repositoryPolicy !== undefined) {
      controller.registerDriver(repositoryPolicy);
      controller.selectDriver("repo", repositoryPolicy.id);
    }
    await controller.validateBackendConfiguration();
    await controller.applyIAMConfiguration();
    const auth = await createPostgresControllerAuth({
      mode: config.mode,
      installationId: persistedInstallation.id,
      secret: config.authSecret,
      baseURL: config.authBaseURL,
      agentDomain: config.nativeAdmin?.domain ?? "",
      sessionMode: config.nativeAdmin?.sessionMode ?? "shared-cookie",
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
        : { onWarning: (warning) => emitOccLogEvent(config.logger!, warning) }),
      ...(config.clientAddress === undefined ? {} : { clientAddress: config.clientAddress }),
      ...(config.passwordSlowLaneFloors === undefined
        ? {}
        : { passwordSlowLaneFloors: config.passwordSlowLaneFloors }),
      ...(dependencies.passwordHasher === undefined
        ? {}
        : { passwordHasher: dependencies.passwordHasher }),
      ...(config.logger === undefined
        ? {}
        : { onOperationalEvent: (event) => emitOccLogEvent(config.logger!, event) }),
      ...(config.metrics === undefined
        ? {}
        : {
            onUnmatchedCallback: (provider) =>
              config.metrics!.observeUnmatchedSignInCallback(provider),
          }),
    });
    if (config.clientAddress === undefined && config.logger !== undefined) {
      // No trusted proxy: every browser behind the ingress shares its address, so failed
      // password sign-ins are limited per email only, and with external sign-in the start
      // step has no per-client limit (callback and result key on browser cookies).
      emitOccLogEvent(config.logger, {
        event: "authentication.sign-in-limit-warning",
        code: "TRUSTED_PROXY_NOT_CONFIGURED",
      });
    }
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
    phaseCompleted("authentication");
    if (config.logger !== undefined) {
      for (const shadowed of config.drivers.shadowedDefaultPresets ?? []) {
        emitOccLogEvent(config.logger, { event: "presets.bundled-default-shadowed", ...shadowed });
      }
    }
    await initializeInstallationPresets(
      controller,
      iamDriver,
      iamState.identities,
      config.drivers.defaultPresets ?? [],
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

    const workloadListener = config.drivers.agentWorkload
      ? await (
          await import("../admission/workload-listener.ts")
        ).createWorkloadListener(
          config.drivers.agentWorkload,
          pool,
          state,
          persistedInstallation.id,
          config.host,
        )
      : undefined;
    phaseCompleted("controller");
    const app = createFastifyApp({
      ...(workloadListener && { workloadListener }),
      ...(config.consoleTheme === undefined ? {} : { consoleTheme: config.consoleTheme }),
      ...(config.metrics === undefined ? {} : { metrics: config.metrics }),
      controller,
      iamDriver,
      computeDriver,
      configurationDriver,
      ...(secretDriver && { secretDriver }),
      publicOrigin: config.authBaseURL,
      ...(config.nativeAdmin === undefined ? {} : { nativeAdmin: config.nativeAdmin }),
      agentRuntimeLogs: {
        enabled: config.agentRuntimeLogsEnabled !== false,
        cursorSecret: config.authSecret,
      },
      ...(config.gatewayApiKeyPath !== undefined
        ? { nativeAdminGatewayApiKey: () => readWorkspaceFilesApiKey(config.gatewayApiKeyPath!) }
        : {}),
      ...(sandboxDriver === undefined ? {} : { sandboxDriver }),
      resolveHarness: resolveApprovedProductionHarness,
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
      backendSummaries: backendSummariesFromDefinitions(installation.backend),
      ...(installation.observability === undefined
        ? {}
        : { observabilityUrl: installation.observability.url }),
      auth,
      ...(config.logger === undefined ? {} : { logger: config.logger }),
      provisionAuthAccount,
      development: {
        enabled: false,
        installationId: persistedInstallation.id,
      },
      ...(config.clientAddress === undefined ? {} : { trustedProxies: config.clientAddress }),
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
    phaseCompleted("routes");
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
