# Team inference enrollment

**Synthetic testing only.** Stock OpenShell cannot prove ownership of both native
writes across a Workspace or profile replacement. OCE refuses enrollment with
`503` before creating a Source when the TokenService lacks this capability.
An approval or a confirmed receipt cannot enable inference.

## Request enrollment

A signed-in Installation administrator needs `credential_source:create` in
the ready Namespace. [Register the Client and approve its destination](../connection-templates.md).
Then [create a Source](../api.md#post-namespacesnamespaceidcredential-sources) with
`type: "oauth2-client-credentials"`, `name`, `clientId` (the OCE Client ID),
`connectionTemplateId`, `templateVersion` and the approved `scope`.
Supply no secret, token URL or model.

## Recover an interruption

OCC records the original actor, Source ID, grant, store, Workspace and two
request IDs. It commits each dispatch marker before the corresponding write.
A crash between that commit and the write can leave the result unknown.

The same actor can repeat the identical request. OCC rechecks current authority
and placement. For an unconfirmed dispatch, the Driver may look up an
authenticated result for the original request. It must never replay the write
or adopt an object by name. Without that proof the Source stays pending.

A `202` response contains metadata only. Read the Source to check its status.

| Reason               | Last confirmed step                                 |
| -------------------- | --------------------------------------------------- |
| `profile_pending`    | OCC reserved the Source.                            |
| `provider_pending`   | The original profile was confirmed.                 |
| `activation_pending` | Both the profile and empty Provider were confirmed. |

After both confirmations, OCC can ask a qualified TokenService for read-only
proof of a successful app exchange. If the Source is still registering and
the TokenService lacks this capability or returns no proof, OCC returns
`202` with `activation_pending`. A lost reply never authorizes another write.

A `201` response with `state: ready` means the exchange was usable when OCC
checked it. OCC records the generation, start time and usable deadline of the
first exchange it verifies. The deadline is the original exchange start plus
the issuer's lifetime minus the clock skew required by the TokenService and Proxy.

Repeating POST for a ready Source returns `409` if current proof is missing or
expired. A newer valid exchange can confirm readiness without replacing the
first receipt. If the proof read fails, POST can return `503`. GET reports
the saved enrollment state. It can still show `ready` after the token expires.

Enrollment grants no IAM permissions. Agent delivery, rotation and deletion
remain blocked. Sources retain their Client and Template references. A conflicting receipt or
concurrent update can return `409`. Check status before repeating the request.
Do not delete or recreate objects in the Gateway to clear a pending operation.
