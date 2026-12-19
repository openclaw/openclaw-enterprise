import { click } from "../create-agent-form-data.mts";
import type { StoryAction } from "../../story-action.mts";

const editGoogle = { selector: '[aria-label="Edit Google OAuth"]', click: true } as const;
const editMcp = { selector: '[aria-label="Edit Support MCP"]', click: true } as const;
const registerApp = [
  click("Register client"),
  { selector: "#credential-client-kind", value: "github-app" },
];
const manageApp: StoryAction[] = [
  { selector: 'button[aria-label="Manage repositories for Release automation"]', click: true },
];
const openTemplate = [click("Create connection template")];
const discoverMcp = [
  ...openTemplate,
  { selector: "#connection-template-oauth-setup", value: "mcp_discovery" },
  { selector: "#connection-template-server", value: "https://mcp.example.com/mcp" },
  click("Discover OAuth settings"),
];
export const connectionTemplateScenarios = {
  credentialsRegisterJwtBearer: {
    group: "Pages/Credentials",
    name: "Register a JWT Bearer signing client",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "model-providers",
    description: "Approve a signing identity and key for a saved JWT Bearer template.",
    steps: [
      "Choose Register client on Vertex signing account. Review the template version, token URL, scopes and API destinations.",
      "Enter a name and issuer. Select an inert .pem file, never a real private key. Register and check the Credential clients page.",
    ],
    gap: "Simulated storage. No private key validation or token exchange.",
  },
  credentialsJwtBearer: {
    group: "Pages/Credentials",
    name: "OAuth JWT Bearer",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "empty",
    actions: [...openTemplate, { selector: "#connection-template-grant", value: "jwt_bearer" }],
    description:
      "Configure a service account without a browser callback or an issuer-specific profile.",
    steps: [
      "Choose Use Google service account settings. Check that Token URL and Audience match, Subject is omitted and scopes go in the JWT.",
      "A Namespace template can serve a Plugin or a direct API credential. For direct use, select methods for every destination. An empty method list permits only Plugin-declared HTTP requests.",
      "For Vertex AI, choose Installation-wide, enter the cloud-platform scope and select POST for the chat completions path.",
      "Save, then edit the Template. Replace the endpoint and claim settings with another issuer’s values.",
    ],
    gap: "Simulated Template storage. No account is enrolled and no token is requested.",
  },
  credentialsEditWorkspaceServers: {
    group: "Pages/Credentials",
    name: "Edit Google Workspace servers and scopes",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "google-workspace-scopes",
    actions: [{ selector: 'button[aria-label="Edit Team Workspace"]', click: true }],
    description:
      "Team Workspace shares a sign-in across three MCP servers. Each server lists its saved scopes.",
    steps: [
      "Clear gmail.messages.readonly and drive. Keep gmail.modify and drive.readonly selected.",
      "Clear the Calendar server. Check that Selected scopes lists only gmail.modify and drive.readonly.",
      "Choose Save new version. Reopen Team Workspace and check that only the two selected scopes remain checked.",
      "Clear the Drive server and save again. Choose Add MCP servers on Team Workspace and check that only Gmail and gmail.modify are selected.",
      "Expand OAuth settings. Check that the saved hd parameter still has the value example.com.",
    ],
    gap: "Storybook simulates discovery and saving. It does not change a Google account.",
  },
  credentialsImportSharedMcp: {
    group: "Pages/Credentials",
    name: "Import a shared MCP template",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "empty",
    actions: [
      ...openTemplate,
      click("Import JSON"),
      {
        selector: "#template-json",
        value: JSON.stringify(
          {
            displayName: "Team operations",
            mode: "oauth",
            oauthMetadata: {
              grantType: "authorization_code",
              setup: "mcp_discovery",
              issuer: "https://identity.example.com",
              mcpServers: [
                { serverUrl: "https://reports.example.com/mcp", scopes: ["read", "reports.write"] },
                { serverUrl: "https://tickets.example.com/mcp", scopes: ["read", "tickets.write"] },
              ],
            },
          },
          null,
          2,
        ),
      },
    ],
    description:
      "An Installation administrator reviews two custom MCP servers before allowing one token to reach both.",
    steps: [
      "Choose Use JSON. Check both URLs and the warning about sharing one token.",
      "Clear reports.write and tickets.write. Leave read selected for both servers.",
      "Choose Create template, then edit Team operations. Both servers should still allow read.",
    ],
    gap: "Storybook simulates discovery and saving. It does not contact either server.",
  },
  credentialsImportGoogleWorkspace: {
    group: "Pages/Credentials",
    name: "Import Google Workspace",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "google-workspace",
    actions: [...openTemplate, click("Import JSON")],
    description:
      "Import the Google Workspace plugin example and choose the services this template allows.",
    steps: [
      "Choose the bundled google-workspace.json file, then select Use JSON. All three MCP servers and their six scopes should be checked.",
      "Clear the Gmail server. Under Drive, clear drive and keep drive.readonly. Keep both Calendar scopes.",
      "Check that Configure OAuth scopes links to Data Access and that the list shows one Drive and two Calendar scopes.",
      "Choose Create template. Reopen the template and check the three saved scopes.",
    ],
    gap: "Storybook simulates discovery and saving. It does not contact Google.",
  },
  credentialsImportTemplate: {
    group: "Pages/Credentials",
    name: "Import template JSON",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "empty",
    actions: [
      ...openTemplate,
      click("Import JSON"),
      {
        selector: "#template-json",
        value: JSON.stringify(
          {
            displayName: "Reports",
            mode: "oauth",
            oauthMetadata: {
              grantType: "authorization_code",
              setup: "manual",
              issuer: "https://identity.example.com",
              authorizationUrl: "https://identity.example.com/authorize",
              tokenUrl: "https://identity.example.com/token",
              scopes: ["reports.read"],
            },
            destinations: [
              { host: "api.example.com", port: 443, path: "/reports/**", methods: ["GET"] },
            ],
          },
          null,
          2,
        ),
      },
    ],
    description:
      "Use JSON fills the editor. Review the provider, permissions and availability before saving.",
    steps: [
      "Remove the final brace and choose Use JSON. Check the error, restore the brace and try again.",
      "Check the Reports name, reports.read scope and GET destination. Cancel and confirm the catalog stays empty.",
    ],
  },
  credentialsPluginTemplatePrefill: {
    group: "Pages/Credentials",
    name: "Create an OAuth Template from a Plugin slot",
    path: "/console/credentials/connection-templates?namespace=ns_00000000-0000-4000-8000-000000000001&create=1&mcpServerUrl=https%3A%2F%2Fmcp.example.com%2Fmcp&issuer=https%3A%2F%2Fidentity.example.com",
    oauthCatalog: "ready",
    description:
      "A saved link preselects this Namespace and the MCP server URL. The administrator can inspect them before discovery.",
  },
  credentialsPluginTemplateEdit: {
    group: "Pages/Credentials",
    name: "Configure an existing OAuth Template from a Plugin slot",
    path: "/console/credentials/connection-templates?namespace=ns_00000000-0000-4000-8000-000000000001&edit=ctp_00000000-0000-4000-8000-000000000003",
    oauthCatalog: "ready",
    description:
      "An Installation administrator follows the Plugin link to review and save the existing Google OAuth Template, then registers a Client from that Template.",
  },
  credentialsTemplateCatalog: {
    group: "Pages/Credentials",
    name: "Connection templates",
    steps: [
      "Choose Register client on the Support MCP row. Check the callback and issuer. Cancel to return to the same row.",
      "Choose Register client on Google OAuth while it shows Setup required. The form explains how to get the callback. Save the template and open registration again to see the URL.",
      "Open Edit on Reporting API to inspect its HTTP methods, host, port, and exact path or subtree. Static templates do not have OAuth clients.",
      "Switch the Namespace in the header. Installation-wide templates remain available in every Namespace.",
    ],
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    description:
      "A mixed catalog shows Static Templates and OAuth templates through the same resource workflow.",
  },
  credentialsStaticTemplateCreate: {
    group: "Pages/Credentials",
    name: "Create Static Template",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [
      click("Create connection template"),
      { selector: "#connection-template-authentication", value: "static" },
    ],
    description:
      "Choose one or more HTTP methods per host, port and path. A static key needs no OAuth client.",
  },
  credentialsWorkloadIdentityTemplate: {
    group: "Pages/Credentials",
    name: "Create Google workload identity template",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [
      ...openTemplate,
      { selector: "#connection-template-authentication", value: "gcp-workload-identity" },
    ],
    description:
      "Approve the requests for a Google service account. Select the account separately in Credentials.",
    steps: [
      "Choose POST and PUT on one destination. Save, then reopen the template. Both methods remain selected.",
    ],
  },
  credentialsOpenShellWorkloadIdentity: {
    group: "Pages/Credentials",
    name: "OpenShell TokenService enrollment",
    path: "/console/credentials",
    oauthCatalog: "configured-openshell",
    actions: [click("Create Credential Source")],
    description:
      "OpenShell TokenService cannot issue a Google workload identity token. The administrator can still enroll a static key.",
    steps: ["Check the Template list. Research inference API is available but Vertex AI is not."],
  },
  credentialsStaticTemplateEdit: {
    group: "Pages/Credentials",
    name: "Edit Static Template",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [{ selector: 'button[aria-label="Edit Reporting API"]', click: true }],
    description:
      "Review the current destination. Saving destination changes creates a new immutable version; renaming preserves the current version.",
    steps: [
      "Keep GET checked and select POST on the same row. Save changes and reopen Reporting API. Both methods should be checked on one destination.",
      "Clear both methods and try to save. The editor requires at least one method.",
    ],
  },
  credentialsOAuthClientCatalog: {
    group: "Pages/Credentials",
    name: "Credential client catalog",
    path: "/console/credentials/credential-clients?namespace=ns_00000000-0000-4000-8000-000000000001",
    oauthCatalog: "github-app-namespaces",
    description: "The administrator sees Installation-wide and Engineering clients in one catalog.",
    steps: [
      "Expand Template version 1 for Reporting service account. Choose Rotate, select an inert .pem file and confirm. The simulated update does not verify the key. Never supply a real key.",
      "Compare the Availability cells for Repository automation and Engineering repository App.",
      "Expand Allowed token URLs under Customer operations reporting. The two endpoints are read-only. Archived reports has no allowed token URLs and needs a new registration.",
      "Choose Register client. Switch between OAuth 2.0 and GitHub App. Cancel and check that expanded token URLs stay open.",
    ],
  },
  credentialsDeleteTemplate: {
    group: "Pages/Credentials",
    name: "Delete connection template",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [
      { selector: 'button[aria-label="Delete Google OAuth (Installation-wide)"]', click: true },
    ],
    description:
      "Review the name and availability before deleting the template. Registered OAuth clients stay available.",
  },
  credentialsReferencedClient: {
    group: "Pages/Credentials",
    name: "OAuth client in use",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "ready",
    actions: [
      { selector: 'button[aria-label^="Delete Support service ("]', click: true },
      click("Delete credential client"),
    ],
    description:
      "The simulated Source still references this client, so deletion is refused. Close the message to return to the catalog.",
  },
  credentialsRegisterOAuthClient: {
    group: "Pages/Credentials",
    name: "Register OAuth client",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "ready",
    actions: [click("Register client")],
    description:
      "Register an OAuth client independently of a template. Enter one exact HTTPS token URL per line. You can review the list in the catalog after registration.",
  },
  credentialsRegisterGoogleClient: {
    group: "Pages/Credentials",
    name: "Register a Google OAuth client",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [{ selector: '[aria-label="Register client using Google OAuth"]', click: true }],
    description:
      "An existing Google Template supplies the issuer and token URL before setup. This preview never contacts Google.",
    steps: [
      "Check that the issuer and Template token URL are read-only. Add another allowed HTTPS URL. Use only sample values for the client ID and secret in this preview.",
      "Cancel, edit Google OAuth and save the template. Open Register client again to copy the callback URL for Google.",
    ],
  },
  credentialsRegisterFromMcp: {
    group: "Pages/Credentials",
    name: "Register an MCP OAuth client",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [{ selector: '[aria-label="Register client using Support MCP"]', click: true }],
    description:
      "This server advertises issuer support. The saved template uses the shared callback. Review the token URL and choose one of the advertised authentication methods.",
  },
  credentialsCallbackUnavailable: {
    group: "Pages/Credentials",
    name: "Missing public origin",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "missing-origin",
    actions: [editMcp],
    description:
      "The saved template has no callback URL. Configure the public origin before connecting accounts.",
  },
  credentialsDiscoverGitHubApp: {
    group: "Pages/Credentials",
    name: "Connect a GitHub App",
    path: "/console/credentials/credential-clients?namespace=ns_00000000-0000-4000-8000-000000000001",
    oauthCatalog: "discovery-register",
    actions: registerApp,
    description:
      "Simulated discovery. Use an inert text file with a .pem extension. Never supply a real key.",
    steps: [
      "Enter 12345 and choose the sample file. Verify the App and select only acme. Check the suspended account and exact token URL.",
      "Register the Client for Engineering. Open acme/site, choose Read and save. Leave payroll unassigned.",
    ],
  },
  credentialsDiscoverEmpty: {
    group: "Pages/Credentials",
    name: "No GitHub installations",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "discovery-empty",
    actions: registerApp,
    description:
      "Use 12345 and an inert .pem file. Verification succeeds but there is no installation to register.",
  },
  credentialsDiscoverFailed: {
    group: "Pages/Credentials",
    name: "GitHub preview failed",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "discovery-failed",
    actions: registerApp,
    description:
      "Use 12345 and an inert .pem file. Check that the failed preview clears the file and permits another attempt.",
  },
  credentialsDiscoverLoading: {
    group: "Pages/Credentials",
    name: "Verifying a GitHub App",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "discovery-loading",
    actions: registerApp,
    description:
      "Enter 12345, choose an inert .pem file and verify. This preview stays pending. Cancel and reopen the dialog to check that the file is gone.",
  },
  credentialsOpenShellGitHub: {
    group: "Pages/Credentials",
    name: "Register a configured GitHub App with OpenShell",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "configured-openshell",
    actions: registerApp,
    description:
      "OpenShell supports Namespace GitHub App Clients. Check the available Namespaces, then switch to OAuth to see its separate availability choices.",
  },
  credentialsManageGitHub: {
    group: "Pages/Credentials",
    name: "Manage GitHub repositories",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "discovery-manage",
    additionalNamespaceNames: ["Operations"],
    actions: manageApp,
    description:
      "Engineering has an older Write grant on acme/site without PR writes. Check its description, then add Operations and compare Read and Write.",
  },
  credentialsGitHubUnavailable: {
    group: "Pages/Credentials",
    name: "OpenShell discovery unavailable",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "discovery-unavailable",
    actions: manageApp,
    description:
      "The Gateway refuses to reveal the saved key. Remove Engineering’s saved access. Then open registration and verify the App with a sample file. The Console shows the Gateway warning and the limit of 16 installations.",
  },
  credentialsRegisterGitHubApp: {
    group: "Pages/Credentials",
    name: "Register GitHub App",
    path: "/console/credentials/credential-clients?namespace=ns_00000000-0000-4000-8000-000000000001",
    oauthCatalog: "ready",
    actions: [
      click("Register client"),
      { selector: "#credential-client-kind", value: "github-app" },
    ],
    description:
      "The repository registry supplies the App ID and installation token URL. The key is write-only.",
    steps: [
      "Choose Namespace · Engineering in Availability. Enter a sample name. Review the configured App and installation token URL, select an inert .pem file, and register.",
      "Confirm the catalog shows Namespace · Engineering for the new GitHub App Client.",
    ],
  },
  credentialsGitHubAppVerificationFailed: {
    group: "Pages/Credentials",
    name: "GitHub App verification failed",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "github-app-verification-failed",
    actions: [
      click("Register client"),
      { selector: "#credential-client-kind", value: "github-app" },
    ],
    description:
      "The simulated verifier refuses registration and leaves the form open for correction.",
    steps: [
      "Enter a sample client name and review the configured App and installation. Select an inert .pem file and choose Register client.",
      "Read the verification message. The form stays open and clears the file before retry.",
    ],
  },
  credentialsRotateGitHubApp: {
    group: "Pages/Credentials",
    name: "Rotate GitHub App key",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "ready",
    actions: [{ selector: 'button[aria-label="Rotate Repository automation"]', click: true }],
    description:
      "Key rotation preserves the App ID, approved installation URLs and existing installation tokens.",
  },
  credentialsRotateAfterApprovalChange: {
    group: "Pages/Credentials",
    name: "Rotate after an approval change",
    path: "/console/credentials/credential-clients",
    oauthCatalog: "discovery-rotate",
    description:
      "This preview simulates another administrator removing one of two approved installations while you rotate the key.",
    steps: [
      "Choose Rotate for Release automation. Select an inert text file named sample.pem. Never supply a real key.",
      "Choose Rotate. Check for the success message and one remaining installation token URL.",
    ],
  },
  credentialsMemberAccess: {
    group: "Pages/Credentials",
    name: "Namespace member",
    path: "/console/credentials",
    readOnlyPermissionSummary: true,
    oauthCatalog: "model-providers",
    steps: [
      "Select Create Credential Source. Vertex sign-in is available, but the JWT Bearer and Google workload identity templates are not.",
    ],
    description:
      "A Namespace member can open Credentials. Only Installation administrators see Connection templates and Credential clients.",
  },
  credentialsGoogleTemplate: {
    group: "Pages/Credentials",
    name: "Edit Google OAuth",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [editGoogle],
    description:
      "Review the sample Gmail, Calendar and Drive routes. Save the existing Template before using it for sign-in.",
  },
  credentialsUnconfirmedTemplate: {
    group: "Pages/Credentials",
    name: "Unconfirmed template save",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "unconfirmed-save",
    actions: [editGoogle, click("Save new version")],
    description:
      "The catalog saved version 2 of Google OAuth, but the save response omitted the version.",
    steps: [
      "Check that the editor explains how to recover, Save new version is disabled and Close has focus.",
      "Press Enter on Close. Check that the refreshed catalog lists Google OAuth once at version 2.",
    ],
  },
  credentialsManualTemplate: {
    group: "Pages/Credentials",
    name: "Manual OAuth template",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: openTemplate,
    description:
      "Enter the authorization server, endpoints and destinations (unchecked methods allow every method the plugin declares for that path). Leave Use shared callback URL off unless the provider returns the exact issuer in every authorization response. The preview uses a sample callback.",
  },
  credentialsManualTemplateMethods: {
    group: "Pages/Credentials",
    name: "Manual OAuth template HTTP methods and GitHub hint",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [
      ...openTemplate,
      {
        selector: 'tr:has(.connection-destination-methods) input[aria-label="Host"]',
        value: "api.github.com",
      },
      {
        selector: 'tr:has(.connection-destination-methods) input[aria-label="Path"]',
        value: "/repos/**",
      },
      { selector: '.connection-destination-methods input[value="GET"]', click: true },
      { selector: '.connection-destination-methods input[value="POST"]', click: true },
    ],
    description:
      "Leaving all methods unchecked allows every method the plugin declares for that path. A credential attached without a plugin needs methods on every destination. Targeting github.com or api.github.com shows a non-blocking hint recommending GitHub App Repository Access.",
    steps: [
      "Confirm the inline hint recommends GitHub App Repository Access while keeping Save enabled.",
      "Toggle GET and POST off to confirm Plugin-only mode, then check GET and POST again and save to verify the method summary in the catalog.",
      "Edit the template, add a second destination without methods and save: the catalog reads Not direct (1/2 destinations have methods), because direct access needs a method on every destination.",
    ],
  },
  credentialsManualSharedCallback: {
    group: "Pages/Credentials",
    name: "Manual OAuth with a shared callback",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "manual-shared",
    actions: [{ selector: '[aria-label="Edit Support OAuth"]', click: true }],
    description:
      "This simulated provider returns the exact Issuer URL in iss on every authorization response, including errors.",
    steps: [
      "Clear Use shared callback URL. The old URL disappears until you save.",
      "Save the new version and reopen Support OAuth. Copy the new callback URL and register it with the provider.",
    ],
  },
  credentialsMcpWithoutIssuer: {
    group: "Pages/Credentials",
    name: "MCP without issuer responses",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "mcp-without-iss",
    actions: [editMcp],
    description:
      "This simulated MCP provider does not advertise iss support. Discovery selects a callback URL specific to its endpoints.",
  },
  credentialsTemplateWithoutNamespace: {
    group: "Pages/Credentials",
    name: "Choose template availability",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    emptyNamespaces: true,
    actions: openTemplate,
    description:
      "An administrator without a current Namespace must choose availability before saving a template or registering its OAuth client.",
  },
  credentialsRequestedScopes: {
    group: "Pages/Credentials",
    name: "Manual OAuth requested scopes",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: [
      ...openTemplate,
      { selector: "#connection-template-scope-limit", value: "restricted" },
    ],
    description: "The manual Template requests every fixed scope for each new connection.",
    steps: [
      "Enter two requested scopes. Switch to Choose when connecting and check that the field disappears.",
      "Switch back to Use fixed scopes. Check that both entries remain.",
      "Switch to MCP discovery and check that the same list now limits the scopes the account owner can choose.",
    ],
  },
  credentialsMcpDiscovery: {
    group: "Pages/Credentials",
    name: "Discovered MCP authorization",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "ready",
    actions: discoverMcp,
    description:
      "Review the observed server metadata and choose a scope limit. Save the template before copying its callback URL. Discovery and persistence are simulated.",
  },
  credentialsMcpDiscoveryError: {
    group: "Pages/Credentials",
    name: "MCP discovery unavailable",
    path: "/console/credentials/connection-templates",
    oauthCatalog: "error",
    actions: discoverMcp,
    description: "The simulated MCP server fails discovery. No template is created.",
  },
} satisfies Record<
  string,
  {
    group: "Pages/Credentials";
    name: string;
    path:
      | "/console/credentials"
      | "/console/credentials/connection-templates"
      | `/console/credentials/connection-templates?${string}`
      | "/console/credentials/credential-clients"
      | `/console/credentials/credential-clients?${string}`;
    actions?: StoryAction[];
    emptyNamespaces?: true;
    additionalNamespaceNames?: readonly string[];
    oauthCatalog?:
      | "empty"
      | "ready"
      | "model-providers"
      | "missing-origin"
      | "manual-shared"
      | "mcp-without-iss"
      | "error"
      | "unconfirmed-save"
      | "discovery-register"
      | "discovery-manage"
      | "discovery-rotate"
      | "google-workspace"
      | "google-workspace-no-client"
      | "google-workspace-scopes"
      | "discovery-empty"
      | "discovery-failed"
      | "discovery-loading"
      | "discovery-unavailable"
      | "configured-openshell"
      | "github-app-verification-failed"
      | "github-app-namespaces";
    readOnlyPermissionSummary?: true;
    description: string;
    gap?: string;
    steps?: readonly string[];
  }
>;
