import {
  ResourceConflictError,
  ScimError,
  type PostgresScimUsers,
  type PostgresScimConfiguration,
  type PostgresScimGroups,
  type AuthorizedScimContext,
  type ScimUserRecord,
  type ScimUserGroupReference,
} from "@openclaw-enterprise/occ";
import type { FastifyContextConfig, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { tooDeepJsonPath } from "../http/json-depth.ts";
import { RequestRateLimiter } from "../http/request-rate-limiter.ts";
import { message, schemaPrefix } from "./scim-parser.ts";
import {
  coreUser,
  enterprise,
  collectionFields,
  enterpriseFields,
  scalarFields,
  nameFields,
  scimInput,
  scimPatch,
  scimPage,
} from "./scim-profile.ts";
import { attr, identifiers, listResponse } from "./scim-response.ts";
import { scimGroupHandlers, scimGroupDiscovery } from "./scim-groups.ts";

const media = "application/scim+json";
const notFound = () => new ScimError(404, "Resource not found.");

function discovery(base: string, groupsEnabled: boolean) {
  const schema = {
    schemas: [schemaPrefix + "Schema"],
    id: coreUser,
    name: "User",
    description: "Human user",
    attributes: [
      ...identifiers,
      attr("userName", "string", { required: true, uniqueness: "server" }),
      ...scalarFields.map((key) => attr(key)),
      attr("active", "boolean"),
      attr("name", "complex", {
        subAttributes: nameFields.map((field) => attr(field)),
      }),
      ...(groupsEnabled
        ? [
            attr("groups", "complex", {
              multiValued: true,
              mutability: "readOnly",
              subAttributes: [
                attr("value", "string", { caseExact: true, mutability: "readOnly" }),
                attr("$ref", "reference", { mutability: "readOnly", referenceTypes: ["Group"] }),
                attr("display", "string", { mutability: "readOnly" }),
                attr("type", "string", { mutability: "readOnly", canonicalValues: ["direct"] }),
              ],
            }),
          ]
        : []),
      ...Object.entries(collectionFields).map(([key, fields]) =>
        attr(key, "complex", {
          multiValued: true,
          subAttributes: fields.map((field) => {
            if (field === "primary") {
              return attr(field, "boolean");
            }
            if (key === "photos" && field === "value") {
              return attr(field, "reference", { referenceTypes: ["external"] });
            }
            return attr(field);
          }),
        }),
      ),
    ],
    meta: { resourceType: "Schema", location: base + "/Schemas/" + coreUser },
  };
  const resource = {
    schemas: [schemaPrefix + "ResourceType"],
    id: "User",
    name: "User",
    description: "Human user",
    endpoint: "/Users",
    schema: coreUser,
    schemaExtensions: [{ schema: enterprise, required: false }],
    meta: { resourceType: "ResourceType", location: base + "/ResourceTypes/User" },
  };
  const service = {
    schemas: [schemaPrefix + "ServiceProviderConfig"],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Directory bearer token",
        description: "Dedicated source-scoped bearer credential",
        specUri: "https://www.rfc-editor.org/rfc/rfc6750",
      },
    ],
    meta: { resourceType: "ServiceProviderConfig", location: base + "/ServiceProviderConfig" },
  };
  const extensionSchema = {
    schemas: [schemaPrefix + "Schema"],
    id: enterprise,
    name: "EnterpriseUser",
    description: "Enterprise human user profile",
    attributes: enterpriseFields.map((field) =>
      field === "manager"
        ? attr(field, "complex", {
            subAttributes: [attr("value"), attr("$ref", "reference"), attr("displayName")],
          })
        : attr(field),
    ),
    meta: { resourceType: "Schema", location: base + "/Schemas/" + enterprise },
  };
  return { schema, extensionSchema, resource, service };
}

function bearer(req: FastifyRequest) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? "");
  if (!match) {
    throw new ScimError(401, "Invalid provisioning credential.");
  }
  return match[1]!;
}

export function registerScim(
  app: FastifyInstance,
  service: {
    configuration: PostgresScimConfiguration;
    users: PostgresScimUsers;
    groups: PostgresScimGroups;
    baseUrl: string;
    memberBaseUrls: readonly string[];
  },
) {
  const { configuration, users, groups, baseUrl } = service;
  const info = discovery(baseUrl, true);
  const usersOnly = discovery(baseUrl, false);
  const groupInfo = scimGroupDiscovery(baseUrl, groups.displayNameCaseExact);
  function view(resource: ScimUserRecord, memberships?: ScimUserGroupReference[]) {
    return {
      schemas: [coreUser],
      id: resource.id,
      ...(resource.externalId === null ? {} : { externalId: resource.externalId }),
      ...resource.profile,
      displayName: resource.displayName,
      groups: memberships?.map((membership) => ({
        ...membership,
        $ref: baseUrl + "/Groups/" + encodeURIComponent(membership.value),
        type: "direct",
      })),
      meta: {
        resourceType: "User",
        created: new Date(resource.created).toISOString(),
        lastModified: new Date(resource.modified).toISOString(),
        location: baseUrl + "/Users/" + encodeURIComponent(resource.id),
      },
    };
  }
  async function views(context: AuthorizedScimContext, records: ScimUserRecord[]) {
    if (!context.groupsEnabled) {
      return records.map((record) => view(record));
    }
    const memberships = await groups.forUsers(
      context,
      records.map((record) => record.id),
    );
    return records.map((record) => view(record, memberships.get(record.id)!));
  }
  void app.register(
    async (api) => {
      // Some providers set a JSON media type even when DELETE has no payload.
      // Keep the exception local to SCIM and parse every nonempty body normally.
      const parse = api.getDefaultJsonParser("error", "error");
      api.removeContentTypeParser("application/json");
      api.addContentTypeParser(
        [media, "application/json"],
        { parseAs: "string" },
        (req, body, done) => {
          if (req.method === "DELETE" && body === "") {
            done(null, undefined);
          } else if (tooDeepJsonPath(body as string) !== undefined) {
            done(new ScimError(400, "Invalid request body.", "invalidSyntax"), undefined);
          } else {
            parse(req, body as string, done);
          }
        },
      );
      api.addHook("onSend", async (_request, reply, payload) => {
        if (reply.statusCode !== 204) {
          reply.type(media);
        }
        return payload;
      });
      const config: FastifyContextConfig & { rateLimit: RequestRateLimiter } = {
        rateLimit: new RequestRateLimiter(1000, 500),
      };
      type Item = { Params: { id: string } };
      const groupRequests = new WeakSet<FastifyRequest>();
      async function onRequest(req: FastifyRequest, reply: FastifyReply) {
        reply.type(media).header("Cache-Control", "no-store");
        const retryAfter = config.rateLimit.consume(req.ip);
        if (retryAfter !== undefined) {
          reply.header("Retry-After", String(retryAfter));
          throw new ScimError(429, "Too many provisioning requests.");
        }
        const enabled = await configuration.authorized(
          bearer(req),
          async (context) => context.groupsEnabled,
        );
        if (enabled) {
          groupRequests.add(req);
        } else if (/^\/scim\/v2\/groups(\/|$)/i.test(req.routeOptions.url ?? "")) {
          throw notFound();
        }
      }
      const admission = { config, onRequest };
      api.addHook("onRoute", (route) => {
        if (route.onRequest !== onRequest) {
          throw new Error("Every SCIM route must enforce directory admission.");
        }
      });
      api.setErrorHandler((error: Error & { statusCode?: number; code?: string }, _req, reply) => {
        let failure = new ScimError(503, "Provisioning is unavailable.");
        if (error instanceof ScimError) {
          failure = error;
        } else if (error instanceof ResourceConflictError) {
          failure = new ScimError(
            409,
            "A unique identity attribute is already assigned.",
            "uniqueness",
          );
        } else if ([400, 413, 415].includes(error.statusCode ?? 0)) {
          failure = new ScimError(error.statusCode!, "Invalid request body.", "invalidSyntax");
        }
        if (failure.status === 401) {
          reply.header("WWW-Authenticate", 'Bearer realm="SCIM"');
        }
        return reply
          .type(media)
          .code(failure.status)
          .send({
            schemas: [message + "Error"],
            status: String(failure.status),
            detail: failure.message,
            ...(failure.scimType ? { scimType: failure.scimType } : {}),
          });
      });
      api.get("/ServiceProviderConfig", admission, async () => info.service);
      api.get("/ResourceTypes", admission, async (req) =>
        listResponse(
          groupRequests.has(req) ? [info.resource, groupInfo.resource] : [info.resource],
        ),
      );
      api.get("/ResourceTypes/User", admission, async () => info.resource);
      api.get("/ResourceTypes/Group", admission, async (req) => {
        if (!groupRequests.has(req)) {
          throw notFound();
        }
        return groupInfo.resource;
      });
      const schemas = (req: FastifyRequest) =>
        groupRequests.has(req)
          ? [info.schema, info.extensionSchema, groupInfo.schema, groupInfo.extensionSchema]
          : [usersOnly.schema, info.extensionSchema];
      api.get("/Schemas", admission, async (req) => listResponse(schemas(req)));
      api.get<Item>("/Schemas/:id", admission, async (req) => {
        const schema = schemas(req).find(({ id }) => id === req.params.id);
        if (!schema) {
          throw notFound();
        }
        return schema;
      });
      const list = async (req: FastifyRequest) => {
        const { start, count, filter } = scimPage(req.query);
        const { resources, total } = await configuration.authorized(
          bearer(req),
          async (context) => {
            const { records, total } = await users.list(context, start, count, filter);
            return { resources: await views(context, records), total };
          },
        );
        return listResponse(resources, total, start);
      };
      const create = async (req: FastifyRequest, reply: FastifyReply) => {
        const profile = scimInput(req.body);
        const resource = await configuration.authorized(
          bearer(req),
          async (context) => (await views(context, [await users.create(context, profile)]))[0]!,
        );
        return reply.code(201).header("Location", resource.meta.location).send(resource);
      };
      type UserRequest = FastifyRequest<Item>;
      const read = async (req: UserRequest) =>
        configuration.authorized(
          bearer(req),
          async (context) => (await views(context, [await users.get(context, req.params.id)]))[0]!,
        );
      const change = async (req: UserRequest, reply: FastifyReply) => {
        const changed = await configuration.authorized(bearer(req), async (context) => {
          const record = await users.change(
            context,
            req.params.id,
            req.method === "DELETE"
              ? null
              : (current) => {
                  if (req.method === "PATCH") {
                    return scimPatch(req.body, current);
                  }
                  return scimInput(req.body, current);
                },
          );
          return record === null ? null : (await views(context, [record]))[0]!;
        });
        if (!changed) {
          return reply.code(204).send();
        }
        return reply.header("Location", changed.meta.location).send(changed);
      };
      const groupHandlers = scimGroupHandlers({
        groups,
        baseUrl,
        memberBaseUrls: service.memberBaseUrls,
        authorized: (request, work) =>
          configuration.authorized(bearer(request), (context) => {
            if (!context.groupsEnabled) {
              throw notFound();
            }
            return work(context);
          }),
      });
      const collections = {
        Users: { list, create, read, change, limits: {} },
        Groups: groupHandlers,
      };
      // Both path spellings share the same handlers and admission budget.
      for (const [path, handlers] of Object.entries(collections)) {
        const writes = { config, onRequest, ...handlers.limits };
        for (const url of ["/" + path, "/" + path.toLowerCase()]) {
          api.get(url, admission, handlers.list);
          api.post(url, writes, handlers.create);
          const item = url + "/:id";
          api.get<Item>(item, admission, handlers.read);
          api.put<Item>(item, writes, handlers.change);
          api.patch<Item>(item, writes, handlers.change);
          api.delete<Item>(item, writes, handlers.change);
        }
      }
      api.all("/*", admission, async () => {
        throw notFound();
      });
    },
    { prefix: "/scim/v2" },
  );
}
