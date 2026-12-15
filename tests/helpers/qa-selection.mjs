import assert from "node:assert/strict";
import tokenServiceAgentLane from "../../scripts/ci/test-suites/openshell-token-service-agent.json" with { type: "json" };

const scenarioPresets = {
  "native-restart": ["Codex"],
  "channel-egress-upgrade": ["Codex"],
  "http-chat": ["OpenClaw", "Codex"],
  "sandbox-github-actions": ["Codex"],
  "namespace-lifecycle": ["OpenClaw"],
  "oidc-agent-chat": ["OpenClaw"],
  "scratch-volume": ["Codex"],
  "openshell-linear-read": ["Codex"],
  "openshell-template-resources": ["Codex"],
  "openshell-optional-plugin-withdrawal": ["OpenClaw"],
  "openshell-token-service-agent": ["OpenClaw"],
  "model-ui": ["OpenClaw"],
  "codex-search-config": ["Codex"],
  "harness-overrides": ["OpenClaw", "Codex"],
  "console-secrets": ["OpenClaw", "Codex"],
  "agent-audit": ["Codex"],
  "git-write": ["Codex"],
  "git-push-denied": ["Codex"],
  slack: ["Codex"],
  "gateway-startup-credentials": ["Codex"],
  "vault-gateway-startup-credentials": ["Codex"],
};

// Include explicit targets without adding them to the default selection.
export const qaSelectors = [
  ...Object.keys(scenarioPresets),
  "platform-driver",
  "platform-driver-openshell",
  "openshift-restricted-v2",
  "scim-staging",
];

// One selection contract serves local execution and hosted credential setup.
// Dependencies (installation, preset, Agent and cleanup) are always included.
export function selectQaMatrix(env = process.env) {
  const installation = env.OCC_TEST_QA_INSTALLATION ?? "all";
  const input = env.OCC_TEST_QA_SCENARIOS ?? "all";
  if (input === "platform-driver" || input === "platform-driver-openshell") {
    assert.equal(installation, "kubernetes");
    assert.equal(env.OCC_TEST_QA_PRESET, "Codex");
    const managed = input === "platform-driver-openshell";
    return {
      platformDriver: true,
      managed,
      installations: [installation],
      presets: ["Codex"],
      scenarios: [input],
      cells: [
        {
          cell: managed ? "kubernetes/Codex/OpenShell" : "kubernetes/Codex",
          installation,
          preset: "Codex",
          scenarios: [input],
          unselected: [],
          notApplicable: [],
        },
      ],
      exclusions: [],
      scope: "partial:selected",
      requiredEnv: [
        "OCC_TEST_DATABASE_URL",
        "OCC_TEST_KUBERNETES_KUBECONFIG",
        "OCC_TEST_KUBERNETES_CONTEXT",
        "OCC_TEST_KUBERNETES_GATEWAY_IMAGE",
        "OCC_TEST_KUBERNETES_AGENT_IMAGE",
        "OCC_TEST_GATEWAY_CA_CERT_PATH",
        "OCC_TEST_GATEWAY_CA_KEY_PATH",
        "OPENAI_API_KEY",
        "OCC_TEST_OPENAI_MODEL",
        ...(managed
          ? [
              "OCC_TEST_OPENSHELL_GATEWAY_IMAGE",
              "OCC_TEST_OPENSHELL_SUPERVISOR_IMAGE",
              "OCC_TEST_OPENSHELL_SANDBOX_IMAGE",
              "OCC_TEST_OPENSHELL_HELM",
              "OCC_TEST_OPENSHELL_HELM_CHART",
              "OCC_TEST_OPENSHELL_MODEL_BASE_URL",
            ]
          : [
              "OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS",
              "OCC_TEST_KUBERNETES_CODEX_SECCOMP_PROFILE",
            ]),
      ],
    };
  }
  if (input === "openshift-restricted-v2") {
    assert.equal(installation, "openshift", "select the disposable OpenShift target explicitly");
    const preset = env.OCC_TEST_QA_PRESET;
    assert.ok(preset === "OpenClaw" || preset === "Codex", "select the installed preset");
    return {
      openshiftAdmission: true,
      installations: [installation],
      presets: [preset],
      scenarios: [input],
      cells: [
        {
          cell: `openshift/${preset}`,
          installation,
          preset,
          scenarios: [input],
          unselected: [],
          notApplicable: [],
        },
      ],
      scope: "partial:selected",
      exclusions: ["Other Security Context Constraints and Sandbox-owned workloads"],
      requiredEnv: [
        "OCC_TEST_QA_OPENSHIFT_DISPOSABLE",
        "OCC_TEST_QA_OPENSHIFT_ORIGIN",
        "OCC_TEST_QA_OPENSHIFT_INSTALLATION",
        "OCC_TEST_QA_OPENSHIFT_NAMESPACE",
        "OCC_TEST_QA_OPENSHIFT_SERVICE_KEY_FILE",
        "OCC_TEST_KUBERNETES_KUBECONFIG",
        "OCC_TEST_KUBERNETES_CONTEXT",
        "OCC_TEST_QA_OPENAI_KEY_FILE",
        preset === "OpenClaw" ? "OCC_TEST_QA_OPENAI_MODEL" : "OCC_TEST_QA_CODEX_MODEL",
      ],
    };
  }
  // This target already exists. Never include it in "all" or provision Agent fixtures on it.
  if (input === "scim-staging") {
    assert.equal(installation, "staging", "scim-staging requires an explicit staging target");
    assert.ok(!env.OCC_TEST_QA_PRESET, "scim-staging does not use an Agent preset");
    return {
      scimStaging: true,
      installations: [installation],
      presets: [],
      scenarios: [input],
      cells: [
        {
          cell: "staging/controller",
          installation,
          scenarios: [input],
          unselected: [],
          notApplicable: Object.keys(scenarioPresets),
        },
      ],
      scope: "partial:selected",
      exclusions: ["IdP delivery and signed sign-in require separate provider receipts"],
      requiredEnv: [
        "OCC_TEST_QA_SCIM_DISPOSABLE",
        "OCC_TEST_QA_SCIM_ORIGIN",
        "OCC_TEST_QA_SCIM_INSTALLATION_ID",
        "OCC_TEST_QA_SCIM_SOURCE",
        "OCC_TEST_QA_SCIM_PROVIDER_ID",
        "OCC_TEST_QA_SCIM_ADMIN_EMAIL",
        "OCC_TEST_QA_SCIM_ADMIN_PASSWORD_FILE",
      ],
    };
  }
  assert.ok(
    ["all", "compose", "kubernetes"].includes(installation),
    "invalid QA installation selection",
  );
  const preset = env.OCC_TEST_QA_PRESET ?? "all";
  assert.ok(["all", "OpenClaw", "Codex"].includes(preset), "invalid QA preset selection");
  const allScenarios = Object.keys(scenarioPresets);
  const defaultScenarios = allScenarios.filter(
    (name) =>
      ![
        "vault-gateway-startup-credentials",
        "native-restart",
        "channel-egress-upgrade",
        "namespace-lifecycle",
        "oidc-agent-chat",
        "scratch-volume",
        "openshell-linear-read",
        "openshell-template-resources",
        "openshell-optional-plugin-withdrawal",
        "openshell-token-service-agent",
        "sandbox-github-actions",
        "codex-search-config",
        "harness-overrides",
      ].includes(name),
  );
  const scenarios =
    input === "all" ? defaultScenarios : input.split(",").map((name) => name.trim());
  assert.ok(
    scenarios.length > 0 && scenarios.every((name) => allScenarios.includes(name)),
    "invalid QA scenario selection",
  );
  assert.equal(new Set(scenarios).size, scenarios.length, "duplicate QA scenario selection");
  assert.ok(
    !(
      scenarios.includes("gateway-startup-credentials") &&
      scenarios.includes("vault-gateway-startup-credentials")
    ),
    "Standard and Vault Gateway credentials require separate installations",
  );
  const channelUpgrade = scenarios.includes("channel-egress-upgrade");
  if (channelUpgrade) {
    assert.equal(scenarios.length, 1, "channel-egress-upgrade requires an exclusive QA selection");
    assert.equal(installation, "kubernetes", "channel-egress-upgrade requires Kubernetes");
    assert.equal(preset, "Codex", "channel-egress-upgrade requires Codex");
  }
  const nativeRestart = scenarios.includes("native-restart");
  if (nativeRestart) {
    assert.equal(scenarios.length, 1, "native-restart requires an exclusive QA selection");
    assert.equal(installation, "kubernetes", "native-restart requires Kubernetes");
    assert.equal(preset, "Codex", "native-restart requires the Codex preset");
  }
  const oidcAgentChat = scenarios.includes("oidc-agent-chat");
  if (oidcAgentChat) {
    assert.equal(scenarios.length, 1, "oidc-agent-chat requires an exclusive QA selection");
    assert.equal(installation, "kubernetes", "oidc-agent-chat requires Kubernetes");
    assert.equal(preset, "OpenClaw", "oidc-agent-chat requires the OpenClaw preset");
  }
  const sandboxGithubActions = scenarios.includes("sandbox-github-actions");
  if (sandboxGithubActions) {
    assert.equal(scenarios.length, 1, "sandbox-github-actions requires an exclusive selection");
    assert.equal(installation, "kubernetes", "sandbox-github-actions requires Kubernetes");
    assert.equal(preset, "Codex", "sandbox-github-actions requires dedicated Codex");
  }
  const tokenServiceAgent = scenarios.includes("openshell-token-service-agent");
  if (tokenServiceAgent) {
    assert.equal(
      scenarios.length,
      1,
      "OpenShell TokenService Agent requires an exclusive selection",
    );
    assert.equal(installation, "kubernetes", "OpenShell TokenService Agent requires Kubernetes");
    assert.equal(preset, "OpenClaw", "OpenShell TokenService Agent requires Dedicated OpenClaw");
  }
  const codexSearchConfig = scenarios.includes("codex-search-config");
  if (codexSearchConfig) {
    assert.equal(scenarios.length, 1, "codex-search-config requires an exclusive QA selection");
  }
  const presets = preset === "all" ? ["OpenClaw", "Codex"] : [preset];
  const installations = installation === "all" ? ["compose", "kubernetes"] : [installation];
  const applies = (scenario, installation, preset) =>
    scenarioPresets[scenario].includes(preset) &&
    (scenario !== "agent-audit" || installation === "compose") &&
    (!["gateway-startup-credentials", "vault-gateway-startup-credentials"].includes(scenario) ||
      installation === "kubernetes");
  for (const name of scenarios) {
    assert.ok(
      input === "all" ||
        installations.some((installation) =>
          presets.some((preset) => applies(name, installation, preset)),
        ),
      `${name} is not applicable to selected QA installations and presets`,
    );
  }
  const cells = installations.flatMap((value) =>
    presets.map((name) => ({
      cell: `${value}/${name}`,
      installation: value,
      preset: name,
      scenarios: scenarios.filter(
        (scenario) =>
          ![
            "native-restart",
            "channel-egress-upgrade",
            "openshell-template-resources",
            "namespace-lifecycle",
            "scratch-volume",
            "openshell-linear-read",
            "harness-overrides",
            "oidc-agent-chat",
            "openshell-optional-plugin-withdrawal",
            "openshell-token-service-agent",
            "sandbox-github-actions",
          ].includes(scenario) && applies(scenario, value, name),
      ),
      unselected: allScenarios.filter(
        (scenario) =>
          ![
            "native-restart",
            "channel-egress-upgrade",
            "openshell-template-resources",
            "namespace-lifecycle",
            "scratch-volume",
            "openshell-linear-read",
            "harness-overrides",
            "oidc-agent-chat",
            "openshell-optional-plugin-withdrawal",
            "openshell-token-service-agent",
            "sandbox-github-actions",
          ].includes(scenario) &&
          applies(scenario, value, name) &&
          !scenarios.includes(scenario),
      ),
      notApplicable: allScenarios.filter(
        (scenario) =>
          ![
            "native-restart",
            "channel-egress-upgrade",
            "openshell-template-resources",
            "namespace-lifecycle",
            "scratch-volume",
            "openshell-linear-read",
            "harness-overrides",
            "oidc-agent-chat",
            "openshell-optional-plugin-withdrawal",
            "openshell-token-service-agent",
            "sandbox-github-actions",
          ].includes(scenario) && !applies(scenario, value, name),
      ),
    })),
  );
  const exclusions = [];
  if (env.OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES === "0") {
    // These scenarios start native Codex threads with a generated permission profile.
    // Console Secret operations on the same preset do not start a model turn.
    const needsProfile = new Set(["git-write", "git-push-denied", "slack"]);
    for (const cell of cells.filter((cell) => cell.preset === "Codex")) {
      const excluded = cell.scenarios.filter((scenario) => needsProfile.has(scenario));
      if (excluded.length > 0) {
        exclusions.push(
          `${cell.cell}: ${excluded.join(", ")} require a custom Codex permission profile that the CI account cannot select`,
        );
        cell.scenarios = cell.scenarios.filter((scenario) => !needsProfile.has(scenario));
      }
    }
  }
  const activePresets = presets.filter((name) =>
    cells.some((cell) => cell.preset === name && cell.scenarios.length > 0),
  );
  const activeScenarios = [...new Set(cells.flatMap((cell) => cell.scenarios))];
  const repository = activeScenarios.some((name) => name.startsWith("git-"));
  const requiredEnv = [];
  if (sandboxGithubActions) {
    requiredEnv.push("OCC_TEST_SANDBOX_ACTIONS_INPUT_FILE");
  }
  if (tokenServiceAgent) {
    requiredEnv.push(...tokenServiceAgentLane.requiredEnv);
  }
  if (channelUpgrade) {
    requiredEnv.push(
      "OCC_TEST_KUBERNETES_KUBECONFIG",
      "OCC_TEST_KUBERNETES_CONTEXT",
      "OCC_TEST_PRODUCTION_CONTROLLER_IMAGE",
      "OCC_TEST_KUBERNETES_GATEWAY_IMAGE",
      "OCC_TEST_KUBERNETES_AGENT_IMAGE",
      "OCC_TEST_KUBERNETES_CODEX_SECCOMP_PROFILE",
      "OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS",
      "OPENAI_API_KEY",
      "OCC_TEST_CHANNEL_EGRESS_SOURCE_CONTROLLER_IMAGE",
      "OCC_TEST_CHANNEL_EGRESS_SOURCE_CHART",
      "OCC_TEST_CHANNEL_EGRESS_NEXT_CONTROLLER_IMAGE",
      "SLACK_APP_TOKEN",
      "SLACK_BOT_TOKEN",
      "OCC_TEST_SLACK_SENDER_BOT_TOKEN",
      "OCC_TEST_SLACK_CHANNEL_ID",
    );
  }
  if (nativeRestart) {
    requiredEnv.push(
      "OCC_TEST_KUBERNETES_KUBECONFIG",
      "OCC_TEST_KUBERNETES_CONTEXT",
      "OCC_TEST_PRODUCTION_CONTROLLER_IMAGE",
      "OCC_TEST_KUBERNETES_GATEWAY_IMAGE",
      "OCC_TEST_KUBERNETES_AGENT_IMAGE",
      "OCC_TEST_DATABASE_URL",
      "OPENCLAW_ENTERPRISE_CI_STATE",
      "OPENCLAW_ENTERPRISE_CI_PREFIX",
      "OPENAI_API_KEY",
      "OCC_TEST_OPENAI_MODEL",
      "OCC_TEST_GATEWAY_CA_CERT_PATH",
      "OCC_TEST_GATEWAY_CA_KEY_PATH",
    );
  }
  for (const name of activePresets) {
    const selectedScenarios = cells
      .filter((cell) => cell.preset === name)
      .flatMap((cell) => cell.scenarios);
    if (
      name === "OpenClaw" ||
      selectedScenarios.some((scenario) => ["http-chat", "codex-search-config"].includes(scenario))
    ) {
      if (!requiredEnv.includes("OCC_TEST_QA_OPENAI_KEY_FILE")) {
        requiredEnv.push("OCC_TEST_QA_OPENAI_KEY_FILE");
      }
    }
    if (
      name === "Codex" &&
      selectedScenarios.some((scenario) => !["http-chat", "codex-search-config"].includes(scenario))
    ) {
      requiredEnv.push("OCC_TEST_QA_CODEX_TOKEN_FILE");
    }
  }
  if (oidcAgentChat) {
    requiredEnv.push(
      "OPENCLAW_ENTERPRISE_CI_STATE",
      "OCC_TEST_KUBERNETES_KUBECONFIG",
      "OCC_TEST_KUBERNETES_CONTEXT",
      "OCC_TEST_PRODUCTION_CONTROLLER_IMAGE",
      "OCC_TEST_KUBERNETES_GATEWAY_IMAGE",
      "OCC_TEST_KUBERNETES_AGENT_IMAGE",
      "OPENAI_API_KEY",
      "OCC_TEST_OPENAI_MODEL",
      "OCC_TEST_GATEWAY_CA_CERT_PATH",
      "OCC_TEST_GATEWAY_CA_KEY_PATH",
      "OCC_TEST_KEYCLOAK_ISSUER",
      "OCC_TEST_KEYCLOAK_SECRETS_FILE",
      "OCC_TEST_KEYCLOAK_CA_CERT",
      "OCC_TEST_KEYCLOAK_CONTAINER",
      "NODE_EXTRA_CA_CERTS",
    );
  }
  if (codexSearchConfig) {
    if (env.OCC_TEST_QA_MODEL_API_KEY !== undefined) {
      requiredEnv.splice(
        requiredEnv.indexOf("OCC_TEST_QA_OPENAI_KEY_FILE"),
        1,
        "OCC_TEST_QA_MODEL_API_KEY",
      );
    }
    requiredEnv.push("OCC_TEST_QA_CODEX_MODEL_BASE_URL");
  }
  const templateResources = scenarios.includes("openshell-template-resources");
  if (templateResources) {
    assert.equal(
      installation,
      "kubernetes",
      "Template resources require explicit Kubernetes selection",
    );
    requiredEnv.push("OCC_TEST_OPENSHELL_RESOURCES_INPUT_FILE");
  }
  const namespaceLifecycle = scenarios.includes("namespace-lifecycle");
  const scratchVolume = scenarios.includes("scratch-volume");
  const linearRead = scenarios.includes("openshell-linear-read");
  const optionalPluginWithdrawal = scenarios.includes("openshell-optional-plugin-withdrawal");
  if (optionalPluginWithdrawal) {
    assert.equal(
      scenarios.length,
      1,
      "Optional Plugin withdrawal requires an exclusive QA selection",
    );
    assert.equal(installation, "kubernetes", "Optional Plugin withdrawal requires Kubernetes");
    assert.equal(preset, "OpenClaw", "Optional Plugin withdrawal requires Dedicated OpenClaw");
    assert.equal(
      env.OCC_TEST_OPENSHELL_HARNESS,
      "openclaw",
      "Optional Plugin withdrawal requires the OpenClaw fixture selection",
    );
    requiredEnv.push(
      "OPENAI_API_KEY",
      "OCC_TEST_OPENAI_MODEL",
      "OCC_TEST_OPENSHELL_HARNESS",
      "OCC_TEST_OPENSHELL_K3D_REAL",
      "OCC_TEST_DATABASE_URL",
      "OCC_TEST_KUBERNETES_KUBECONFIG",
      "OCC_TEST_KUBERNETES_CONTEXT",
      "OCC_TEST_KUBERNETES_GATEWAY_IMAGE",
      "OCC_TEST_KUBERNETES_AGENT_IMAGE",
      "OCC_TEST_OPENSHELL_GATEWAY_IMAGE",
      "OCC_TEST_OPENSHELL_SANDBOX_IMAGE",
      "OCC_TEST_OPENSHELL_SUPERVISOR_IMAGE",
      "OCC_TEST_OPENSHELL_HELM",
      "OCC_TEST_OPENSHELL_HELM_CHART",
      "OCC_TEST_GATEWAY_CA_CERT_PATH",
      "OCC_TEST_GATEWAY_CA_KEY_PATH",
    );
  }
  const harnessOverrides = scenarios.includes("harness-overrides");
  if (harnessOverrides) {
    assert.notEqual(
      installation,
      "compose",
      "Harness override proof requires Kubernetes with OpenShell",
    );
    requiredEnv.push(
      "OCC_TEST_QA_HARNESS_ENDPOINT_A",
      "OCC_TEST_QA_HARNESS_ENDPOINT_B",
      "OCC_TEST_QA_HARNESS_KEY_FILE_A",
      "OCC_TEST_QA_HARNESS_KEY_FILE_B",
      "OCC_TEST_QA_HARNESS_MODEL",
    );
  }
  assert.ok(
    exclusions.length === 0 ||
      activeScenarios.length > 0 ||
      nativeRestart ||
      channelUpgrade ||
      namespaceLifecycle ||
      scratchVolume ||
      linearRead ||
      harnessOverrides ||
      optionalPluginWithdrawal,
    "All selected QA scenarios require a custom Codex permission profile",
  );
  if (linearRead) {
    assert.notEqual(installation, "compose", "OpenShell Linear reads require Kubernetes setup");
    if (!requiredEnv.includes("OCC_TEST_QA_CODEX_TOKEN_FILE")) {
      requiredEnv.push("OCC_TEST_QA_CODEX_TOKEN_FILE");
    }
    requiredEnv.push(
      "OCC_TEST_QA_CODEX_MODEL",
      "OCC_TEST_CODEX_LINEAR_PROMPT",
      "OCC_TEST_CODEX_LINEAR_TOOL_NAME",
      "OCC_TEST_CODEX_LINEAR_RESULT_EXPECT",
    );
  }
  if (namespaceLifecycle) {
    assert.notEqual(installation, "compose", "This OpenShell scenario requires Kubernetes");
    for (const key of ["OCC_TEST_QA_OPENAI_KEY_FILE", "OCC_TEST_QA_OPENAI_MODEL"]) {
      if (!requiredEnv.includes(key)) {
        requiredEnv.push(key);
      }
    }
  }
  if (scratchVolume) {
    assert.notEqual(
      installation,
      "compose",
      "Scratch volume proof requires Kubernetes with OpenShell",
    );
    for (const key of ["OCC_TEST_QA_OPENAI_KEY_FILE", "OCC_TEST_QA_OPENAI_MODEL"]) {
      if (!requiredEnv.includes(key)) {
        requiredEnv.push(key);
      }
    }
  }
  if (namespaceLifecycle || scratchVolume) {
    requiredEnv.push("OCC_TEST_QA_SANDBOX_ENV");
  }
  if (repository) {
    requiredEnv.push("OCC_TEST_QA_REPOSITORY_AUTHORIZED", "OCC_TEST_QA_REPOSITORY_INPUT_DIRECTORY");
    if (env.QA_REPOSITORY_FIXTURE === "isolated") {
      requiredEnv.push("OCC_TEST_QA_GITHUB_OBSERVER_APP_INPUT_DIRECTORY");
    } else if (env.OCC_TEST_QA_GITHUB_OBSERVER_BINARY) {
      requiredEnv.push("OCC_TEST_QA_GITHUB_OBSERVER_BINARY");
    } else if (env.OCC_TEST_QA_GITHUB_OBSERVER_APP_INPUT_DIRECTORY) {
      requiredEnv.push("OCC_TEST_QA_GITHUB_OBSERVER_APP_INPUT_DIRECTORY");
    } else {
      requiredEnv.push("OCC_TEST_QA_GITHUB_OBSERVER_TOKEN_FILE");
    }
  }
  if (activeScenarios.includes("slack")) {
    requiredEnv.push(
      "OCC_TEST_QA_SLACK_APP_TOKEN_FILE",
      "OCC_TEST_QA_SLACK_BOT_TOKEN_FILE",
      "OCC_TEST_QA_SLACK_SENDER_TOKEN_FILE",
      "OCC_TEST_QA_SLACK_CHANNEL_ID",
    );
  }
  return {
    installations,
    exclusions,
    namespaceLifecycle,
    oidcAgentChat,
    scratchVolume,
    linearRead,
    harnessOverrides,
    nativeRestart,
    channelUpgrade,
    presets,
    optionalPluginWithdrawal,
    tokenServiceAgent,
    sandboxGithubActions,
    templateResources,
    cells,
    scenarios,
    requiredEnv,
    repository,
    browser: activeScenarios.some((name) => ["model-ui", "console-secrets"].includes(name)),
    scope:
      exclusions.length === 0 &&
      installation === "all" &&
      preset === "all" &&
      scenarios.length === defaultScenarios.length &&
      defaultScenarios.every((name) => scenarios.includes(name))
        ? "full"
        : "partial:selected",
  };
}

export function validateQaInputs(selection, env = process.env) {
  for (const name of selection.requiredEnv) {
    assert.ok(env[name]?.trim(), `${name} is required for the selected QA scenarios`);
  }
  if (selection.openshiftAdmission) {
    assert.equal(
      env.OCC_TEST_QA_OPENSHIFT_DISPOSABLE,
      "1",
      "confirm a disposable OpenShift Installation",
    );
    assert.ok(
      env.OCC_TEST_QA_MODEL_API_KEY === undefined,
      "Unset OCC_TEST_QA_MODEL_API_KEY for OpenShift QA; use OCC_TEST_QA_OPENAI_KEY_FILE.",
    );
  }
  if (selection.scimStaging) {
    assert.ok(env.OCC_TEST_QA_SCIM_DISPOSABLE === "1", "confirm a disposable SCIM Installation");
    const origin = env.OCC_TEST_QA_SCIM_ORIGIN;
    const url = URL.parse(origin);
    assert.ok(
      url?.protocol === "https:" &&
        url.origin === origin &&
        env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
      "SCIM QA requires an exact HTTPS origin and certificate verification",
    );
  }
  if (selection.repository) {
    assert.equal(
      env.OCC_TEST_QA_REPOSITORY_AUTHORIZED,
      "1",
      "QA repository writes require explicit authorization",
    );
  }
}
