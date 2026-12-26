// Representative API schema for isolated, simulated Storybook scenarios.
export default {
  type: "object",
  required: ["additions"],
  properties: {
    additions: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "host", "ports"],
        properties: {
          id: { type: "string", title: "Rule ID", pattern: "^[a-z][a-z0-9-]{0,47}$" },
          binary: {
            type: "string",
            title: "Executable path",
            description:
              "Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox.",
            minLength: 2,
            maxLength: 512,
            pattern: "^/[^\\s\\x00-\\x1f\\x7f]+$",
          },
          host: {
            type: "string",
            title: "Destination hostname",
            description:
              "Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver.",
            minLength: 1,
            maxLength: 253,
            pattern: "^[a-z0-9*.-]+$",
          },
          ports: {
            type: "array",
            items: {
              type: "object",
              required: ["from", "to"],
              properties: {
                from: { type: "integer", title: "Start port", minimum: 1, maximum: 65535 },
                to: { type: "integer", title: "End port", minimum: 1, maximum: 65535 },
              },
              additionalProperties: false,
            },
            title: "Port ranges",
            minItems: 1,
            maxItems: 16,
          },
        },
        additionalProperties: false,
      },
      title: "Network rules",
      maxItems: 16_384,
    },
  },
  additionalProperties: false,
} as const;
