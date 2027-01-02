CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS links (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhooks (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, url)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id BIGSERIAL PRIMARY KEY,
  webhook_id INT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'retrying', 'delivered', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_status_code INT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  UNIQUE (event_id, webhook_id)
);

CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx
  ON webhook_deliveries (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook_idx
  ON webhook_deliveries (webhook_id, id DESC);

CREATE OR REPLACE FUNCTION enqueue_link_webhook_events()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_event_id UUID := gen_random_uuid();
  v_event_type TEXT;
  v_user_id INT;
  v_link JSONB;
  v_event_at TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_payload JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_event_type := 'link.created';
    v_user_id := NEW.user_id;
    v_link := jsonb_build_object(
      'id', NEW.id,
      'url', NEW.url,
      'title', NEW.title,
      'createdAt', to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
  ELSIF TG_OP = 'DELETE' THEN
    v_event_type := 'link.deleted';
    v_user_id := OLD.user_id;
    v_link := jsonb_build_object(
      'id', OLD.id,
      'url', OLD.url,
      'title', OLD.title,
      'createdAt', to_char(OLD.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
  ELSE
    RETURN NULL;
  END IF;

  v_payload := jsonb_build_object(
    'id', v_event_id,
    'type', v_event_type,
    'createdAt', v_event_at,
    'data', jsonb_build_object('link', v_link)
  );

  INSERT INTO webhook_deliveries (webhook_id, event_id, event_type, payload)
  SELECT id, v_event_id, v_event_type, v_payload
  FROM webhooks
  WHERE user_id = v_user_id;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS links_webhook_events ON links;
CREATE TRIGGER links_webhook_events
AFTER INSERT OR DELETE ON links
FOR EACH ROW
EXECUTE FUNCTION enqueue_link_webhook_events();
