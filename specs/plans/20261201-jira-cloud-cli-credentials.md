---
rfc: ../rfcs/20261201-jira-cloud-cli-credentials.md
---

# Implement Jira Cloud CLI credentials for managed plugins

- **ID:** RFC-20261201-jira-cloud-cli-credentials
- **Delivery status:** In progress
- **Owner:** eranco74
- **Authority:** [Jira Cloud CLI credential proposal](../rfcs/20261201-jira-cloud-cli-credentials.md)
- **Source baseline:** `637ad46e5547832515bdcfee75655fc424e86009`

## Outcome and scope

An authorized dedicated OpenClaw Agent can read and change Jira Cloud work through the pinned managed `jira-cli`. The first release admits the CLI's GET, POST, PUT, and DELETE requests on its reviewed API roots, intersected with the selected Connection Template. The [RFC acceptance criteria](../rfcs/20261201-jira-cloud-cli-credentials.md#acceptance-criteria) own success, denial, withdrawal, and package proof.

## Contract and source touchpoints

The existing `static` Template owns exact destinations. The Plugin deployment contract records `authorizationStyle` with the selected placeholder environment. The [managed catalog](../../apps/controller/src/drivers/plugin/managed-catalog.ts) owns release validation; the Jira Plugin policy owns site validation, nonsecret worker settings, and reviewed requests. The [OpenShell Credential Proxy](../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts), shared Provider profile code, and Sandbox policy own Basic placeholder substitution and readiness. Compute installs and verifies the executable and token-free configuration file, then projects the Driver-declared settings into the native worker Configuration. Platform code composes the Driver's declarations without Jira-specific branches.

## Implementation

1. Reuse the existing `static` Template API and exact destination rules. Remove the obsolete `static_basic` migration and tests; no Template schema change is needed.
2. Extend credential projections with optional `authorizationStyle`. Allow Basic only for Plugin bindings, configure OpenShell's Basic Provider profile, and fail closed on unsupported Proxy or Sandbox implementations. Reject Agent Configuration values that override projected Plugin credential names.
3. Add a versioned Jira package, pinned amd64 and arm64 CLI artifacts, token-free CLI config, and Gateway skill. Add a Jira Plugin Driver policy that validates the selected site, declares its nonsecret worker settings, and admits the pinned CLI's read and write requests through existing Sandbox HTTP rules. Project those settings into the native worker Configuration without the token.
4. Reuse the existing exclusive `openshell-optional-plugin-withdrawal` OpenShell Agent scenario for Jira reads, writes, wrong-site and unreviewed-path denials, and in-place Source withdrawal (AC-4). Add a separate stop, clear-selection, and redeploy check for plugin disablement (AC-5); its QA matrix and OpenShell manifest entries are already registered.
5. Update the current Plugin, Source and Agent flow documentation and the operator setup procedure. No new control-plane environment variables or IAM actions are needed.

## Verification

| Required outcome             | Real check and prerequisites                                                                                                                                              | Result or remaining proof                                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package integrity            | Build both runtime platforms; compare release, archive, binary, config, and skill digests                                                                                 | Earlier artifact checks are recorded below under Delivery record. Re-run against the refreshed source and package before claiming current qualification.                                                                                                                                                                                   |
| Authorized read and write    | `tests/integration/openshell-optional-plugin-withdrawal-real.test.ts` runs the Jira CLI through a real Dedicated OpenClaw Agent and synthetic Jira receiver.                  | The last OpenShell attempt on `ea513ac1b689d02d96c2bae6d38198dff7dc9a27` returned `409 RESOURCE_CONFLICT` at deployment. The fixture leaves `sandbox.gateway` empty, so Basic admission has no HTTPS guard endpoint and refuses deployment. The Agent and CLI did not start; the Jira receiver recorded no request. Rerun with the real guard endpoint. |
| Request denial               | Same Agent and Sandbox: wrong site, unsupported path, and environment collision; verify no credentialed request reaches an unapproved destination                        | The scenario contains wrong-site and unreviewed-path assertions, and conformance tests cover Configuration collision and Template narrowing. The last runtime run stopped before the Agent started, so real-runtime denial proof remains pending.                                                                                               |
| Source withdrawal            | Keep the Jira-enabled Agent revision active, withdraw its Source, verify Provider removal, then start a fresh worker and check that the CLI cannot receive the credential | The scenario contains in-place withdrawal, Provider removal, and fresh-worker checks. The last runtime run stopped at deployment, so none of these Agent outcomes were reached.                                                                                                                                                              |
| Plugin disablement           | Stop the active revision, clear the Jira selection, deploy a new revision, and verify the binding and Provider are absent                                                     | The real Agent scenario does not yet cover this separate lifecycle. Add the Stop, clear-selection, and redeploy check required by AC-5.                                                                                                                                                                                                      |
| Regression and static checks | Focused Plugin, Credential Proxy and deployment policy tests; `pnpm typecheck`, lint, format, workspace, OpenAPI, docs and flow checks                                     | The focused local suite passed 157 tests; two native initializer checks skipped because `OCC_TEST_RUNTIME_IMAGE` was not set. Lint, typecheck, format, workspace, OpenAPI, docs, docs-length, and flow checks passed on source revision `ff8a04cf9f6afd30b4791ec905695138746ac07f`. The real OpenShell Agent run remains unverified. |

The Agent workflow needs an approved Jira site and token Source. Test live writes only on a disposable issue. Do not use a shared cluster, database, or credential for tests without the authorization required by [Contributing](../../CONTRIBUTING.md#before-changing-code).

The upstream refresh preserves the already-reviewed generic static Template model. It adds an optional `authorizationStyle` to the saved credential projection; missing values remain Bearer for older revisions. No database migration is planned. The real Agent test is registered in the QA matrix and OpenShell suite. Earlier attempts hit sandbox DNS timeouts and stale supervisor identity. The latest attempt on `ea513ac1b689d02d96c2bae6d38198dff7dc9a27` stopped at deployment with `409 RESOURCE_CONFLICT`: the fixture sets `sandbox.gateway` to an empty object and leaves the required HTTPS guard endpoint unset. Basic admission rejects the deployment; the Agent did not start and the synthetic Jira receiver recorded no request. This does not prove Jira CLI execution in an Agent sandbox. The runtime test still needs a real guard endpoint and a separate AC-5 Stop, clear-selection, and redeploy check.

The PostgreSQL mode constraint initially accepted a static Template with a NULL authentication mode. The new regression test failed against that constraint and passed after the fix. The corrected native catalog and logical-restore aliases were measured on PostgreSQL 18.6; all 61 selected migration, restore, and constraint checks passed.

## Delivery record

[RFC review PR #7761](https://github.com/openclaw/openclaw-enterprise/pull/7761) was opened before implementation. The earlier branch contains the Jira package, CLI policy, setup guide and a Basic Template migration. The current upstream already provides generic static Templates, so this refresh removes the duplicate mode and updates the Plugin projection and OpenShell profile. The prior standalone CLI, live-read, package and PostgreSQL results are historical evidence only; they have not been repeated against this source baseline. The registered real OpenShell Agent scenario remains unverified on this source baseline.

## Manual Notes

## Changelog

- 2026-12-03: Rebase onto upstream `main` at `7040a116` and rerun the focused local suite (157 passed, 2 skipped; tested source revision `ff8a04cf9f6afd30b4791ec905695138746ac07f`).

- 2026-12-03: Record the OpenShell deployment refusal and focused test results on the rebased branch. (source revision `f8c4114f1430abb4b97d9954aba14d040a71a750`)

- 2026-12-03 14:47: Address HTTPS admission, token scope, and separate withdrawal and disablement checks. (authoring-run/b5622627-9519-4008-afab-0bfd3fb5878c - a1c064e1813382ea0ac3cfb5a4795f604a2b9bb5)
- 2026-12-03 10:56: Reuse existing OpenShell Agent Jira workflow coverage and clarify refreshed-source execution remains pending. (authoring-run/a1bec5f1-6e27-4860-8723-9dd20a96e322 - 25512c07b6d3dab2ec2334e6a66b9556be3c0cef)
- 2026-12-03 10:51: Rebase the plan on upstream generic static Templates and record Basic placeholder delivery in the Plugin projection. (authoring-run/6b5b636f-075d-40cf-b12b-b7c124249b86 - 25512c07b6d3dab2ec2334e6a66b9556be3c0cef)

- 2026-12-01: Match the CLI's `update.summary` edit payload and verify standalone writes against a loopback receiver.
- 2026-12-01: Fix noninteractive issue creation in the bundled config, track synthetic issue writes, and record the local Podman build failure.
- 2026-12-01: Expand the first release to the pinned Jira CLI's read and write methods; add synthetic write and denial checks.
- 2026-12-01: Close the NULL static authentication mode gap and requalify PostgreSQL catalogs.
- 2026-12-01 12:01: Record the authorized live CLI read and search. (authoring-run/d252ef9e-a48f-4c43-ae97-b53004e97f2e - 45602e04cdc880c90d1dfc93c77e2272dcbcc036)
- 2026-12-01 11:54: Record the revised migration, logical restore, and ARM64 CLI results. (authoring-run/d252ef9e-a48f-4c43-ae97-b53004e97f2e - 45602e04cdc880c90d1dfc93c77e2272dcbcc036)
- 2026-12-01 11:25: Record implementation progress and checked evidence. (authoring-run/d252ef9e-a48f-4c43-ae97-b53004e97f2e - 45602e04cdc880c90d1dfc93c77e2272dcbcc036)
- 2026-12-01: Created the plan from the inspected source baseline.
