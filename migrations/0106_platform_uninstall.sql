CREATE TABLE "occ"."platform_uninstalls" (
	"installation_id" text NOT NULL,
	"driver_id" text PRIMARY KEY NOT NULL,
	"progress" jsonb NOT NULL,
	CONSTRAINT "platform_uninstalls_driver_valid" CHECK ("occ"."platform_uninstalls"."driver_id" ~ '^[a-z][a-z0-9-]{0,39}$'),
	CONSTRAINT "platform_uninstalls_progress_valid" CHECK ((
      jsonb_typeof("occ"."platform_uninstalls"."progress") = 'object'
      AND "occ"."platform_uninstalls"."progress"->>'driverId' = "occ"."platform_uninstalls"."driver_id"
      AND length("occ"."platform_uninstalls"."progress"->>'implementation') > 0
      AND "occ"."platform_uninstalls"."progress"->>'state' IN ('uninstalling','failed','uninstalled')
      AND length("occ"."platform_uninstalls"."progress"->>'requestedBy') > 0
      AND length("occ"."platform_uninstalls"."progress"->>'requestedAt') > 0
      AND length("occ"."platform_uninstalls"."progress"->>'updatedAt') > 0
      AND jsonb_typeof("occ"."platform_uninstalls"."progress"->'attempt') = 'number' AND ("occ"."platform_uninstalls"."progress"->>'attempt')::numeric >= 1
      AND jsonb_typeof("occ"."platform_uninstalls"."progress"->'dependentAgents') = 'array'
      AND jsonb_typeof("occ"."platform_uninstalls"."progress"->'remainingRevisions') = 'array'
      AND jsonb_typeof("occ"."platform_uninstalls"."progress"->'remainingNamespaces') = 'array'
      AND (NOT ("occ"."platform_uninstalls"."progress" ? 'failure') OR (jsonb_typeof("occ"."platform_uninstalls"."progress"->'failure') = 'string' AND length("occ"."platform_uninstalls"."progress"->>'failure') BETWEEN 1 AND 256))
      AND ("occ"."platform_uninstalls"."progress"->>'state' <> 'uninstalled' OR ("occ"."platform_uninstalls"."progress"->'remainingRevisions' = '[]'::jsonb AND "occ"."platform_uninstalls"."progress"->'remainingNamespaces' = '[]'::jsonb))
    ) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "occ"."platform_uninstalls" ADD CONSTRAINT "platform_uninstalls_installation_id_installation_id_fk" FOREIGN KEY ("installation_id") REFERENCES "occ"."installation"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON occ.platform_uninstalls FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (progress) ON occ.platform_uninstalls TO occ_app;
