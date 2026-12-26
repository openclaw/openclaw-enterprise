import { message } from "./scim-parser.ts";

export function attr(name: string, type = "string", more: Record<string, unknown> = {}) {
  return {
    name,
    type,
    multiValued: false,
    required: false,
    caseExact: false,
    mutability: "readWrite",
    returned: "default",
    uniqueness: "none",
    ...more,
  };
}

export const identifiers = [
  attr("id", "string", {
    required: true,
    caseExact: true,
    mutability: "readOnly",
    returned: "always",
    uniqueness: "server",
  }),
  attr("externalId", "string", { caseExact: true }),
];

export function listResponse(resources: unknown[], total = resources.length, startIndex = 1) {
  return {
    schemas: [message + "ListResponse"],
    totalResults: total,
    startIndex,
    itemsPerPage: resources.length,
    Resources: resources,
  };
}
