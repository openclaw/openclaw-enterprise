const catalog = {
  group: "Pages/Model providers",
  path: "/console/model-providers",
  oauthCatalog: "model-providers",
} as const;

const engineering = "ns_00000000-0000-4000-8000-000000000001";
const research = "ns_00000000-0000-4000-8000-000000000002";
const availableProviders = `/namespaces/${engineering}/model-providers`;
const forbidden = { status: 403, code: "FORBIDDEN" };
// A member can create Agents in Engineering, but can only read Research.
const creator = {
  ...catalog,
  path: `${catalog.path}?namespace=${engineering}`,
  observabilityDenied: true,
  namespaceDeleteDenied: true,
  rules: [
    { path: "/model-providers", ...forbidden },
    { path: "/connection-templates", ...forbidden },
    {
      path: `/namespaces/${research}/permissions`,
      data: {
        publishPlugins: false,
        delete: false,
        agents: { create: false },
        installation: { administer: false },
      },
    },
    { path: `/namespaces/${research}/model-providers`, ...forbidden },
  ],
} as const;

export const modelProviderScenarios = {
  modelProviders: {
    ...catalog,
    name: "Administrator",
    description:
      "An administrator manages Installation providers that use API keys, OAuth accounts, JWT Bearer or Google workload identity.",
    steps: [
      "Edit Vertex AI. Check that the OAuth, JWT Bearer and Google workload identity templates approve the same Chat Completions POST. Cancel.",
      "Edit Research inference. Select Research sign-in too. Save and reopen. Both templates should be checked.",
      "Clear both templates and try to save. Choose at least one matching template or cancel.",
      "Edit Team gateway. Check the private IPv4 address and port 8443 in the POST request. Chat Completions supports OpenClaw. Cancel.",
      "Edit Research inference. Change the API format to Chat Completions. Check the request path and the warning for Codex. The previous template no longer matches.",
      "Cancel and choose Add model provider. Enter a name and use https://models.example.com/team/ai/ as the base URL. Check that the preview and Create connection template both show POST /team/ai/responses.",
      "Check the separate GET /team/ai/models preview. Save the template and choose Specific models. Add two model IDs and select a default.",
      "Turn credential filtering off to remove the GET preview, then turn it on, save and reopen the provider.",
      "Cancel the edit. Open Add model provider → Presets. Choose Google Vertex AI and apply the preset for demo-project in global. Check the Chat Completions POST and the starter model without discovery. Reopen Presets, change the location to us-central1 and reapply. Check the regional host and path. Cancel.",
    ],
  },
  modelProvidersCreator: {
    ...creator,
    name: "Agent creator",
    description: "A member browses the providers and models available to Agents in Engineering.",
    steps: [
      "Research inference offers all discovered models. Team gateway lists specific models filtered by credential. The member cannot add or edit providers.",
      "Switch to Research. Confirm that the Engineering models disappear. Switch back to Engineering to see the catalog again.",
    ],
  },
  modelProvidersEmpty: {
    ...catalog,
    name: "Administrator with no providers",
    oauthCatalog: "empty",
    description: "Add the first provider and its template.",
  },
  modelProvidersLoading: {
    ...catalog,
    name: "Administrator loading",
    rules: [{ path: "/model-providers", hold: true }],
    description: "The Installation catalog is loading.",
  },
  modelProvidersUnavailable: {
    ...catalog,
    name: "Administrator load failed",
    rules: [{ path: "/model-providers", status: 503, code: "DEPENDENCY_UNAVAILABLE", once: true }],
    description: "The first catalog read fails. Reload the provider list to see the providers.",
  },
  modelProvidersCreatorEmpty: {
    ...creator,
    name: "Agent creator with no providers",
    oauthCatalog: "empty",
    description: "No saved providers are available. The page offers no administrator actions.",
  },
  modelProvidersCreatorLoading: {
    ...creator,
    name: "Agent creator loading",
    rules: [...creator.rules, { path: availableProviders, hold: true }],
    description: "The member is waiting for the list of providers in Engineering.",
  },
  modelProvidersCreatorUnavailable: {
    ...creator,
    name: "Agent creator load failed",
    rules: [
      ...creator.rules,
      { path: availableProviders, status: 503, code: "DEPENDENCY_UNAVAILABLE", once: true },
    ],
    description:
      "Retry the failed Namespace request. Check that the providers appear without editing controls.",
  },
  modelProvidersDenied: {
    ...creator,
    path: `${catalog.path}?namespace=${research}`,
    name: "Access denied",
    description:
      "A member opens a direct link for Research without permission to create Agents there. Switch to Engineering to browse available providers.",
  },
} as const;
