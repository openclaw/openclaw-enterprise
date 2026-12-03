import {
  pathCovered,
  type ConnectionTemplateVersion,
  type OpenClawConfigurationDocument,
  type PluginDesiredSelection,
  type PluginDeploymentNetworkRequirement,
  type StoredCredentialSource,
} from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import type { ManagedCliInstall, ManagedCredentialSlot } from "../managed-catalog.ts";

const siteHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;
// jira-cli v1.7.0 builds requests under these three API roots. Its client uses
// GET, POST and PUT for all three; DELETE is available only for API v2.
export const jiraReviewedRequests = [
  ...(["GET", "POST", "PUT"] as const).flatMap((method) =>
    ["/rest/api/2/**", "/rest/api/3/**", "/rest/agile/1.0/**"].map((path) => ({
      method,
      path,
    })),
  ),
  { method: "DELETE", path: "/rest/api/2/**" },
] as const;

export function selectedJiraSiteHost(selection: PluginDesiredSelection): string {
  const site = selection.driverPolicy?.site;
  const url = typeof site === "string" ? URL.parse(site) : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    !siteHost.test(url.hostname) ||
    url.origin !== site ||
    url.username ||
    url.password
  ) {
    throw new ConfigurationHarnessError(
      "Select one exact Jira Cloud site, such as https://example.atlassian.net.",
    );
  }
  return url.hostname;
}

function approvedRoute(template: ConnectionTemplateVersion, host: string): boolean {
  return (
    template.mode === "static" &&
    template.destinations.some(
      (destination) =>
        destination.host === host &&
        destination.port === 443 &&
        jiraReviewedRequests.some(
          (route) =>
            destination.method === route.method &&
            (pathCovered(route.path, destination.path) ||
              pathCovered(destination.path, route.path)),
        ),
    )
  );
}

export const jiraCredentialPolicy = {
  packageName: "oce-jira",
  selectionKeys: ["site"] as readonly string[],
  workerEnvironmentNames: [
    "JIRA_SERVER",
    "JIRA_LOGIN",
    "JIRA_AUTH_TYPE",
    "JIRA_CONFIG_FILE",
  ] as readonly string[],
  validateSelection(selection: PluginDesiredSelection): void {
    selectedJiraSiteHost(selection);
  },
  validateConfiguration(
    selection: PluginDesiredSelection,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void {
    const host = selectedJiraSiteHost(selection);
    const env = asRecord(configuration.env);
    const vars = asRecord(env?.vars);
    const expected = {
      JIRA_SERVER: `https://${host}`,
      JIRA_AUTH_TYPE: "basic",
      JIRA_CONFIG_FILE: "/usr/local/lib/oce/plugins/jira/config.yml",
    };
    for (const [name, value] of Object.entries(expected)) {
      if (vars?.[name] !== value || env?.[name] !== undefined) {
        throw new ConfigurationHarnessError(
          `Set env.vars.${name} to ${value} for the selected Jira site.`,
        );
      }
    }
    if (
      typeof vars?.JIRA_LOGIN !== "string" ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(vars.JIRA_LOGIN) ||
      env?.JIRA_LOGIN !== undefined
    ) {
      throw new ConfigurationHarnessError(
        "Set env.vars.JIRA_LOGIN to the Jira Cloud account email.",
      );
    }
  },
  deploymentNetworks(install: ManagedCliInstall, selection: PluginDesiredSelection) {
    if (!selection.driverPolicy) {
      return { networkOnly: [], credential: [] };
    }
    const host = selectedJiraSiteHost(selection);
    const credential: PluginDeploymentNetworkRequirement[] = jiraReviewedRequests.map(
      ({ method, path }) => ({
        id: `${method}:${path}`,
        toolId: install.executable,
        purpose: "invocation",
        match: {
          binary: install.binaryPath,
          host,
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method, path },
        },
      }),
    );
    return { networkOnly: [], credential };
  },
  accepts(
    slot: ManagedCredentialSlot,
    source: StoredCredentialSource,
    template?: ConnectionTemplateVersion,
    selection?: PluginDesiredSelection,
  ): boolean {
    if (
      slot.delivery.presentation !== "basic" ||
      source.ownerCapability !== "token_service" ||
      source.type !== "static" ||
      source.state !== "ready" ||
      !template ||
      template.templateId !== source.connectionTemplateId ||
      template.mode !== "static"
    ) {
      return false;
    }
    if (selection) {
      return approvedRoute(template, selectedJiraSiteHost(selection));
    }
    return template.destinations.some(
      ({ host }) => siteHost.test(host) && approvedRoute(template, host),
    );
  },
};
