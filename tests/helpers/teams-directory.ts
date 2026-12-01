import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";

import type { ChannelRequest } from "../../apps/controller/src/drivers/channel/transport.ts";

type Route = {
  body: Record<string, unknown>;
  status?: number;
  wait?: Promise<void>;
  started?: () => void;
  completed?: () => void;
};

export const teamsDirectoryContext = {
  appId: "11111111-1111-4111-8111-111111111111",
  tenantId: "22222222-2222-4222-8222-222222222222",
  teamId: "33333333-3333-4333-8333-333333333333",
};
export const teamsNativeId = "19:general@thread.tacv2";
export const teamsMemberId = "44444444-4444-4444-8444-444444444444";
export const teamsLink = `https://teams.microsoft.com/l/team/${encodeURIComponent(teamsNativeId)}/conversations?groupId=${teamsDirectoryContext.teamId}`;

// Entra ID issues a token for one resource per request. Graph accepts only a Graph token; a Bot
// Connector token from the deploy credential check is refused like any other foreign audience.
const graphScope = "https://graph.microsoft.com/.default";
const accessTokens = new Map([
  [graphScope, "synthetic-graph-access-token"],
  ["https://api.botframework.com/.default", "synthetic-bot-connector-access-token"],
]);

function json(response: ServerResponse, status: number, body: unknown, completed?: () => void) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body), () => completed?.());
}

// Graph returns only the properties named by `$select`. A cast-qualified name such as
// `microsoft.graph.aadUserConversationMember/userId` selects the derived type's property.
function project(body: Record<string, unknown>, select: string | null): Record<string, unknown> {
  if (select === null) {
    return body;
  }
  const fields = new Set(select.split(",").map((field) => field.slice(field.lastIndexOf("/") + 1)));
  const pick = (entity: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(entity).filter(([key]) => key.startsWith("@odata.") || fields.has(key)),
    );
  return Array.isArray(body.value)
    ? { ...body, value: body.value.map((entity: Record<string, unknown>) => pick(entity)) }
    : pick(body);
}

/** HTTP protocol fixture at the Microsoft boundary; not live Graph/RSC consent proof. */
export async function teamsDirectoryProvider(t: TestContext) {
  const calls: {
    url: URL;
    headers: IncomingHttpHeaders;
    method: string | undefined;
    body: string;
  }[] = [];
  const tokenPath = `/${teamsDirectoryContext.tenantId}/oauth2/v2.0/token`;
  const path = `/v1.0/teams/${teamsDirectoryContext.teamId}`;
  const issued = new Set<string>();
  // A route set for `tokenPath` replaces token issuance, for example to reject the app password.
  const routes = new Map<string, Route>([
    [`${path}/primaryChannel`, { body: { id: teamsNativeId, displayName: "General" } }],
    [
      `${path}/channels`,
      {
        body: {
          value: [
            { id: teamsNativeId, displayName: "General", membershipType: "standard" },
            {
              id: "19:engineering@thread.tacv2",
              displayName: "Engineering",
              membershipType: "standard",
            },
            { id: "19:private@thread.tacv2", displayName: "Private", membershipType: "private" },
          ],
        },
      },
    ],
    [
      `${path}/members`,
      {
        body: {
          value: [
            {
              id: "opaque-membership-id",
              userId: teamsMemberId,
              displayName: "Alex Chen",
              email: "alex@example.com",
            },
          ],
        },
      },
    ],
  ]);
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    calls.push({ url, headers: request.headers, method: request.method, body });
    if (url.pathname === tokenPath) {
      // The v2.0 token endpoint accepts only a form POST of a client credentials grant for a
      // registered app and one known resource scope.
      const form = new URLSearchParams(body);
      const token = accessTokens.get(form.get("scope") ?? "");
      if (
        request.method !== "POST" ||
        !request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")
      ) {
        json(response, 400, { error: "invalid_request" });
      } else if (form.get("grant_type") !== "client_credentials") {
        json(response, 400, { error: "unsupported_grant_type" });
      } else if (form.get("client_id") !== teamsDirectoryContext.appId) {
        json(response, 400, { error: "unauthorized_client" });
      } else if (token === undefined) {
        json(response, 400, { error: "invalid_scope" });
      } else {
        const route = routes.get(tokenPath);
        if (route === undefined) {
          issued.add(token);
        }
        json(
          response,
          route?.status ?? 200,
          route?.body ?? { token_type: "Bearer", expires_in: 3599, access_token: token },
        );
      }
      return;
    }
    const graphToken = accessTokens.get(graphScope)!;
    if (!issued.has(graphToken) || request.headers.authorization !== `Bearer ${graphToken}`) {
      json(response, 401, { error: { code: "InvalidAuthenticationToken" } });
      return;
    }
    if (request.method !== "GET") {
      json(response, 405, { error: { code: "BadRequest" } });
      return;
    }
    const select = url.searchParams.get("$select");
    // Graph rejects an unqualified userId projection on the conversationMember collection.
    if (url.pathname === `${path}/members` && select?.split(",").includes("userId")) {
      json(response, 400, { error: { code: "BadRequest" } });
      return;
    }
    const route = routes.get(
      url.pathname +
        (url.searchParams.has("$skiptoken") ? `?${url.searchParams.get("$skiptoken")}` : ""),
    );
    route?.started?.();
    await route?.wait;
    const status = route?.status ?? (route ? 200 : 404);
    json(
      response,
      status,
      route && status === 200
        ? project(route.body, select)
        : (route?.body ?? { error: { code: "NotFound" } }),
      route?.completed,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    calls,
    routes,
    path,
    tokenPath,
    request(url: Parameters<ChannelRequest>[0], options: Parameters<ChannelRequest>[1]) {
      const target = new URL(url);
      if (
        !["https://login.microsoftonline.com", "https://graph.microsoft.com"].includes(
          target.origin,
        )
      ) {
        throw new Error("Unexpected external host");
      }
      return fetch(new URL(target.pathname + target.search, origin), options);
    },
  };
}
