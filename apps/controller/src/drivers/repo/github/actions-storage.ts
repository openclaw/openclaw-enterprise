// Keep this inventory stable for saved revisions. Both the network policy and
// the packaged log reader use these exact HTTPS origins.
const shards = [
  [0, 19],
  [30, 49],
  [100, 199],
] as const;

export const githubActionsStorageHosts = Object.freeze([
  "results-receiver.actions.githubusercontent.com",
  ...shards.flatMap(([first, last]) =>
    Array.from(
      { length: last - first + 1 },
      (_, index) => `productionresultssa${first + index}.blob.core.windows.net`,
    ),
  ),
]);
