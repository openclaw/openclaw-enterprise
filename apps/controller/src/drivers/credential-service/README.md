# CredentialService Drivers

Both Drivers implement the [CredentialService contract](../../../../../packages/contracts/src/drivers/credential-service/index.ts).
Each `SourceRegistrationInput` names one recipe. Template OAuth and GitHub use
`credentialClientId` to identify the application registration for renewal.
A public OAuth Client needs no secret. Static credentials and built-in device
login have no parent Client.

Start with the selected Driver to see where it stores credentials and how it
renews them. Code that depends on one store lives in that Driver's directory.

| Driver    | Entry point                                  | Responsibility                                                                                                                                                                 |
| --------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OCC       | [`occ/driver.ts`](occ/driver.ts)             | Uses OCC's private secret store and renewal services.                                                                                                                          |
| OpenShell | [`openshell/driver.ts`](openshell/driver.ts) | Coordinates OCC records with Gateway Providers and Workspace Secrets. See the [OpenShell file map and enrollment walkthrough](openshell/README.md#where-to-change-the-driver). |

## Shared code

| File                                                                     | Responsibility                                                                                                                      |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| [`source-metadata.ts`](source-metadata.ts)                               | Builds the nonsecret fields of static, OAuth and GitHub App Sources, including consent details or verified repository IDs.          |
| [`codex-device-authorization.ts`](codex-device-authorization.ts)         | Starts and polls Codex device login. Once the caller rechecks authorization, the selected Driver's `createSource` stores the grant. |
| [`github-app-issuer.ts`](../../connections/github-app-issuer.ts)         | Signs App JWTs and sends GitHub requests for discovery and Source issuance.                                                         |
| [`github-app-enrollment.ts`](../../connections/github-app-enrollment.ts) | Checks the approved repositories and permissions before a Source can serve an Agent.                                                |
| [`github-app-source.ts`](github-app-source.ts)                           | Validates stored installation credentials.                                                                                          |

For example, both Drivers call `buildOAuthSource` after consent. OCC creates
the Source in `ready`. OpenShell starts in `registering` so it can save the
Provider identity before enabling independent renewal. Each Driver decides
when to persist the record and where to keep the tokens.

The [Installation wiring](../../composition/credential-service.ts) selects the Driver.
For [GitHub discovery](../../connections/github-app-discovery.ts) after registration,
the Driver signs a short-lived App JWT with the Client key. OCC uses the JWT to
check installations and request a temporary token to list repositories.

With OCC custody, the API renews GitHub Source tokens.
With [OpenShell custody](openshell/README.md#how-openshell-renews-a-github-installation-token),
the Gateway issues and renews them. OCC retires deployment-created Sources for
both Drivers when their final references clear.
