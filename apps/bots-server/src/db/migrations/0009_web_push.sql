-- Assinaturas de Web Push por dispositivo e registro de deduplicação por evento (spec M2-10, issue #184).

CREATE TABLE push_subscription (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  device_id uuid NOT NULL,
  endpoint text NOT NULL CHECK (endpoint ~ '^https://'),
  p256dh text NOT NULL CHECK (btrim(p256dh) <> ''),
  auth text NOT NULL CHECK (btrim(auth) <> ''),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked', 'gone')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, device_id, endpoint),
  FOREIGN KEY (workspace_id, device_id) REFERENCES device (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX push_subscription_workspace_active_idx
  ON push_subscription (workspace_id, created_at, id)
  WHERE state = 'active';

CREATE INDEX push_subscription_device_idx
  ON push_subscription (device_id);

CREATE TABLE push_delivery (
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  subscription_id uuid NOT NULL REFERENCES push_subscription (id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subscription_id, event_id)
);

CREATE INDEX push_delivery_workspace_created_idx
  ON push_delivery (workspace_id, created_at);
