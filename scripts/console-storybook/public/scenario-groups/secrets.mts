import type { NamespaceStatus, SecretMetadata } from "@openclaw-enterprise/contracts";
import type { ErrorCode } from "../../../../packages/contracts/src/api/common.ts";
import type { SecretDetailResponse } from "../../../../packages/contracts/src/api/resources.ts";
import type { StoryAction } from "../../story-action.mts";

type SecretListPath = `/namespaces/${string}/secrets`;

type SecretRule = ({ path: SecretListPath } | { suffix: `/secrets/${string}` }) & {
  method?: "POST" | "PATCH" | "DELETE";
  skip?: number;
} & (
    | { hold: true }
    | { bodyError: true }
    | { status: number; code?: ErrorCode; message?: string }
    | { data: Pick<SecretMetadata, "id" | "name"> }
  );

type SecretScenario = {
  group: "Pages/Credentials/Secrets";
  name: string;
  path: "/console/secrets" | `/console/secrets?${string}`;
  description: string;
  steps?: readonly string[];
  gap?: string;
  mobile?: true;
  emptySecrets?: true;
  emptyNamespaces?: true;
  namespaceStatus?: NamespaceStatus;
  secretCreateNotPermitted?: true;
  denySecretCreate?: true;
  secretCallerPermissions?: SecretDetailResponse["data"]["callerPermissions"];
  actions?: readonly StoryAction[];
  rules?: readonly SecretRule[];
};

const secretsPath: SecretListPath = "/namespaces/ns_00000000-0000-4000-8000-000000000001/secrets";

export function secretsScenarios({ click }: { click(text: string): { click: string } }) {
  return {
    secrets: {
      group: "Pages/Credentials/Secrets",
      name: "Populated",
      path: "/console/secrets",
      description:
        "The library shows names and IDs. The privacy notice explains why stored values are never returned. Simulated UI proof.",
      steps: [
        "Search by name or ID. Tab to a result and press Enter; its dialog names the Namespace and lists consumers.",
        "Create a Secret with a dummy value. Search for it and select part of the query. Switch windows and return. The search keeps its selection when the library reloads.",
        "Open the result, replace the value, then delete the Secret. Switch Namespace and check that the search stays with its own library.",
      ],
    },
    secretsMobile: {
      group: "Pages/Credentials/Secrets",
      name: "Mobile",
      path: "/console/secrets",
      mobile: true,
      actions: [{ selector: "#secret-search", value: "sec_demo_key" }],
      description:
        "Compare the same 390 × 844 page with one search result and with the search cleared.",
      steps: [
        "Open the one Secret, then Replace value. The top bar, dimmed page and sheet reach the right edge, with no empty strip. Press Escape without entering a value.",
        "Clear Search Secrets and open the standalone Secret. The sheet reaches the available edge, and Escape returns focus to that Secret.",
      ],
    },
    secretsSearch: {
      group: "Pages/Credentials/Secrets",
      name: "No search matches",
      path: "/console/secrets",
      actions: [{ selector: '[aria-label="Search Secrets"]', value: "no-such-secret" }],
      description: "Clear the search to see the Secrets in this Namespace again.",
    },
    secretsEmpty: {
      group: "Pages/Credentials/Secrets",
      name: "Empty",
      path: "/console/secrets",
      emptySecrets: true,
      description: "An authorized list without Secrets offers creation.",
    },
    secretsLoading: {
      group: "Pages/Credentials/Secrets",
      name: "Loading",
      path: "/console/secrets",
      rules: [{ path: secretsPath, hold: true }],
      description: "Namespace admission succeeds while the Secret list is still loading.",
    },
    secretsUnavailable: {
      group: "Pages/Credentials/Secrets",
      name: "Read unavailable",
      path: "/console/secrets",
      rules: [{ path: secretsPath, status: 503 }],
      description:
        "A failed Secret collection read shows recovery without stale Secret rows. The independent Source inventory can still load.",
    },
    secretsNoNamespace: {
      group: "Pages/Credentials/Secrets",
      name: "No readable Namespace",
      path: "/console/secrets",
      emptyNamespaces: true,
      description: "Secret requests require an admitted Namespace selection.",
    },
    secretsNamespaceNotReady: {
      group: "Pages/Credentials/Secrets",
      name: "Namespace provisioning",
      path: "/console/secrets",
      namespaceStatus: "provisioning",
      description:
        "Metadata stays readable; creation and replacement wait for Namespace readiness.",
    },
    secretsCreate: {
      group: "Pages/Credentials/Secrets",
      name: "Create",
      path: "/console/secrets",
      actions: [click("Create Secret")],
      description:
        "The header identifies the Namespace. The form preserves whitespace and explains that you can replace a saved value but cannot retrieve it.",
      steps: [
        "At short desktop and phone heights, use Tab and Shift+Tab through the form. Check that each focused control, including Value, and its outline are fully visible.",
        "Enter a name and a dummy value. Use Show value beside the Value label, then hide it again.",
        "Press Enter from Secret name to submit. After the save, Close is the only dialog action.",
      ],
    },
    secretsMissingValue: {
      group: "Pages/Credentials/Secrets",
      name: "Missing value",
      path: "/console/secrets",
      actions: [
        click("Create Secret"),
        { selector: "#secret-name", value: "Team API key" },
        { selector: 'dialog button[type="submit"]', click: true },
      ],
      description: "Required-value errors remain beside their field; no request is sent.",
    },
    secretsCreateNotPermitted: {
      group: "Pages/Credentials/Secrets",
      name: "Create not permitted",
      path: "/console/secrets",
      secretCreateNotPermitted: true,
      description:
        "Create Secret is disabled. The note under the toolbar names Secret create in this Namespace and asks the caller to check their access.",
      steps: [
        "Tab to Create Secret. It takes focus and looks unavailable, a screen reader names the note as its description, and Enter, Space or a click opens nothing.",
      ],
    },
    secretsCreateDenied: {
      group: "Pages/Credentials/Secrets",
      name: "Create denied",
      path: "/console/secrets",
      denySecretCreate: true,
      actions: [
        click("Create Secret"),
        { selector: "#secret-name", value: "Team API key" },
        { selector: "#secret-value", value: "synthetic-story-value" },
        { selector: 'dialog button[type="submit"]', click: true },
      ],
      description:
        "The simulated permission answer allowed creation and the simulated write refuses it. The form names the required access, clears the value, disables editing, and focuses Close.",
      steps: [
        "Tab to Secret name, Show value, Value and Create Secret. Each takes focus and looks unavailable, described by the refusal; typing, Enter, Space or a click sends nothing and the value stays masked (finding 2935).",
        "Close the dialog. The page's Create Secret looks unavailable, described by the note under the toolbar that asks to select Refresh after access changes.",
      ],
    },
    secretsUnknownSave: {
      group: "Pages/Credentials/Secrets",
      name: "Unknown save outcome",
      path: "/console/secrets",
      rules: [{ path: secretsPath, method: "POST", bodyError: true }],
      actions: [
        click("Create Secret"),
        { selector: "#secret-name", value: "Team API key" },
        { selector: "#secret-value", value: "synthetic-story-value" },
        { selector: 'dialog button[type="submit"]', click: true },
      ],
      description:
        "An unreadable reply leaves an amber warning that the outcome is unknown. The value is erased and this dialog cannot resubmit.",
    },
    secretsReadOnly: {
      group: "Pages/Credentials/Secrets",
      name: "Read only for this caller",
      path: "/console/secrets",
      secretCallerPermissions: { update: false, delete: false },
      actions: [click("Standalone key (simulated)")],
      description:
        "The standalone Secret has no current consumers. This caller cannot replace or delete it.",
      steps: [
        "Tab to Replace value and Delete Secret. Each takes focus and looks unavailable. Replace value is described by its access note. Delete Secret is described by its access note. Enter, Space or a click opens nothing.",
      ],
      gap: "The answer is advisory. The controller still authorizes each write.",
    },
    secretsLinkUnlisted: {
      group: "Pages/Credentials/Secrets",
      name: "Link to an unlisted Secret",
      path: "/console/secrets?secret=sec_not_listed",
      description:
        "A link to a Secret the readable list leaves out opens no dialog. For a member, a note says it may not exist or the caller may not read it, and who grants read. This simulated caller administers the Installation, so the note says only that no such Secret is in the readable list. Nothing reads the Secret.",
    },
    secretsReplace: {
      group: "Pages/Credentials/Secrets",
      name: "Replace value",
      path: "/console/secrets",
      actions: [
        click("Standalone key (simulated)"),
        { selector: ".secret-dialog .dialog-actions button:nth-child(2)", click: true },
      ],
      description: "Replacement preserves the Secret ID. Existing values are never loaded.",
      steps: [
        "At short desktop and phone heights, use Tab and Shift+Tab through Show value, Value, Close and Replace value. Check that each focused control and its outline are fully visible.",
      ],
    },
    secretsReplaceDenied: {
      group: "Pages/Credentials/Secrets",
      name: "Replace denied",
      path: "/console/secrets",
      rules: [{ suffix: "/secrets/sec_demo_key", method: "PATCH", status: 403, code: "FORBIDDEN" }],
      actions: [
        click("Standalone key (simulated)"),
        { selector: ".secret-dialog .dialog-actions button:nth-child(2)", click: true },
        { selector: "#secret-value", value: "synthetic-story-value" },
        { selector: 'dialog button[type="submit"]', click: true },
      ],
      description: "A denied replacement clears the value, disables editing, and focuses Close.",
    },
    secretsDelete: {
      group: "Pages/Credentials/Secrets",
      name: "Delete confirmation",
      path: "/console/secrets",
      actions: [click("Standalone key (simulated)"), click("Delete Secret")],
      description:
        "Permanent storage deletion requires confirmation and explains upstream revocation and previously delivered values.",
    },
    secretsDeletionUnconfirmed: {
      group: "Pages/Credentials/Secrets",
      name: "Deletion could not be confirmed",
      path: "/console/secrets",
      rules: [
        { suffix: "/secrets/sec_demo_key", method: "DELETE", bodyError: true },
        {
          suffix: "/secrets/sec_demo_key",
          skip: 1,
          data: { id: "sec_different", name: "Different Secret (simulated)" },
        },
      ],
      actions: [
        click("Standalone key (simulated)"),
        click("Delete Secret"),
        click("Permanently delete Secret"),
        click("Check deletion status"),
      ],
      description:
        "The delete response was lost, then the status check returned a different Secret. The dialog leaves the outcome unknown and offers no second Delete.",
    },
  } satisfies Record<string, SecretScenario>;
}
