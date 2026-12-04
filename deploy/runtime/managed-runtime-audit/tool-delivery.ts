import { readFileSync } from "node:fs";

export type ToolDelivery = "none" | "async" | "require_ack";

type ToolDeliveryBinding = {
  toolDelivery: ToolDelivery;
  source: "openclaw" | "codex";
  revisionId: string;
};

// Compute mounts this separately from the destination and token. Agent config,
// including a writable native configuration, cannot select a weaker guarantee.
export function readToolDelivery(): ToolDeliveryBinding | undefined {
  let bytes: string;
  try {
    bytes = readFileSync("/etc/openclaw-runtime-audit/tool-delivery.json", "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw new Error("Cannot read the managed runtime tool delivery setting.");
  }
  const value: unknown = JSON.parse(bytes);
  if (
    value !== null &&
    typeof value === "object" &&
    "toolDelivery" in value &&
    (value.toolDelivery === "none" ||
      value.toolDelivery === "async" ||
      value.toolDelivery === "require_ack") &&
    "source" in value &&
    (value.source === "openclaw" || value.source === "codex") &&
    "revisionId" in value &&
    typeof value.revisionId === "string" &&
    value.revisionId.length > 0
  ) {
    return { toolDelivery: value.toolDelivery, source: value.source, revisionId: value.revisionId };
  }
  throw new Error("Invalid managed runtime tool delivery setting.");
}
