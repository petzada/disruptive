-- Usos offline da ADE sincronizados por dispositivo com deduplicação por (device_id, id).
CREATE TABLE vault_ade_use (
  workspace_id uuid NOT NULL REFERENCES workspace(id),
  device_id uuid NOT NULL,
  id uuid NOT NULL,
  secret_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  used_at timestamptz NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, id),
  FOREIGN KEY (workspace_id, device_id) REFERENCES device(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX vault_ade_use_workspace_used_idx ON vault_ade_use (workspace_id, used_at DESC);
