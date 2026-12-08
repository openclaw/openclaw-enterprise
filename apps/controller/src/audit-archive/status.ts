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

/** One comparable capacity sample per API process; request frequency cannot grow memory. */
export class ArchiveCapacitySamples {
  private previous:
    { locationId: string; total: number; available: number; at: number } | undefined;
  private rate: number | null = null;
  private window: number | null = null;

  observe(status: ArchiveStatus, at: number) {
    let estimatedDaysLeft: number | null = null;
    if (
      status.state !== "available" ||
      status.locationId === null ||
      status.totalBytes === null ||
      status.availableBytes === null
    ) {
      this.previous = undefined;
      this.rate = null;
      this.window = null;
    } else {
      const previous = this.previous;
      if (
        !previous ||
        previous.locationId !== status.locationId ||
        previous.total !== status.totalBytes ||
        at < previous.at
      ) {
        this.rate = null;
        this.window = null;
        this.previous = {
          locationId: status.locationId,
          total: status.totalBytes,
          available: status.availableBytes,
          at,
        };
      } else if (at - previous.at >= 60_000) {
        this.window = (at - previous.at) / 1000;
        const consumed = previous.available - status.availableBytes;
        this.rate = consumed > 0 ? consumed / this.window : null;
        this.previous = {
          locationId: status.locationId,
          total: status.totalBytes,
          available: status.availableBytes,
          at,
        };
      }
      if (this.rate !== null) {
        const days = status.availableBytes / this.rate / 86400;
        if (Number.isFinite(days)) {
          estimatedDaysLeft = days;
        }
      }
    }
    return {
      ...status,
      capacityScope: "filesystem" as const,
      estimatedDaysLeft,
      sampleWindowSeconds: this.window,
      estimateScope: "controller_process" as const,
    };
  }
}
