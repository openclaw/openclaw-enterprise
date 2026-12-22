-- Live workspace file writes are recorded by name only, never by content, so a workspace
-- whose storage was replaced can be refused at initialization instead of silently reseeded.
CREATE TABLE occ.workspace_live_writes (
  id text PRIMARY KEY CONSTRAINT workspace_live_writes_id_length CHECK (char_length(id) BETWEEN 1 AND 200),
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  names jsonb NOT NULL CONSTRAINT workspace_live_writes_names_valid CHECK (
    jsonb_typeof(names) = 'array'
    AND jsonb_array_length(names) BETWEEN 1 AND 4
    AND names <@ '["AGENTS.md","SOUL.md","IDENTITY.md","USER.md"]'::jsonb
  ),
  CONSTRAINT workspace_live_writes_agent_unique UNIQUE (namespace_id, agent_id),
  CONSTRAINT workspace_live_writes_agent_owner FOREIGN KEY (namespace_id, agent_id)
    REFERENCES occ.agents(namespace_id, id) ON UPDATE RESTRICT ON DELETE CASCADE
);
--> statement-breakpoint
REVOKE ALL ON occ.workspace_live_writes FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON occ.workspace_live_writes TO occ_app;
--> statement-breakpoint
GRANT UPDATE (names) ON occ.workspace_live_writes TO occ_app;
