// Candidate Installations for the Kubernetes Compute cluster exclusions that the
// installed controller refuses and the selected controller requires. The profile
// preview (scripts/upgrade-production) and the native helper
// (scripts/upgrade-production-images) each decide these cases, so both suites read
// this table and must reach the same answer.

type Settings = Record<string, unknown>;

type PluginRegistration = { id: string; configuration: Record<string, string> };

export type ExclusionCandidateCase = {
  name: string;
  // Merged into drivers.compute.configuration of the baseline and of the candidate.
  baseline: Settings;
  candidate: Settings;
  // Another supported candidate change selected together with the exclusions.
  plugin?: {
    baseline: PluginRegistration | PluginRegistration[];
    candidate: PluginRegistration[];
  };
  allowed: boolean;
};

export const clusterExclusions = ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"];

const network = { gatewayPort: 8080 };
const excluded = { ...network, excludedCidrs: clusterExclusions };
const channelEgress = { gatewayName: "channel-egress", excludedCidrs: clusterExclusions };

export const exclusionCandidateCases: readonly ExclusionCandidateCase[] = [
  {
    name: "added alone",
    baseline: { network },
    candidate: { network: excluded },
    allowed: true,
  },
  {
    name: "added with the hosted catalog selection",
    baseline: { network },
    candidate: { network: excluded },
    plugin: {
      baseline: [{ id: "codex-plugin", configuration: { catalogSource: "openai-curated" } }],
      candidate: [{ id: "codex-plugin", configuration: { catalogSource: "hosted" } }],
    },
    allowed: true,
  },
  {
    name: "added with a wrapped Plugin Driver registration",
    baseline: { network },
    candidate: { network: excluded },
    plugin: {
      baseline: { id: "occ-plugin", configuration: {} },
      candidate: [{ id: "occ-plugin", configuration: {} }],
    },
    allowed: true,
  },
  {
    name: "added with a changed network setting",
    baseline: { network },
    candidate: { network: { ...excluded, gatewayPort: 8081 } },
    allowed: false,
  },
  {
    name: "added with another new network setting",
    baseline: { network },
    candidate: { network: { ...excluded, pluginStatusProxySourceCidrs: ["192.0.2.99/32"] } },
    allowed: false,
  },
  {
    name: "added with a new network mapping",
    baseline: {},
    candidate: { network: { excludedCidrs: clusterExclusions } },
    allowed: false,
  },
  {
    // Compute saves a digest of the exclusions when it admits a deployment.
    name: "changed",
    baseline: { network: excluded },
    candidate: { network: { ...network, excludedCidrs: ["10.42.0.0/16"] } },
    allowed: false,
  },
  {
    name: "removed",
    baseline: { network: excluded },
    candidate: { network },
    allowed: false,
  },
  {
    // The selected controller already reads these ranges, so a second list would change them.
    name: "added beside channel egress exclusions",
    baseline: { network, runtime: { channelEgress } },
    candidate: { network: excluded, runtime: { channelEgress } },
    allowed: false,
  },
];
