import type {
  AgentCallerPermissionsResponse,
  AgentDeploymentStatusWire,
  AgentRead,
  AgentRevisionSummaryWire,
  RuntimeFailureEvidence,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";
import { requestFailure } from "../api-client.mjs";
import { deploymentFailureStep } from "../deployment-failure-steps.mjs";
import { element, setHidden, setText } from "../dom.mjs";
import {
  type CredentialFixAccess,
  MODEL_CREDENTIAL_REJECTED_DEPLOY_DENIED,
  modelCredentialRejectedAsk,
} from "./access-reasons.mjs";
import { agentSaveDenial, agentSaveGap, namespacePath } from "./list.mjs";
import { runtimeReadDenials } from "./logs.mjs";

type RecoveryTab = "credentials" | "configuration" | "logs";
type RecoveryContext = Parameters<typeof runtimeReadDenials>[0] & {
  agentId: string;
  isCurrent(): boolean;
  request(path: string): Promise<unknown>;
  deniedReads?: { has(path: string): boolean; remember(path: string): void };
};

interface FailureToShow {
  latest: Pick<AgentRevisionSummaryWire, "id" | "revision">;
  record: AgentDeploymentStatusWire | null;
  failedModel: string | undefined;
  agent: AgentRead;
  permissions: Static<typeof AgentCallerPermissionsResponse>["data"] | null;
  currentLabel: string;
  selectionStale: boolean;
  servingImpact: "replacement-failed" | "selected-failed" | null;
  overviewUnavailable: boolean;
  activityPanel: HTMLElement;
}

// The page that holds the setting to change for failure codes whose cause the operator can
// act on directly. The API's error message already states the next step (finding 1393), so
// the console adds only the link.
const DEPLOYMENT_FAILURE_LINKS: Readonly<Record<string, Exclude<RecoveryTab, "logs">>> = {
  RUNTIME_AUTHENTICATION_FAILED: "credentials",
  RUNTIME_MODEL_PROBE_FAILED: "configuration",
  RUNTIME_MODEL_PROBE_TIMEOUT: "configuration",
  // Kubernetes Compute fails activation at once when the Gateway refuses its own in-Pod
  // CLI (#1128); the Configuration's gateway password reference is what lets it in.
  AGENT_GATEWAY_UNAUTHORIZED: "configuration",
  // The stored Harness authentication is unusable; the step is choosing it again.
  INVALID_HARNESS_AUTH: "credentials",
};

// The API's step for a rejected model credential is to update it in Credentials, which needs Agent
// update and the grants each Agent update checks. A caller whose permission answer denies that is
// told which grant it lacks and which grants fix it, and who gives them, instead: a Secret-backed
// credential can also be replaced in place with Secret update, which the answer does not cover
// (finding D750). The recovery banner, the deployment record and the Agents list say it in the
// same words (finding D752). The API still authorizes each save.
export function credentialRejectedAsk(
  code: string | null | undefined,
  harnessAuth: Parameters<typeof secretBackedCredential>[0],
  permissions: Static<typeof AgentCallerPermissionsResponse>["data"] | null | undefined,
) {
  if (code !== "RUNTIME_AUTHENTICATION_FAILED" || harnessAuth?.method === "runtime") {
    return undefined;
  }
  const access = credentialFixAccess(harnessAuth, permissions);
  if (access) {
    return modelCredentialRejectedAsk(access);
  }
  return permissions?.deploy === false ? MODEL_CREDENTIAL_REJECTED_DEPLOY_DENIED : undefined;
}

/** What the permission answer says the caller lacks to fix a rejected model credential. */
export function credentialFixAccess(
  harnessAuth: Parameters<typeof secretBackedCredential>[0],
  permissions: Static<typeof AgentCallerPermissionsResponse>["data"] | null | undefined,
): CredentialFixAccess | undefined {
  const gap = agentSaveGap(permissions, { harnessAuth });
  return gap === undefined
    ? undefined
    : { secretBacked: secretBackedCredential(harnessAuth), gap, deploy: permissions?.deploy };
}

/** A model credential held in an OCC Secret, whose value Secret update replaces in place. */
export function secretBackedCredential(
  harnessAuth: { method: string; source?: { kind: string } } | null | undefined,
) {
  return harnessAuth?.source?.kind === "secret";
}

export function modelUnavailable(error: AgentDeploymentStatusWire["error"] | undefined) {
  const data = error?.data;
  const failure: RuntimeFailureEvidence | undefined =
    data && "runtimeFailure" in data ? data.runtimeFailure : undefined;
  const cause = failure?.cause;
  return (
    error?.code === "RUNTIME_MODEL_PROBE_FAILED" &&
    cause?.kind === "PROBE_STATUS" &&
    (cause.detail === "model_not_found" || cause.detail === "model_not_found-attempt2")
  );
}

function modelRecoveryStep(canEdit: boolean, canDeploy: boolean) {
  if (canEdit) {
    return canDeploy
      ? "Choose a model this account can use in Configuration, then redeploy this Agent."
      : "Choose a model this account can use in Configuration. Ask someone with deploy access to redeploy this Agent.";
  }
  const ask = "Ask a Configuration editor to choose a model this account can use.";
  return canDeploy
    ? `${ask} After they save it, redeploy this Agent.`
    : `${ask} Someone with deploy access must then redeploy this Agent.`;
}

const DEPLOYMENT_FAILURE_LINK_LABELS = {
  credentials: "Open Credentials",
  configuration: "Open Configuration draft",
};

/** Recovery actions for the latest readable failed deployment. The API authorizes every destination. */
export function createDeploymentRecovery(
  context: RecoveryContext,
  {
    path,
    selected,
    isDeleting,
    refresh,
    versionLink,
  }: {
    path: string;
    selected: string;
    isDeleting(): boolean;
    refresh(): void;
    versionLink(
      label: string,
      revisionId: string,
      tab: RecoveryTab,
      options?: { deploy: boolean },
    ): HTMLAnchorElement;
  },
) {
  const { agentId, namespaceId } = context;
  // Keep each part of the warning and its actions attached through unchanged polls.
  const recoveryLabel = element("p", { className: "status-label" });
  const recoveryTitle = element("h2");
  const serviceNote = document.createTextNode("");
  const beforeCode = document.createTextNode("");
  const recoveryCode = element("code", { hidden: true });
  const afterCode = document.createTextNode("");
  const accessNote = element("p");
  const recoveryActions = element("div", {
    className: "status-actions deployment-recovery-actions",
  });
  const recoveryNext = element(
    "div",
    { className: "deployment-recovery-next" },
    accessNote,
    recoveryActions,
  );
  const recovery = element(
    "section",
    {
      className: "status deployment-recovery",
      "data-tone": "danger",
      hidden: true,
      "aria-label": "Deployment needs attention",
    },
    element(
      "div",
      { className: "deployment-recovery-summary" },
      recoveryLabel,
      element("div", {}, recoveryTitle, serviceNote),
      element("p", { className: "status-body" }, beforeCode, recoveryCode, afterCode),
    ),
    recoveryNext,
  );
  let recoveryTarget: string | undefined;
  // The failed version whose Deployment details the card has folded. A reader who reopens the details keeps them open.
  let recoveryFolded: string | null = null;
  // The Configuration ID this page has read successfully, and the one recovery is checking. Deploy
  // again opens a draft that builds Deploy new version only from a readable Configuration, and
  // "not yet denied" is not readable (finding 1931).
  let readableConfigurationId: string | null = null;
  let configurationCheckId: string | null = null;

  // Returns the failure in one line for the Logs view, which is far below this card at phone
  // width (finding 2993): the lead without its code, then the same next step.
  function show(
    failure: FailureToShow | null,
  ): { revisionId: string; version: string; text: string } | null {
    if (!failure) {
      setHidden(recovery, true);
      return null;
    }
    const {
      latest,
      record,
      agent,
      permissions,
      currentLabel,
      selectionStale,
      servingImpact,
      overviewUnavailable,
      activityPanel,
    } = failure;
    // Put the recovery action first. Fold repeated failure details once; keep cleanup, warnings
    // or an incomplete overview visible, and respect the reader opening the details again.
    if (recovery.hidden && recoveryFolded !== latest.id) {
      recoveryFolded = latest.id;
      const details = activityPanel.querySelector<HTMLDetailsElement>(":scope > details");
      if (details?.open && !record?.cleanup && !record?.warnings?.length && !overviewUnavailable) {
        details.open = false;
      }
    }
    setHidden(recovery, false);
    const version = `v${latest.revision}`;
    const { code, message: errorMessage } = record?.error ?? {};
    const modelCheck = ["RUNTIME_MODEL_PROBE_FAILED", "RUNTIME_MODEL_PROBE_TIMEOUT"].includes(
      code ?? "",
    );
    setText(recoveryLabel, `Deployment failed · ${version}`);
    // The label names the failed version above a line about serving; a title that already says
    // "vN deployment failed" stands alone (finding 2368).
    setHidden(recoveryLabel, !servingImpact);
    setText(
      recoveryTitle,
      servingImpact ? "This Agent may be offline" : `${version} deployment failed`,
    );
    const lead = modelCheck
      ? `${version} failed its startup model check`
      : `${version} did not deploy successfully`;
    // Offer only links the caller's permission answer and this tab's remembered denials
    // allow; the API still authorizes each page they open (finding 1458).
    const denied = runtimeReadDenials(context, agentId, latest.id);
    const canOpenLogs =
      !denied.textRefused &&
      !context.deniedReads?.has(`${path}/revisions/${encodeURIComponent(latest.id)}`);
    const logsAllowed = canOpenLogs && !denied.text && permissions?.readLogs !== false;
    let logsLabel = logsAllowed ? `Open ${version} Logs` : null;
    if (canOpenLogs && !logsAllowed && permissions?.operate === true && !denied.status) {
      logsLabel = `View ${version} runtime status in Logs`;
    }
    // Agent permissions can support opening a draft; they do not grant Configuration access.
    const configurationId = agent.configurationId;
    const configurationAvailable =
      typeof configurationId === "string" &&
      configurationId.length > 0 &&
      !("configurationReadError" in agent) &&
      !context.deniedReads?.has(
        `${namespacePath(namespaceId)}/configurations/${encodeURIComponent(configurationId)}`,
      );
    // The API's message states this failure's own next step (finding 1393); the banner leads
    // with it, so that step is in view rather than only in Deployment details below the fold
    // (finding 1898). OCC's table names the kind of step for each code, so the banner never
    // guesses it from the text and never adds logs advice to a failure no runtime logged
    // (finding 2537). The generic advice stays for a record without a message.
    const step = code ? deploymentFailureStep(code) : null;
    const generic = logsAllowed
      ? "Check the failed version’s logs before deploying a new version."
      : "Ask someone with log access to check the failed version’s logs before deploying a new version.";
    const harnessAuth = "harnessAuth" in agent ? agent.harnessAuth : undefined;
    const credentialFixAsk = credentialRejectedAsk(code, harnessAuth, permissions);
    const unavailable = modelUnavailable(record?.error);
    // Deploying again is the whole next step only where OCC's table says so. The draft
    // it opens builds Deploy new version only from a readable Configuration, so the link waits
    // for a successful read of it (finding 1931).
    const deployAgainAllowed =
      step === "deploy-again" && permissions?.deploy === true && configurationAvailable;
    const deployAgain = deployAgainAllowed && readableConfigurationId === configurationId;
    const guidance =
      code && Object.hasOwn(DEPLOYMENT_FAILURE_LINKS, code)
        ? DEPLOYMENT_FAILURE_LINKS[code]
        : undefined;
    // Agent-side saves need Agent update and the source grants each update also checks; the draft
    // page disables its editors without them (finding 2441). Open Credentials leads to one.
    const agentEditable =
      permissions?.update === true && agentSaveDenial(permissions) === undefined;
    // The link opens the Configuration draft. Saving it requires Configuration update
    // and Secret operate on each Secret the Configuration binds, not with an Agent update
    // (finding 2450). A positive answer is required, as before.
    const configurationEditable =
      permissions?.configurationUpdate === true &&
      permissions.configurationSecretsOperate !== false;
    // Without them, the draft's only step is Deploy new version, which it builds only from a
    // readable Configuration, so "Open draft" waits for the same read (finding 1944).
    const openDraftAllowed =
      guidance === "configuration" &&
      configurationAvailable &&
      !configurationEditable &&
      permissions?.deploy === true;
    if ((deployAgainAllowed || openDraftAllowed) && readableConfigurationId !== configurationId) {
      checkConfigurationReadable(configurationId);
    }
    const canOpenConfiguration =
      guidance === "configuration" &&
      configurationAvailable &&
      (configurationEditable || (openDraftAllowed && readableConfigurationId === configurationId));
    const modelLabel = failure.failedModel
      ? `Model ${failure.failedModel}`
      : "The configured model";
    const failureText = unavailable
      ? `${modelLabel} is unavailable with this credential (model_not_found). ${modelRecoveryStep(canOpenConfiguration && configurationEditable, canOpenConfiguration && permissions?.deploy === true)}`
      : (credentialFixAsk ?? errorMessage);
    const runtimeImpact = selectionStale
      ? `${currentLabel} was the last known selection. Its runtime`
      : `${currentLabel} is still selected, but its runtime`;
    let service = "";
    if (servingImpact === "replacement-failed") {
      service = `${runtimeImpact} was probably stopped for this deployment.`;
    } else if (servingImpact === "selected-failed") {
      service = `${runtimeImpact} replaced the previous version before deployment finished.`;
    }
    const diagnosis = failureText || (service ? "" : generic);
    // Runtime status alone cannot show the failed version’s log text.
    const access =
      (servingImpact || (errorMessage && step === "logs")) && !logsAllowed
        ? "Ask someone with log access to check the failed version’s logs."
        : "";
    setText(serviceNote, service ? `. ${service}` : "");
    setText(accessNote, access);
    setHidden(accessNote, !access);
    setText(recoveryCode, code ?? "");
    setHidden(recoveryCode, !code);
    // The heading or label names the version. OCC's probe messages already name the
    // startup check, but the tailored model remedy and fallback do not.
    if (modelCheck && errorMessage?.trim() && !unavailable) {
      setText(beforeCode, `${diagnosis} `);
      setText(afterCode, "");
    } else {
      setText(beforeCode, code ? `${lead} (` : `${lead}.`);
      setText(afterCode, `${code ? ")." : ""}${diagnosis ? ` ${diagnosis}` : ""}`);
    }
    const canOpenCredentials =
      guidance === "credentials" &&
      agentEditable &&
      (!("harnessAuth" in agent) || agent.harnessAuth?.method !== "runtime");
    const tab = canOpenConfiguration || canOpenCredentials ? guidance : null;
    const nextLabel =
      tab &&
      (canOpenConfiguration && !configurationEditable
        ? "Open draft"
        : DEPLOYMENT_FAILURE_LINK_LABELS[tab]);
    const actionsFor = `${latest.id}/${tab}/${nextLabel}/${logsLabel}/${deployAgain}/${unavailable}`;
    if (recoveryTarget !== actionsFor) {
      recoveryTarget = actionsFor;
      const again = deployAgain
        ? versionLink("Deploy again", "draft", "configuration", { deploy: true })
        : null;
      const logs = logsLabel ? versionLink(logsLabel, latest.id, "logs") : null;
      const next = tab && nextLabel ? versionLink(nextLabel, "draft", tab) : null;
      // Put the fix first when the viewer can edit the unavailable model.
      const actions = (
        unavailable && configurationEditable ? [next, logs] : [again, logs, next]
      ).filter((action) => action !== null);
      actions.forEach((action, index) => {
        action.className = index === 0 ? "button button--primary" : "button";
      });
      // Keep a surviving focused link attached. Deploy again and Open draft can share a URL
      // but have different click handlers, so the label must match too.
      const focused = document.activeElement;
      const retained =
        focused instanceof HTMLAnchorElement && focused.parentElement === recoveryActions
          ? actions.find(
              (link) => link.href === focused.href && link.textContent === focused.textContent,
            )
          : undefined;
      if (focused && retained) {
        for (const child of Array.from(recoveryActions.children)) {
          if (child !== focused) {
            child.remove();
          }
        }
        const index = actions.indexOf(retained);
        focused.className = retained.className;
        focused.before(...actions.slice(0, index));
        focused.after(...actions.slice(index + 1));
      } else {
        recoveryActions.replaceChildren(...actions);
      }
      recoveryActions.hidden = actions.length === 0;
    }
    setHidden(recoveryNext, !access && recoveryActions.childElementCount === 0);
    // The Logs view uses one standalone sentence and has no separate service heading.
    const text = [`${lead}.`, service, diagnosis, access].filter(Boolean).join(" ");
    return { revisionId: latest.id, version, text };
  }

  // Another version's tabs have no reason to read the Configuration, so recovery reads it once
  // before offering Deploy again or Open draft. A denial is remembered like the draft's;
  // any other failure leaves the links hidden for this page view. The draft's own read decides
  // there.
  function checkConfigurationReadable(configurationId: string) {
    if (selected === "draft" || configurationCheckId === configurationId) {
      return;
    }
    configurationCheckId = configurationId;
    const configurationPath = `${namespacePath(namespaceId)}/configurations/${encodeURIComponent(configurationId)}`;
    void context.request(configurationPath).then(
      () => {
        // A late answer for a Configuration the Agent has since replaced decides nothing.
        if (!context.isCurrent() || isDeleting() || configurationCheckId !== configurationId) {
          return;
        }
        readableConfigurationId = configurationId;
        refresh();
      },
      (error) => {
        if (requestFailure(error).status === 403) {
          context.deniedReads?.remember(configurationPath);
          if (context.isCurrent() && !isDeleting()) {
            refresh();
          }
        } else if (!context.isCurrent() && configurationCheckId === configurationId) {
          // Cut short by leaving the page: a view Back restores asks again.
          configurationCheckId = null;
        }
      },
    );
  }

  return {
    section: recovery,
    show,
    noteDraftRead(id: string | null) {
      readableConfigurationId = id;
    },
  };
}
