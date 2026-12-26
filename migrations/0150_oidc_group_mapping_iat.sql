-- Mapped memberships outlive individual sign-in methods. Keep the signed
-- NumericDate precision, including fractional seconds, for each account and provider.
CREATE TABLE occ.oidc_group_mapping_times (
  user_id text NOT NULL REFERENCES occ.human_authentication_accounts(user_id) ON UPDATE RESTRICT ON DELETE CASCADE,
  provider_id text NOT NULL,
  issued_at double precision NOT NULL,
  PRIMARY KEY (user_id, provider_id)
);
--> statement-breakpoint
REVOKE ALL ON occ.oidc_group_mapping_times FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (issued_at) ON occ.oidc_group_mapping_times TO occ_app;
