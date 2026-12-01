import type { UncredentialedEgressBundle } from "@openclaw-enterprise/contracts";

// Changing this host inventory requires a new bundle ID; retain prior declarations for frozen revisions.
const STORAGE_SHARD_RANGES = [
  [0, 19],
  [30, 49],
  [100, 199],
] as const;

const destinations = Object.freeze(
  [
    "results-receiver.actions.githubusercontent.com",
    ...STORAGE_SHARD_RANGES.flatMap(([first, last]) =>
      Array.from(
        { length: last - first + 1 },
        (_, index) => `productionresultssa${first + index}.blob.core.windows.net`,
      ),
    ),
  ].map((host) => Object.freeze({ host, port: 443 })),
);

/** Sandbox-agnostic declaration of GitHub Actions log and artifact download hosts (HTTPS GET-only). */
export const GITHUB_ACTIONS_DOWNLOADS_V1: UncredentialedEgressBundle = Object.freeze({
  id: "github-actions-downloads-v1",
  purpose: "repository:actions-downloads",
  clientRole: "github-cli",
  requestPolicy: Object.freeze({
    type: "http",
    methods: Object.freeze(["GET"] as const),
    path: "/**",
  }),
  destinations,
});

export const GITHUB_ACTIONS_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set(
  GITHUB_ACTIONS_DOWNLOADS_V1.destinations.map(({ host }) => host),
);
