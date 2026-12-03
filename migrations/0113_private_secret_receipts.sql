-- Keep receipts independent of owner-row deletion until backend retirement is confirmed.
CREATE TABLE occ.private_secret_receipts (
  store_id text NOT NULL CHECK (store_id ~ '^[0-9a-f]{64}$'),
  owner_id text NOT NULL CHECK (owner_id ~ '^[0-9a-f]{64}$'),
  created_at text NOT NULL CHECK (length(created_at) BETWEEN 1 AND 64),
  version integer NOT NULL CHECK (version > 0),
  PRIMARY KEY (store_id, owner_id)
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON occ.private_secret_receipts TO occ_app;
