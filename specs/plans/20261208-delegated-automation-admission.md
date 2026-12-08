---
rfc: ../rfcs/20261208-delegated-automation-admission.md
---

# Implementation plan: Verify delegated automation starts

- **ID** RFC-20261208-delegated-automation-admission
- **Delivery status** In progress
- **Owner** OCC native browser and OpenClaw Gateway maintainers
- **Authority** [Verify delegated automation starts in OCC](../rfcs/20261208-delegated-automation-admission.md)

## Outcome and scope

An OCC teammate can save a native prompt automation that runs at its scheduled time after disconnect and Gateway restart. OCC rechecks the original teammate's current access to the job's Agent for every start.

## Implementation

1. Extend [native browser admission](../../apps/controller/src/http/native-admin.ts) to issue original-requester references. Implement their verification in the controller with current Agent authorization and audit. Extend [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) to configure and authenticate the private route for the Gateway Pod.
2. Extend [OpenClaw #215224](https://github.com/openclaw/openclaw/pull/215224) to save the reference and use it in scheduled-launch admission. Keep the saved scopes as a ceiling.
3. Update the [native access reference](../../docs/reference/agent-native-admin.md), [guide](../../docs/guides/deploy/native-admin.md), and [flow](../../docs/flows/agent-native-admin.md) when the feature is available.

## Verification

| Required outcome                         | Check                                                                                                                                              | Status                                 |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Browser save, then scheduled execution   | AWS Crabbox k3d, real OCC, Chromium, Keycloak, and an authorized model. Sign out the creator and replace the Gateway Pod before the due time.      | Passed for an embedded OpenClaw Agent  |
| Same job refuses after access withdrawal | Delete the exact binding in the same environment. Observe the next schedule occurrence, OCC denial, and no model execution.                        | Passed for the same embedded Agent job |
| Caller and dependency boundaries         | Cross-Agent and stale revision integration cases. Check verifier unavailability and run the existing native browser and Gateway scheduling suites. | Pending                                |

## Delivery record

The RFC and OCC implementation are open in [OCE #8481](https://github.com/openclaw/openclaw-enterprise/pull/8481). The companion implementation uses the existing private runtime TLS receiver and has a separate verification credential. The initial [AWS proof](https://github.com/openclaw/openclaw/pull/215224#issuecomment-7504959960) used environment-based verifier settings. The same proof comment tracks the repeat with managed Gateway configuration. A compatible Gateway rollout remains pending.

## Manual Notes

## Changelog

- 2026-12-08: Defined the two-repository delivery and required AWS proof.
