---
rfc: index.md
---

# Read one resource by ID

This proposed amendment extends the [HTTP request match](installation-credential-ownership.md#prepare-an-agent-revision) for a reviewed operation. A Dedicated OpenClaw Agent can list Gmail messages and learn an ID after deployment. Its next request needs the same account on `GET /gmail/v1/users/me/messages/{id}`. The collection alone excludes that request. A subtree also permits the separate attachment endpoint.

## Proposed decision

Allow a single final `{hex64}` segment in a compiled HTTP path. It matches 1 through 16 ASCII hexadecimal digits, in either case. Google describes the [Gmail API message ID](https://developers.google.com/workspace/gmail/imap/imap-extensions#access_to_the_gmail_unique_message_id_x-gm-msgid) as the hex form of an unsigned 64-bit number. Leave IDs outside this subset unavailable. The [numbered path proposal](https://github.com/openclaw/openclaw-enterprise/pull/7940) covers decimal numbers. Share its matching and qualification logic when both changes are present.

The Plugin Driver can request this match only for the reviewed Gmail v1 `users.messages.get` operation on `gmail.googleapis.com:443`, with the literal user `me` and the pinned `gog` executable. Keep list as its own exact GET. The caller supplies the ID on each read. A grant covers **any matching message ID** within the account's permissions. It does not require proof of a prior list. Keep other parameterized operations unavailable.

OpenClaw Control Plane (OCC) intersects the Plugin requests with the authorized Source's current Connection Template, the network ceiling and the approved deployment policy. An exact collection destination permits list alone. An exact matching child permits only that particular ID. A covering subtree can permit both operations. An existing broad Template can therefore enable reads on the next deployment. Running revisions keep their saved requests. To allow list alone, use the exact collection path. No intersection can introduce a new method or a descendant. A subtree rooted at a particular matching ID intersects the read at that ID alone. Check the whole set when detecting overlaps. Reject any broader or ambiguous authority, including collisions with reserved operations. Public discovery remains network-only, even on the same host.

### What the grant permits

A message read covers every representation Google returns for the admitted request. For example, `format=raw` can return MIME content, including attachment bytes. Denying the separate attachment URL cannot hide those bytes. A caller that needs metadata alone cannot rely on a CLI flag, a requested OAuth scope or this route. Keep the operation unavailable if authorization requires query, header or body checks the selected pair cannot enforce. Google enforces the token's actual permissions.

OpenShell checks the normalized path and can rewrite equivalent spellings before forwarding. Its executable rules can also match descendant processes. Account for both when authorizing a route.

Use verified HTTPS. Stock OpenShell 0.1.11 can also relay plaintext on port 443. This proposal does not relax any transport requirement. Reject a deployment that requires a guarantee the selected Drivers cannot provide. Qualification must check the request Google would receive after normalization, including escaped separators, traversal, method overrides and redirects. A denied operation must never reach an upstream with a credential.

## Interface changes

### APIs

No new operation or caller input. Administrator destinations keep exact paths and terminal subtrees. Readers of a compiled revision can see the new terminal segment.

### IAM

No changes. Both the deployer and the Agent service principal need permission to operate the exact Source.

### Database entities

Keep the existing revision and binding records. Extend PostgreSQL validation of saved request paths, coverage and overlap together with [the shared matcher](../../../packages/contracts/src/deployment-request-match.ts). Save the admitted selector once. The client supplies the message ID at request time. OCC does not store it in the revision.

### Driver contracts

The Plugin description, Sandbox network rule and Credential Proxy injection rule must agree on the complete match. Qualify both enforcing Drivers before saving a revision. If either cannot enforce the operation, keep it unavailable. Reject an explicit unsupported requirement. Never substitute a subtree or silently drop a restriction.

For OpenShell, evaluate a finite set of exact widths. For each width, repeat the character class `[0-9a-fA-F]` in **both** the Provider endpoint and HTTP rule. The endpoint and HTTP matchers interpret wildcards differently. Explicitly deny HEAD where OpenShell would infer it from GET. Verify the effective policy for the selected Provider and executable before activation. Apply the same checks on retry, update and withdrawal. Refuse missing, broadened or conflicting routes. Each TokenService keeps its existing custody and renewal responsibilities.

## Simplifications

If either Driver cannot enforce the ID match, keep an independently authorized list request available. Saving a literal ID after each list would require another deployment for each new message. A standalone Google middleware would duplicate admission and require a second enforcement service. Reuse ordinary Source delivery and restrict the supported operation instead.

## Acceptance Criteria

- Exercise save, deployment, persisted validation and policy readback. Check the boundary lengths, literal narrowing, overlapping grants, reserved paths and unsupported Drivers. Preserve an independent list grant when detail access is unavailable.
- On a real Dedicated OpenClaw Agent without the guard, list and read a returned ID with OCC custody. Repeat with OpenShell custody. Verify the matching tool result and that discovery receives no credential.
- Verify denials for another method, a write, another user, extra segments and the attachment endpoint. Use an inert destination for write probes and record zero upstream requests. Withdraw the account and verify that the previously permitted read fails.

Track separate results and remaining limits in [#8123](https://github.com/openclaw/openclaw-enterprise/issues/8123). The proposed message read still needs implementation and live qualification.
