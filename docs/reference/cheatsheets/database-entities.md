# Database entities cheat sheet

Tables use the `occ` schema. See the
[database schema](../../../packages/occ/src/state/postgres-schema.ts),
[repository credentials](../../../migrations/0025_repository_credentials.sql)
and [platform repositories](../platform-repositories.md).
For `drizzle.__drizzle_migrations`, see
[migration history](../settings/operations.md#migration-history).

## Platform resources

### `installation`

Stores the single OCC Installation record.

- `github_policy_version` guards concurrent GitHub approval changes.
- `agent_interact_pending` requires [startup verification](../authorization/default-users.md#how-occ-applies-the-configuration) after migration.
- `id`
- `name`
- `created_at`

### `installation_agent_system_prompt`

Stores the [Agent prompt override](../settings.md#agent-system-prompt).

- `installation_id`, `template`, `updated_at`, `updated_by`

### `installation_network_policy_ceiling`

Stores the Installation's versioned [network policy ceiling](../sandbox-policies.md#installation-ceiling).

- `installation_id`
- `version`
- `rules`
- `updated_at`
- `updated_by`

### `namespaces`

Tracks Namespaces and Kubernetes namespace assignments.

- `id`
- `name`
- `existing_namespace`
- `status`
- `created_at`
- `deleted_at`
- `participants_ran`
- `cleanup_owner`

### `agents`

Stores Agent drafts, desired state and selected version.

- `id`
- `namespace_id`
- `name`
- `configuration_id`
- `model_provider_id` (optional Installation provider for the next deployment)
- `backend_id`
- `execution_mode`
- `platform_drivers` (draft IDs), `platform_state` (last published detach, audited stop and withdrawals)
- `gateway_managed_mode`
- `network_proxy_url`
- `network_proxy_credential_source_id`
- `plugins`
- `plugin_driver` (registered ID and implementation that admitted the saved selections)
- `plugin_approvers`
- `repository_bindings`
- `repository_access` (default and explicit per-repository overrides)
- `service_principal_id`
- `harness_auth`
- `harness_auth_service_account_id`
- `harness_auth_credential_source_id`
- `credential_sources` (every bound credential source)
- `active_revision_id`
- `predecessor_replacement` (nullable JSONB with the predecessor and candidate
  revision IDs and the `pre-stop` or `stopping` phase). See the
  [common stop boundary](../agents/planned-replacement.md#common-stop-boundary).
- `desired_runtime_state`
- `sandbox_policy_editing`
- `status`
- `created_at`

### `sandbox_policies`

Stores one Agent-owned desired network policy with versioned application evidence.
See [per-Agent policies](../sandbox-policies.md).

- `id`
- `namespace_id`
- `agent_id`
- `version`
- `document` (additions, pending/latest application, last confirmed live version)

### `plugin_releases`

Retains an immutable [imported plugin release](../agent-plugins.md#current-support). A null `namespace_id` denotes the Installation. Each scope stores one `document` per `digest` and the original `actor_id`. Clearing `published` hides the entry while preserving files pinned by existing revisions.

### `agent_revisions`

Stores numbered, immutable Agent revisions. [Retired protected revisions](../agents.md#unreadable-saved-settings) retain metadata only.
For new revisions, `admitted_spec` records the selected Sources and any
[staged credential deployment](../credential-sources/protected-inference.md#execution-admission-cutoff).

- `id`
- `namespace_id`
- `agent_id`
- `platform` (private frozen registration inputs)
- `revision_number`
- `development` (the deployer’s [choice for this revision](../agents/deployment.md#development-mode))
- `backend_id`
- `gateway_managed_mode`
- `network_proxy_url`
- `network_proxy_credential_source_id`, `network_proxy_token_service_instance_id`
- `network_proxy_admission`: immutable Compute admission for the selected endpoint.
- `first_deployment_digest` (optional private SHA-256 of the [first deployment request](../../guides/topics/agent-revisions.md#guarded-first-deployment-and-receipt-recovery), revision 1 only)
- `admitted_spec` includes optional `harness.modelProviderId`, requested `harness.overrides`, resolved `harness.configuration` and private `system_prompt.addition` (rendered text).
- `admitted_at`

### `workspace_setups`

Holds private initial workspace input for one exact Namespace and Agent. Activation
completion clears `files`; setup identity and completion metadata remain until
Agent deletion. See the [workspace setup flow](../../flows/workspace-files.md).

- `id`
- `namespace_id`
- `agent_id`
- `defaults_id`
- `files`
- `completed`

### `configurations`

Stores each Agent Configuration’s current generation and Credential Source bindings. The Configuration Driver stores the settings.

- `id`
- `namespace_id`
- `kind`
- `generation`
- `secret_bindings`
- `created_at`

### `presets`

Stores reusable Agent launch templates and variable definitions within one Namespace.

- `id`
- `namespace_id`
- `name`
- `template`
- `created_at`

### `authentication_states`

Stores OCC's transient [browser OAuth connection attempts](../../flows/connection-templates.md#3-authorize-the-account-in-the-browser) and [device login](../../flows/credential-source-lifecycle.md#device-authorization-and-configuration). The `kind` determines the required fields and lifecycle. Human sign-in attempts use `human_authentication_attempts` instead.

- Common: `kind`, `id`, `namespace_id`, `actor_id`, `expires_at`, `binding` (immutable workflow data)
- `oauth_connection`: `connection_template_id`, `connection_template_version`, `created_at`; `binding` holds browser, PKCE, selected scopes, redirect, and issuer data. The immutable Template version identifies the OAuth client. No Source exists yet.
- `device_authorization`: `phase`, `next_poll_at`, `encrypted_challenge`, `private_state`, `version`; `binding` holds Agent, source, Driver, and polling-interval data

OCC deletes an OAuth row when the matching browser callback consumes it. Device polling checks `version` before committing; cancellation and expiry clear the encrypted challenge and provider handle.

### `connection_templates`

Stores the scope, authentication method, and current version of each Connection Template.

- `id`
- `namespace_id`
- `display_name`
- `current_version`, `mode`
- `installation_template_id` (generated reference for shared providers)
- `current_oauth_version`, `current_static_version` (generated current-version references)
- `created_at`

### `model_providers`

Stores each Model Provider's inference endpoint, API format and model catalog.

- `id`, `display_name`, `base_url`, `protocol`
- `discovery`, `models`, `default_model_id`

### `model_provider_templates`

Lists the Installation Connection Templates that each Model Provider accepts.

- `model_provider_id`, `connection_template_id`

### `static_key_template_versions`

Stores each immutable Static or Google workload identity Template version, including the exact HTTP method, host, and port, plus the exact path or subtree for each allowed destination.

- `template_id`, `version`, `destinations`, `created_at`

### `oauth_connection_template_versions`

Stores the OAuth grant settings, approved HTTPS destinations and any MCP metadata observed at save time.

- `template_id`, `version`, `mode`, `grant_type`
- `audience`, `subject_mode`, `scope_placement`
- `issuer`, `authorization_url`, `token_url`, `revocation_url`
- `scopes`, `authorization_parameters`, `observed_metadata`
- `callback_path` (`/oauth/callback` for a shared callback, an endpoint-specific path for a distinct callback, or null for an unconfigured or JWT Bearer version)
- `destinations` (exact host, port, and path for each allowed HTTPS destination)
- `created_at`

### `oauth_clients`

Stores Installation- or Namespace-scoped OAuth2 and GitHub App Client metadata. The selected TokenService owns private Client material. A hidden registration reserves its Client ID during creation and cleanup. Drivers with external object identities also retain the original store and the private receipt.

- `id`, `kind`, `namespace_id`, `display_name`, `issuer`, `client_id`
- `token_endpoint_auth_method`, `allowed_token_urls`
- `app_id`, `token_service_instance_id`, `created_at`
- `registration_state`, `cleanup_after`, `registration_ref`, `backend_ref`
- `github_registration_id`, `github_origin`

### `github_installations`

Stores each approved GitHub account, permissions and exact mint URL.

- `client_id`, `installation_id`, `approval`

### `github_repository_limits`

Stores an optional Installation limit across Clients. The limit follows the
repository ID if the saved name changes. Clearing a denial restores no grants.

- `repository_id`, `repository`, `access`

### `github_repository_assignments`

Records the repository path and access approved for a Namespace through one
Client and GitHub installation.

- `client_id`, `installation_id`, `repository_id`, `repository`, `namespace_id`, `access`, `publish_pull_request`

### `connection_token_custody`

Stores the TokenService Secret reference, published access token version and next refresh.

- `namespace_id`
- `credential_source_id`
- `secret_ref`
- `scheduled_version`
- `next_refresh_at`

### `token_service_instances`

Binds an Installation to its selected TokenService Driver and private-store identity.

- `installation_id`, `id`, `driver_id`, `store_identity`

### `credential_sources`

Stores static, OAuth, Google workload identity and GitHub App installation Sources with their TokenService instance. Google workload identity `config` pins the service account email. OAuth fields record consent and revocation.

- `id`
- `namespace_id`
- `name`
- `type`
- `config`
- `token_service_instance_id` (selected TokenService owner)
- `backend_ref` (optional private, nonsecret TokenService locator)
- `connection_template_id` (optional immutable association)
- `oauth_provenance`, `oauth_account` (Template consent or the fixed Codex preset)
- `oauth_consent_version`, `oauth_client_id`, `oauth_owner_principal_id`
- `oauth_requested_scopes`, `oauth_granted_scopes`
- `oauth_revocation_requested_by`, `oauth_revoked_at`
- `github_app_client_id`, `github_app_scope`, `git_cleanup_after`
- `state`
- `created_at`

### `repository_source_copies`

Stores [per-revision token delivery and retirement](../../guides/repository-credentials/repository-token.md).

- `revision_id`, `namespace_id`, `agent_id`, `credential_source_id`, `token_service_instance_id`
- `recorded_at`, `provider_name`, `source_version`, `installed_at`
- `confirmed_source_version`, `confirmed_at`, `unknown_write_version`, `unknown_write_at`
- `retirement_blocked`, `retirement_attempted_at`, `retired_at`

### `egress_installations`

Retains the authenticated sender, Sandbox and enforcement fingerprint for a
[historical egress plan](../credential-sources/protected-inference.md#execution-admission-cutoff).

- `sender_id`, `sandbox_id`
- `namespace_id`, `agent_id`, `revision_id`
- `installation`, `retired`

### `credential_deliveries`

Tracks [credential delivery](../../flows/agent-repository-credentials.md) by Namespace, Agent and revision.

- `revision_id`, `live_revision_id`, `binding_id`, `namespace_id`, `agent_id`, `target`
- `fence`, `operation_fence`, `settlement`, `worker_instance`, `adopted_at`, `updated_at`
- `desired`, `observed`, `write_pending`, `blocked`, `retained_policy_hash`
- `material_version`, `preparation_attempt_id`
- `target_material_version`, `target_preparation_attempt_id`

### `credential_delivery_reductions`

Retains material-delivery and execution-policy reduction requests for static and
repository bindings. An unobserved request cannot be sent again. See the
[policy reduction flow](../../flows/credential-source-egress.md#6-reduce-the-live-credential-policy).

- `revision_id`, `binding_id`, `fence`, `recipient`, `material_version`, `retained_policy_hash`
- `request_id`, `expected_version`, `observed_generation`
- `policy_request`, `policy_observed`, `delivery_binding_id`

### `prepared_github_families`

Owns prepared token issuance and renewal for an explicitly admitted source.

- `source_id`, `source`, `issuer`, `admission`
- `enabled`, `next_check_at`, `worker_claim`

### `prepared_github_attempts`

Retains issuance and disposal custody, including unknown outcomes. Authenticated
expiry is distinct from confirmed revocation. A refusal with no token is `not_issued`.
An unknown outcome settles after GitHub's maximum token lifetime from `started_at`.

- `id`, `source_id`, `admission`, `state`, `custody`, `started_at`
- `material_version`, `provider_expires_at`, `usable_until`, `sealed`

### `prepared_repository_git_uses`

Append-only records of possible disclosure, bound to the exact attempt and material version.

- `exchange_id`, `admission_id`, `attempt_id`, `material_version`
- `operation`, `recipient_fence`, `request_digest_sha256`
- `send_start_by`, `authorization_reply_by` (exactly one deadline)

### `prepared_repository_draft_pulls`

Retains the single draft-creation allowance for a grant, independently of later PR updates.

- `grant_id`, `operation_id`, `receipt_id`, `admission_id`, `attempt_id`, `material_version`
- `request_digest_sha256`, `scope`, `admitted_at`, `send_start_by`, `authorization_reply_by`
- `settled_at`, `outcome`, `projection`

### `protected_repository_git_recipients`

Retains recipient and token installation records for the retired protected Git sender.

- `revision_id`, `installation` (the exact installation OCC recorded for this Agent revision)
- `fence` (advances before each attempt to install a token), `state` (`observed`, `installing`, or `installed`)
- `attempt_id`, `material_version` (identify the prepared token without storing its value here)

### `egress_send_receipts`

Retains exact sender attempts and safe observations independently of final delivery proof.
See [protected inference](../credential-sources/protected-inference.md).

- `sender_id`, `sender_generation`, `instance_id`, `use_id`, `attempt_id`
- `binding` (selected material evidence and original deadline)
- `authorized_dispatch` (accepted execution, installation and custody, digests and send-start bound)
- `outcome`, `observation`, `settled`, `feedback`

### `egress_rejected_material`

Fences a provider-rejected version independently of later authoritative rereads.

- `namespace_id`, `secret_driver_id`
- `material_id`, `material_version`

### `agent_credential_sources`

Mirrors each Agent draft's `credential_sources` through a trigger, so the database refuses to delete a source an Agent still binds.

- `namespace_id`
- `agent_id`
- `credential_source_id`

### `credential_withdrawals`

Records a Source withdrawal from one Agent revision until detachment is confirmed.

- `namespace_id`
- `agent_id`
- `revision_id`
- `credential_source_id`
- `state`
- `requested_by`
- `requested_at`
- `completed_at`
- `last_reason`
- `last_attempt_at`

### `service_accounts`

Stores Namespace service accounts and their issued TokenService Source associations.

- `id`
- `namespace_id`
- `name`
- `credential_source_id`

### `service_account_driver_bindings`

Links managed accounts to a Backend, Driver, upstream account, workspace, and any issued credential.

- `service_account_id`
- `namespace_id`
- `backend_id`
- `driver_id`
- `external_account_id`
- `external_credential_id`
- `workspace_id`

### `repository_session_attempts`

Retains repository-session identity and cleanup context after AgentRevision deletion.

- `namespace_id`
- `agent_id`
- `revision_id`
- `live_revision_id`
- `cleanup_context`
- `repository_ref`
- `admission_id`
- `duration_seconds`
- `deadline_wall_ms`
- `broker_protocol` (0/1: historical native; 2: historical protected; 3: prepared native)
- `phase`
- `session_id`
- `created_at`
- `updated_at`

### `repository_broker_receipts`

Retains nonsecret admission fences and broker-confirmed terminal evidence for an exact attempt.

- `admission_id`
- `state`
- `generation`
- `session_id`
- `deadline_wall_ms`
- `revoked`
- `expired`

## Identity and access

### `iam_identities`

Stores human Principals and service identities, including those owned by an Agent.

- `id`
- `namespace_id`
- `agent_id`
- `kind`
- `issuer`
- `subject`

### `iam_groups`

Defines native IAM groups at Installation or Namespace scope, including the
[configured Groups](../authorization/default-users.md#how-occ-applies-the-configuration)
(`group_config_` IDs), which OCC can delete.

- `id`
- `namespace_id`
- `name`

### `iam_group_memberships`

Links human Principals to their native IAM groups. Rows cannot be updated;
memberships of a configured Group can be deleted.

- `namespace_id`
- `group_id`
- `principal_id`

### `iam_roles`

Defines native IAM roles as sets of actions and resource kinds. Only
[configured Roles](../authorization/default-users.md#how-occ-applies-the-configuration)
(`role_config_` IDs) can change; a check constraint keeps them at Installation
scope without `installation` permissions.

- `id`
- `namespace_id`
- `name`
- `permissions`

### `iam_access_bindings`

Grants a native IAM role to an identity or group, optionally for a specific resource.
OCC also writes configured Group bindings and the
[Owner bindings](../authorization/default-users.md#creators-own-what-they-create)
of creators here.

- `id`
- `namespace_id`
- `identity_subject_id`
- `group_subject_id`
- `role_id`
- `resource_kind`
- `resource_id`

### `iam_restrictions`

Defines native IAM rules that deny actions on a resource kind or specific resource, overriding grants.

- `id`
- `namespace_id`
- `action`
- `resource_kind`
- `resource_id`
- `effect`

## Audit and controller

### `audit_events`

Stores delivered bootstrap, mutation and authorization denial events.
When Control Plane audit is enabled, it also records covered API requests,
worker activity, and disclosures of Agent audit records. It stores the session,
turn, model call, HTTP model attempt, model response, and model error events that registered Gateways report.
HTTP chat records include submitted message counts and observed completion ID hashes.
See the [audit guide](../../guides/topics/audit-log.md).

- `id`
- `occurred_at`
- `kind`
- `actor_id`
- `action`
- `namespace_id`
- `resource_kind`
- `resource_id`
- `outcome`
- `details`

### `installation_audit_capture_policy`

Sets the Installation capture limits, Namespace override policy and permission to request deletion.

- `installation_id`
- `version`
- `enabled`
- `allow_namespace_override`
- `allow_audit_deletion`
- `content_retention_days`
- `max_item_bytes`
- `capacity_bytes`
- `updated_by`
- `updated_at`

### `namespace_audit_capture_policy`

Records the Namespace capture override and who changed it.

- `namespace_id`
- `installation_id`
- `version`
- `enabled`
- `updated_by`
- `updated_at`

### `audit_metadata_retention_policy`

Stores the Installation metadata retention period and version. A null period
means indefinite retention.

- `installation_id`
- `version`
- `retention_days`
- `updated_by`
- `updated_at`

### `audit_review_withholding`

Keeps conflicting automatic review explanations hidden through expiry and replay.
An authorized Agent audit purge removes these records.

- `namespace_id`
- `agent_id`
- `identity_sha256`

### `audit_otlp_approvals`

Approves [audit export](../../guides/topics/audit-export.md) for one Agent, principal and Collector.
Columns include `id`, `installation_id`, `namespace_id`, `agent_id`, `principal_id` and `destination_id`.

### `audit_otlp_outbox`

Tracks queued events and leases.
Columns include `slot`, `event_id`, `approval_id`, `enqueued_at`, `available_at`, `lease_id`, `sending` and `attempts`.

### `audit_otlp_slots`

Each of 4,096 slots (`slot`) is free when `occupied` is null.

### `audit_otlp_pauses`

Workers share `retry_at` by `destination_id`.

### `audit_otlp_health`

The `singleton` tracks `failed_requests`, `rejected_events`, `unconfirmed_events` and `latest_acceptance`.

### `audit_content_descriptors`

Links an event to each capture outcome and records expiry or removal.

- `event_id`
- `ordinal`
- `namespace_id`
- `agent_id`
- `kind`
- `original_status`
- `policy_version`
- `ref`
- `expires_at`
- `removed_at`
- `removal_reason`

### `audit_content_payloads`

Stores encrypted content by reference.

- `ref`
- `installation_id`
- `key_id`
- `media_type`
- `sealed`
- `stored_bytes`

### `audit_content_usage`

Tracks encrypted bytes charged to the Installation.

- `installation_id`
- `used_bytes`

### `deleted_agents`

Keeps Agent identity, deletion attribution and the coverage of retained audit history.

- `agent_id`
- `namespace_id`
- `name`
- `deleted_by_actor_id`
- `deleted_at`
- `audit_disposition`
- `audit_history_coverage`

### `deleted_agent_revisions`

Preserves the revision IDs needed to scope retained evidence.

- `namespace_id`
- `agent_id`
- `revision_id`

### `agent_audit_deletion_jobs`

Tracks requested audit deletion, retries, blockers and completion.

- `namespace_id`
- `agent_id`
- `requested_by`
- `policy_version`
- `requested_at`
- `completed_at`
- `next_attempt_at`
- `blocked_reason`
- `previously_reported_completed_at`

### `controller_work_progress`

Keeps the work outcomes that revision recovery needs independently of audit delivery.

- `id`
- `work_id`
- `occurred_at`
- `reason_code`
- `outcome`
- `refusal`
- `candidate_not_started`
- `stop_yielded`

### `gateway_runtime_audit_grants`

Identifies the Agent revision and Harness for each Gateway audit credential.
OCC stores the SHA-256 digest of the credential. When OCC deletes a revision,
PostgreSQL deletes the matching grant.

- `token_digest`
- `namespace_id`
- `agent_id`
- `revision_id`
- `runtime_source`

### `sandbox_runtime_audit_bindings`

Maps an OpenShell Sandbox ID to the Agent revision that owns its network
decisions. PostgreSQL deletes the binding when OCC revokes the revision’s
Gateway audit grant.

- `sandbox_id`
- `namespace_id`
- `agent_id`
- `revision_id`

### `gateway_runtime_audit_replay_verifiers`

Keeps the public key and scope for signed records after a revision credential is revoked.
Deleting the revision removes its verifier.

- `replay_verifier`
- `token_digest`
- `namespace_id`
- `agent_id`
- `revision_id`
- `runtime_source`
- `endpoint`

### `controller_work`

Queues and tracks Namespace and Agent lifecycle changes, provisioning and deployments.

- `work_kind`
- `idempotency_key`
- `namespace_id`
- `agent_id`
- `revision_id`
- `actor_id`
- `namespace_target`
- `agent_target`
- `state`
- `available_at`
- `attempt_count`
- `claim_token`
- `audit_attempt_id`
- `lease_expires_at`
- `completed_at`
- `reason_code`
- `result_data`
- `created_at`
- `updated_at`

### `gateway_import_previews`

Single-use, actor-scoped preview pins, not archives. Unbound rows support retirement only.

- `installation_id`, `namespace_id`, `actor_id`, `preview_id`
- `expires_at`, `staging_retained_until`, `consumed_at`
- `name`, `configuration`, `source_id`, `model_provider_id`
- `destination_binding_digest` (reviewed Sandbox identity and Source binding)
- `compute_id`, `compute_implementation`, `restore_id`
- `archive_digest`, `image_digest`, `inventory_digest`

### `agent_provisioning_work`

Records the [request and progress](../../flows/agent-provisioning.md) for each
`controller_work` row with `work_kind = 'provisioning'`.

- `work_id`
- `namespace_id`
- `agent_id`
- `configuration_id`
- `actor_id`
- `request_id`
- `request_fingerprint`
- `status`
- `completed_phase`
- `revision_id`
- `plan`
- `progress`
- `created_at`
- `updated_at`

## Browser authentication and service API keys

### `user`

Stores the profiles of people provisioned to sign in.

- `id`
- `name`
- `email`
- `email_verified`
- `image`
- `created_at`
- `updated_at`

### `session`

Stores expiring browser sessions for signed-in users.

- `id`
- `expires_at`
- `token`
- `created_at`
- `updated_at`
- `ip_address`
- `user_agent`
- `user_id`

### `account`

Links a user to their sign-in method. Password methods store a password hash;
identity-only external methods reject password and provider-token storage.
See [External sign-in](../authentication/external-sign-in.md#external-sign-in-profile).

- `id`
- `account_id`
- `provider_id`
- `user_id`
- `access_token`
- `refresh_token`
- `id_token`
- `access_token_expires_at`
- `refresh_token_expires_at`
- `scope`
- `password`
- `authentication_version`
- `identity_only`
- `created_at`
- `updated_at`

### `human_authentication_accounts`

Binds each enrolled human user to its existing Installation Principal and current
account version. Disabled accounts cannot issue or use profile-bound sessions.

- `user_id`
- `installation_id`
- `principal_id`
- `version`
- `disabled`
- `changed_at`

### `oidc_group_mapping_times`

Records the latest token issuance time applied to [mapped Groups](../authentication/team-enrollment.md#map-claim-values-to-groups) for each account and provider.

- `user_id`
- `provider_id`
- `issued_at`

### `human_authentication_sessions`

Binds an ordinary browser session to its admitted account and method versions.

- `session_id`
- `user_id`
- `method_id`
- `version`
- `method_version`

### `human_authentication_results`

Holds outstanding external sign-in results by Installation and attempt. Deleting the
bound session removes its result. The application role can insert, read, and delete rows.

- `installation_id`
- `attempt_id`
- `session_id`
- `provider_id`
- `expires_at`

### `human_authentication_recovery`

Retains the fixed existing password recovery administrator for an Installation.

- `installation_id`
- `user_id`
- `principal_id`
- `method_id`

### `human_authentication_attempts`

Stores one-use external-login attempts with browser binding and a maximum
five-minute lifetime. Stores the PKCE verifier, but no authorization code or
provider token. Consumed attempts are deleted before exchange.

- `state_hash`
- `browser_hash`
- `installation_id`
- `provider_id`
- `callback_url`
- `code_verifier`
- `created_at`
- `expires_at`

### `scim_sources`

Stores [SCIM configuration](../../guides/deploy/scim-users.md#select-the-source-and-identity-mode).
Only one source per Installation can be enabled. The application reads the
`scim_source_status` view, which omits the digest.

- `installation_id`
- `source_id`
- `provider_id`
- `identity_mode` (`reserved`)
- `enabled`
- `groups_enabled`
- `version`
- `generation`
- `token_digest`

### `scim_users`

Records each immutable User ID and its account. A deleted row keeps the
original directory anchor and cannot be reactivated.

- `user_id`
- `resource_id`
- `method_id`
- `installation_id`
- `source_id`
- `provider_id`
- `external_id`
- `directory_anchor`
- `profile`
- `deleted`
- `created_at`
- `updated_at`

### `scim_resource_ids`

Records issued User and Group IDs to prevent reuse.

### `scim_groups`

Stores directory Group profiles, lifecycle state, and the database-maintained member count.

- `group_id`
- `iam_group_id`
- `installation_id`
- `source_id`
- `provider_id`
- `external_id`
- `profile`
- `member_count`
- `deleted`
- `created_at`
- `updated_at`

### `scim_group_memberships`

Stores direct memberships within one directory. `user_id` references
`scim_users.resource_id`. PostgreSQL mirrors linked memberships to native IAM.

- `installation_id`
- `source_id`
- `provider_id`
- `group_id`
- `user_id`

### `native_browser_intents`

Short-lived, browser-bound [native Agent launches](../agent-native-admin.md#host-only-session-exchange).
Consumed atomically; deleted with the parent session or revision.

- `id`, `installation_id`, `parent_session_id`, `principal_id`
- `namespace_id`, `agent_id`, `revision_id`, `origin`
- `challenge_hash`, `exchange_hash`
- `created_at`, `expires_at`

### `native_browser_handles`

Hashed Agent access handles dependent on a live parent human session.

- `handle_hash`, `installation_id`, `parent_session_id`, `principal_id`
- `namespace_id`, `agent_id`, `revision_id`, `origin`
- `created_at`, `expires_at`

### `verification`

Stores expiring verification records managed by Better Auth.

- `id`
- `identifier`
- `value`
- `expires_at`
- `created_at`
- `updated_at`

### `apikey`

Stores hashed service API keys and their settings for IAM service identities.

- `id`
- `config_id`
- `name`
- `start`
- `reference_id`
- `prefix`
- `key`
- `refill_interval`
- `refill_amount`
- `last_refill_at`
- `enabled`
- `rate_limit_enabled`
- `rate_limit_time_window`
- `rate_limit_max`
- `request_count`
- `remaining`
- `last_request`
- `expires_at`
- `created_at`
- `updated_at`
- `permissions`
- `metadata`
