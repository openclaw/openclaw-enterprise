# TokenService Drivers

Both Drivers implement the [TokenService contract](../../../../../packages/contracts/src/drivers/token-service/index.ts).
Start with the selected Driver to see where it stores credentials and how it
renews them. Code that depends on one store lives in that Driver's directory.

| Driver    | Entry point                                  | Responsibility                                                                                                                                                                 |
| --------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OCC       | [`occ/driver.ts`](occ/driver.ts)             | Uses OCC's private secret store and renewal services.                                                                                                                          |
| OpenShell | [`openshell/driver.ts`](openshell/driver.ts) | Coordinates OCC records with Gateway Providers and Workspace Secrets. See the [OpenShell file map and enrollment walkthrough](openshell/README.md#where-to-change-the-driver). |

## Shared code

| File                                                             | Responsibility                                                                                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [`source-metadata.ts`](source-metadata.ts)                       | Builds the nonsecret fields of static, OAuth and GitHub App Sources, including consent details or verified repository IDs.          |
| [`codex-device-authorization.ts`](codex-device-authorization.ts) | Starts and polls Codex device login. Once the caller rechecks authorization, the selected Driver's `createSource` stores the grant. |
| [`github-app-issuer.ts`](github-app-issuer.ts)                   | Signs GitHub App requests and obtains installation tokens.                                                                          |
| [`github-app-source.ts`](github-app-source.ts)                   | Checks repository access for GitHub App Sources and validates stored installation credentials.                                      |
| [`source-maintenance.ts`](source-maintenance.ts)                 | Defines the GitHub renewal margin and reports scan progress and delivery failures for both Drivers.                                 |

For example, both Drivers call `buildOAuthSource` after consent. OCC creates
the Source in `ready`. OpenShell starts in `registering` so it can save the
Provider identity before enabling independent renewal. Each Driver decides
when to persist the record and where to keep the tokens.

The [Installation wiring](../../composition/token-service.ts) selects the Driver
and supplies its dependencies. The API schedules GitHub App renewal for both
Drivers. See [GitHub App custody](openshell/README.md#how-occ-renews-a-github-installation-token)
for the checks before updating a shared OpenShell Provider.
