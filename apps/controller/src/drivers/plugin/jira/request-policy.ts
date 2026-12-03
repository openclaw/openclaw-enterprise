import { pathCovered, validRequestPath } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";

import type { OpenShellOnlineHttpRequest } from "../../../backends/openshell/supervisor-middleware/online-authority.ts";
import { jiraReviewedRequests } from "./credential-policy.ts";

export interface JiraRequestRoute {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
}

export interface JiraRequestScope {
  readonly host: string;
  readonly port: 443;
  readonly routes: readonly JiraRequestRoute[];
}

const jiraHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;
const jiraMethods = new Set(["GET", "POST", "PUT", "DELETE"]);

/** Parse the exact HTTP routes the Jira Plugin Driver intersected with its selected Template. */
export function jiraRequestScope(input: unknown): JiraRequestScope | undefined {
  const value = asRecord(input);
  const rawRoutes = value?.routes;
  if (
    !value ||
    Object.keys(value).length !== 3 ||
    typeof value.host !== "string" ||
    !jiraHost.test(value.host) ||
    value.port !== 443 ||
    !Array.isArray(rawRoutes) ||
    rawRoutes.length < 1 ||
    rawRoutes.length > 64
  ) {
    return undefined;
  }

  const routes: JiraRequestRoute[] = [];
  const seen = new Set<string>();
  for (const raw of rawRoutes) {
    const route = asRecord(raw);
    if (
      !route ||
      Object.keys(route).length !== 2 ||
      typeof route.method !== "string" ||
      !jiraMethods.has(route.method) ||
      typeof route.path !== "string" ||
      !validRequestPath(route.path, true) ||
      !jiraReviewedRequests.some(
        (reviewed) =>
          reviewed.method === route.method && pathCovered(route.path as string, reviewed.path),
      )
    ) {
      return undefined;
    }
    const key = `${route.method}\0${route.path}`;
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    routes.push({ method: route.method as JiraRequestRoute["method"], path: route.path });
  }

  return { host: value.host, port: 443, routes };
}

export function jiraRequestScopeFromString(raw: unknown): JiraRequestScope | undefined {
  if (typeof raw !== "string" || !raw || raw.length > 16_384) {
    return undefined;
  }
  try {
    return jiraRequestScope(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function allowsJiraRequest(
  scope: JiraRequestScope,
  request: OpenShellOnlineHttpRequest,
): boolean {
  const { target } = request;
  return (
    target.reportedScheme === "https" &&
    target.host === scope.host &&
    target.port === scope.port &&
    scope.routes.some(
      (route) => route.method === target.method && pathCovered(target.path, route.path),
    )
  );
}

export const jiraRequestPolicy = {
  acceptsScope(scope: string): boolean {
    return jiraRequestScopeFromString(scope) !== undefined;
  },
  allows(request: OpenShellOnlineHttpRequest): boolean {
    const scope = jiraRequestScopeFromString(request.bindingConfig);
    return scope !== undefined && allowsJiraRequest(scope, request);
  },
};
