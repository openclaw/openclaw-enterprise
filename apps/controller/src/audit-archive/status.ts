import { validArchiveLocationId } from "@openclaw-enterprise/occ";
import { fetchArchiveStatus, type ArchiveServiceStatus } from "./service.ts";

export interface ArchiveStatusConfiguration {
  readonly locationId: string;
  readonly url: string;
}

export function chartArchiveStatus(
  value: string | undefined,
): ArchiveStatusConfiguration | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      Object.keys(parsed).length === 2 &&
      "namespace" in parsed &&
      typeof parsed.namespace === "string" &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(parsed.namespace) &&
      "locationId" in parsed &&
      typeof parsed.locationId === "string" &&
      validArchiveLocationId(parsed.locationId)
    ) {
      return {
        locationId: parsed.locationId,
        url: `http://openclaw-enterprise-audit-archive.${parsed.namespace}.svc:8080/internal/audit-archive/status`,
      };
    }
  } catch {
    /* Do not expose environment values. */
  }
  throw new Error("OCC_CHART_AUDIT_ARCHIVE must identify the private archive status service.");
}

export type ArchiveStatus =
  | ArchiveServiceStatus
  | Readonly<{
      state: "disabled";
      locationId: null;
      availableBytes: null;
      totalBytes: null;
      usedBytes: null;
      progress: null;
    }>;

export function archiveStatus(
  configuration: ArchiveStatusConfiguration | undefined,
): Promise<ArchiveStatus> {
  return configuration === undefined
    ? Promise.resolve({
        state: "disabled",
        locationId: null,
        availableBytes: null,
        totalBytes: null,
        usedBytes: null,
        progress: null,
      })
    : fetchArchiveStatus(configuration.url, configuration.locationId);
}
