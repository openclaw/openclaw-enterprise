import { isDeepStrictEqual } from "node:util";
import type { KubernetesObject } from "@kubernetes/client-node";
import type {
  CredentialDeploymentConfiguration,
  CredentialProjection,
  SandboxHarnessStatus,
} from "@openclaw-enterprise/contracts";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

export type LauncherStatus = {
  versions: Record<string, string>;
  released: boolean;
  challenge: string;
  materialProof: string;
  configHash: string;
  policyHash: string;
};
export type Readiness = SandboxHarnessStatus & { readonly staged?: unknown };

/** Accept only a launcher receipt for the exact admitted Sources and measured inputs. */
export function launcherStatus(
  report: Readiness,
  sources: string | readonly string[],
  policy: string,
  config: string,
) {
  const expected = [...new Set(typeof sources === "string" ? [sources] : sources)];
  let status: LauncherStatus | undefined;
  if (report.staged !== undefined) {
    const staged = asRecord(report.staged);
    const versions = asRecord(staged?.versions);
    const validatedVersions: Record<string, string> = {};
    const validVersions =
      versions !== undefined &&
      expected.length > 0 &&
      Object.keys(versions).length === expected.length &&
      expected.every((source) => {
        const value = Object.hasOwn(versions, source) ? versions[source] : undefined;
        if (typeof value !== "string" || !value.length) {
          return false;
        }
        validatedVersions[source] = value;
        return true;
      });
    if (
      !staged ||
      typeof staged.released !== "boolean" ||
      typeof staged.challenge !== "string" ||
      !/^[a-f0-9]{64}$/u.test(staged.challenge) ||
      typeof staged.materialProof !== "string" ||
      !/^[a-f0-9]{64}$/u.test(staged.materialProof) ||
      staged.policyHash !== sha256Hex(policy) ||
      staged.configHash !== sha256Hex(config) ||
      !validVersions
    ) {
      throw new Error("Strands Box launcher did not attest the admitted configuration.");
    }
    status = {
      challenge: staged.challenge,
      materialProof: staged.materialProof,
      released: staged.released,
      policyHash: staged.policyHash,
      configHash: staged.configHash,
      versions: validatedVersions,
    };
  }
  if (report.state === "failed" || (report.state === "serving" && !status?.released)) {
    throw new Error("Strands Box launcher is not held or released as expected.");
  }
  return status;
}

export function executionRelease(
  target: {
    name: string;
    namespace: string;
    labels: Readonly<Record<string, string>>;
    podName: string;
    podUid: string;
    configuration: CredentialDeploymentConfiguration;
  },
  status: LauncherStatus,
  account?: CredentialProjection["account"],
) {
  const { released: _released, materialProof: _proof, ...receipt } = status;
  const release = {
    ...receipt,
    sandboxId: target.configuration.targetRef.sandboxId,
    configurationId: target.configuration.configurationId,
    podUid: target.podUid,
    ...(account
      ? {
          account: {
            accountId: account.accountId,
            planType: account.planType,
            isFedramp: account.isFedramp,
          },
        }
      : {}),
  };
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: target.name + "-release",
      namespace: target.namespace,
      labels: target.labels,
      ownerReferences: [
        { apiVersion: "v1", kind: "Pod", name: target.podName, uid: target.podUid },
      ],
    },
    immutable: true,
    data: { release: JSON.stringify(release) },
  };
}

export function verifyExecutionRelease(
  existing: KubernetesObject,
  resource: ReturnType<typeof executionRelease>,
) {
  const owner = existing.metadata?.ownerReferences?.[0];
  if (
    existing.metadata?.deletionTimestamp ||
    existing.metadata?.ownerReferences?.length !== 1 ||
    owner?.apiVersion !== "v1" ||
    owner.name !== resource.metadata.ownerReferences[0]!.name ||
    owner?.kind !== "Pod" ||
    owner.uid !== resource.metadata.ownerReferences[0]!.uid ||
    asRecord(existing)?.immutable !== true ||
    !isDeepStrictEqual(asRecord(existing)?.data, resource.data)
  ) {
    throw new Error("Strands Box release differs from the retained execution.");
  }
}
