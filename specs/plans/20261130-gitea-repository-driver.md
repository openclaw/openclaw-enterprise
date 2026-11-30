---
rfc: ../rfcs/20261130-gitea-repository-driver.md
---

# Implementation plan for the Gitea Repository Driver

- **ID:** RFC-20261130-gitea-repository-driver
- **Delivery status:** In progress
- **Owner:** ceckert
- **Authority:** [Gitea Repository Driver RFC](../rfcs/20261130-gitea-repository-driver.md) and [RFC review](https://github.com/openclaw/openclaw-enterprise/pull/7690).
- **Source baseline:** `bbfe2b9f3cbab6ee6a487bdffa2a4dbaf56f40c8`

## Outcome and scope

The connected policy slice lets an Installation select the Gitea Backend and
Repository Driver, list registered repositories for a Namespace, and validate a
saved Agent selection. The Driver builds exact Git rules and checks the current
repository identity against a real Gitea server when called with an authorized
credential. The stock runtime refuses Gitea deployment before credential
delivery. Leave RFC goals G1 and G2 open until a supported real Agent completes
the protected workflow.

## Contract and source touchpoints

- [Gitea Driver](../../apps/controller/src/drivers/repo/gitea/index.ts) owns the
  registry, Source reference, repository ID, selected access, request rules, and
  HTTPS Gitea metadata check. A saved grant changes when its registered identity
  or scope changes.
- [Installation composition](../../apps/controller/src/composition/installation-config.ts)
  selects the exact Driver and Backend. The registry contains Source IDs. It
  contains no credential values.
- [OCC repository policy](../../packages/occ/src/repository-policy.ts) checks
  Namespace selection and saved grant identity. An unqualified Source-backed
  deployment returns a resource-state conflict.
- See the [operator reference](../../docs/reference/repository-credentials/gitea.md)
  and [Gitea policy flow](../../docs/flows/agent-repository-credentials/gitea-policy.md).

## Implementation

1. Load the Gitea Backend and Driver through Installation startup. Verify that
   repository selection fails for a mismatched Backend, foreign Namespace,
   changed grant, or requested write access outside the registered limit.
2. Connect policy selection to Agent discovery and saved configuration. Keep
   Source ID selection with the Installation-owned registry. Leave stock
   protected delivery unavailable while no sender can enforce the admitted
   HTTPS Git policy.
3. After choosing a compatible sender, invoke the Driver's repository identity
   check at the boundary that obtains authorized material from TokenService.
   Revalidate before activation and before reconfiguration. An identity mismatch
   prevents releasing the credential or opening a route.
4. Exercise clone, fetch, push, denial, and withdrawal through the genuine
   Dedicated Agent. Register the real Agent scenario in the QA matrix. Update
   the operator reference after verifying the supported combination.

## Verification

| Required outcome                           | Real check and prerequisites                                                                                                                                                                  | Result or remaining proof                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Namespace and profile policy               | Gitea policy conformance cases                                                                                                                                                                | Four focused cases passed.                                                                                                      |
| Repository recreation denial               | Driver probes two numeric IDs for one private path on disposable Gitea 1.27 over verified HTTPS                                                                                               | One pass, zero skips. Matching repository accepted, predecessor and invalid credential refused.                                 |
| Installed selection and stock refusal      | [Installation validation](../../tests/integration/sandbox-driver-startup-validation.test.ts) and [authenticated Agent API](../../tests/integration/repository-credentials-admission.test.mjs) | Discovery and save pass. Foreign repositories and disallowed writes are denied. Deployment returns 409 and creates no revision. |
| AC-1 and AC-2, runtime success and denials | Dedicated Agent, qualified sender, and disposable private repositories                                                                                                                        | Pending sender and real Agent QA.                                                                                               |
| AC-3, credential and route withdrawal      | Stop or withdraw an admitted Gitea grant in the real Agent workflow                                                                                                                           | Pending sender and real Agent QA.                                                                                               |
| AC-4, GitHub compatibility                 | Existing Repository Driver and credential regression suites                                                                                                                                   | Verify at the implementation branch head.                                                                                       |

## Open decisions

Select a sender that independently enforces HTTPS, exact origin and port,
repository path and Git service, and credential custody. Existing stock
OpenShell behavior can also admit matching plaintext requests on port 443.
The GitHub profile's exception does not qualify Gitea. The Repository Driver and
Sandbox/Credential Proxy maintainers must choose and verify a supported path
before deployment can succeed.

## Delivery record

- Gitea Driver policy and provider identity verification are in `26021fb2de86`.
  The provider probe proves Gitea metadata behavior. It leaves protected Agent
  Git operations and lifecycle qualification open.

## Manual Notes

## Changelog

- 2026-11-30 10:54: Record the connected Gitea policy slice and remaining transport qualification. (authoring-run/255467f3-ed51-49b1-9722-c395d7a439d3 - 26021fb2de86689a78b2df1251107c417ff7adda)
