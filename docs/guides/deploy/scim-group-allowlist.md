# Limit which Groups a SCIM directory can manage

Use the allowlist to choose which Groups your [SCIM directory](scim-users.md)
can create, change or delete.
**Removing a Group from the list leaves its memberships and grants in place.**
Revoke unwanted access before you remove the name.

## Choose how to identify each Group

A pin checks the ID supplied by the authenticated directory. Use the
immutable ID of the source Group.

| Approval                                           | What OCE permits without the source ID                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Name and `externalId` (pinned)                     | No Group writes.                                                                         |
| Pinned with `allowRemovalsWithoutExternalId: true` | Member removals, Group deletion and a PATCH that repeats the current name and target ID. |
| Name only                                          | Creation, membership changes and deletion, subject to any stored ID.                     |

Before allowing writes without the ID, restrict each name to **one verified
directory object in every channel that shares the SCIM credential**.
A mistaken mapping can remove members or delete the wrong Group.
With name approval, it can also grant access.

[PingFederate's SCIM Provisioner omits Group `externalId`](https://docs.pingidentity.com/integrations/scim/pf_scim_connector_user_and_group_management.html).
For a new Group, you can use name approval if each channel selects only
the intended object, for example by its LDAP `entryUUID`. If OCE must
enforce a pin, use a client that sends the ID. Changing to name approval
still requires PUT to preserve any ID that OCE already stores.

## Configure the allowlist

Review existing Group links, members and grants first. If Groups are
already syncing, pause the connector and select **Disable group provisioning**.

Set `auth.scim.groupAllowlist` in Helm or pass the same array as JSON in
`OCC_SCIM_GROUP_ALLOWLIST`. Use `[]` to block all Group writes. Omit the
setting to allow all Groups.

```yaml
auth:
  scim:
    groupAllowlist:
      - Reviewers
      - displayName: Editors
        externalId: directory-editors
        allowRemovalsWithoutExternalId: false
```

`Reviewers` needs only a name match. `Editors` is pinned to
`directory-editors`. Names and `displayName` filters match exactly
after trimming. The first push of a new Group creates an Installation
Group. A push returns `409` if the name is reserved or collides with
an existing Installation Group. OCE ignores case and surrounding
whitespace when checking for a collision with a current display name.

For a pinned Group, send the source ID with each write.

- Include `externalId` in POST and PUT.
- PATCH can include
  `{"op":"replace","path":"externalId","value":"directory-editors"}`.
- For DELETE, encode the ID with `encodeURIComponent` and send it in
  `X-OCC-SCIM-External-Id`. Forward this header. OCE checks it even
  for Groups without a pin.

Never copy the target's ID as proof or reuse a fixed header across
Groups. Reads hide the pin unless you filter by that ID.

### Allow withdrawals without the ID

If the connector omits the ID on withdrawals, you can set
`allowRemovalsWithoutExternalId: true` for that Group. OCE accepts
a removal-only PATCH, a PUT with an explicit subset of current members,
or a bodyless DELETE. A PATCH can also repeat the current name and
target ID. The profile must stay unchanged. Creates, renames and explicit adds
still need the source ID. This includes an `add` for an existing member.

OCE checks the current directory link and stored pin, rejects a conflicting
ID and logs `details.externalIdOmitted` for each change made without the ID.

## Grant a Role to an approved Group

Use the Group's original name in [Installation IAM](../../reference/authorization/default-users.md#installation-iam-configuration)
before or after first sync.

```yaml
iam:
  roles:
    - id: reader
      permissions: ["namespace:read"]
  roleBindings:
    - group: { scim: Editors }
      role: reader
      scope: { namespace: default }
```

OCE adds this binding after SCIM creates the Group under the allowlist.
New bindings require the current name and any configured pin to match.
A string value for `group` selects a local Group.

If you keep this binding after unlisting `Editors`, later changes to
`reader` still apply to its members. For example, adding `preset:create`
to `reader` lets those members create Presets in `default`.

If SCIM adopted a local `writers` Group and renamed it to `Authors`,
keep `group: writers` for grants you want to retain. The selector
`{ scim: Authors }` does not refer to that Group.

## Verify access after removal

Once all API replicas use the new policy, enable Group provisioning
and resume the connector. Verify the OCE target ID and roster against
the directory.

1. Use a disposable Group and test user. Grant the user `namespace:read`
   in one Namespace only through this Group. Grant read access to a second
   Namespace independently.
2. Sign in as that user. Expect `200` from the OCE API's
   `GET /namespaces/{id}` for both Namespaces.
3. Remove the member through your connector. After OCE acknowledges the
   removal, send new requests in the same session. Expect `403` for the
   first Namespace and `200` for the second. A request authorized before
   the removal can still finish afterward.
4. Add the member back and confirm both requests return `200`. Delete the
   populated Group through your connector. Repeat the checks in step 3.

To test revocation by an operator, repeat steps 1 and 2. Leave the test
user in the Group. Remove the Role binding and restart the API and worker
with that policy on every replica. Check the responses in step 3 in the
existing session and after a fresh sign-in. The SCIM response to
`GET /Groups/{id}` should still include the user.

If the user keeps read access to the **same** Namespace through another
Group, verify a permission unique to the test Group. For example, in a
ready test Namespace, grant `preset:create` only through the Group. Create
an empty Preset as the test user. After removal, try creating a second
Preset in the same session. Expect `403`. An Owner binding on the first
Preset can still allow access to that Preset.

If the connector sees a timeout or `503`, check the roster and effective
access. A failed deletion can leave the Group's grants active. Before
retrying, verify that the original SCIM Group ID still belongs to the
intended directory Group.

If unexpected access remains, [check what the provider sent and reconcile
the rosters](scim-users.md#recover-when-a-former-member-still-has-access).

If an earlier test build enrolled someone into a deleted Group through
OIDC sign-in, upgrading leaves the membership record in the database.
It no longer grants access. Repeat the two GET requests with that
person's existing session and after a fresh sign-in.

An older build can grant access through this membership again.
During [restore](scim-users.md#upgrade-and-restore), check for bindings
and OIDC rules that refer to the deleted Group. Remove its bindings and
its ID from those rules. Keep other Group IDs in the same rules. Verify
access before reopening ingress.

If SCIM previously adopted a local Group, DELETE returns it to local
management. Its local bindings remain, and an OIDC rule can grant
membership again at sign-in. To withdraw that access too,
[retire the mapping](./oidc-operations.md#retire-a-group-mapping).

### If PingFederate stops sending updates

Check PingFederate's `provisioner.log` for `DuplicateKeyException`.
With SCIM Provisioner 1.9.0.1, User deactivations can stop reaching
OCE if PingFederate misses the reply to a Group deletion and LDAP
reuses that distinguished name with a new `entryUUID`.

Check each pending deactivation in OCE. If a leaver is still active, confirm
that the source account is disabled or removed. Match the OCE User's ID
and `externalId` to the original provisioning record. With a valid SCIM
credential, send this body to `PATCH /Users/{id}` as `application/scim+json`.

```json
{
  "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  "Operations": [{ "op": "replace", "path": "active", "value": false }]
}
```

Confirm that `GET /Users/{id}` returns `active: false`.

If OCE first synced the deleted Group under the allowlist, its name
stays reserved. Choose a distinct approved name for the replacement
and review its grants. Before renaming an LDAP Group, check which
other applications select it by name.

Check each pending membership removal against the directory. Verify
that the next change from PingFederate reaches OCE.

## Rename or remove an approved Group

To rename Editors, leave its entry in place and approve the new name
with the same source ID.

```yaml
- displayName: Senior Editors
  externalId: directory-editors
```

Supply that ID on rename. Verify the target ID and members before
unlisting the old name. Keep `Editors` in the binding. The original
spelling stays reserved. A Group separately approved as `editors` does
not inherit the `Editors` binding. Without an original source ID,
create a new Group and review its access separately.

To withdraw a Group's grants, remove the members or bindings and
verify loss of those permissions **before** unlisting the Group.
