-- An absent row means to use the server default. "local" explicitly disables external calls.
CREATE TABLE coach_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  active_model text NOT NULL CHECK (active_model = 'local' OR active_model ~ '^(claude|gemini)-[A-Za-z0-9.-]+$')
);

ALTER TABLE messages RENAME COLUMN gemini_reply TO ai_reply;
ALTER TABLE messages ADD COLUMN ai_provider text CHECK (ai_provider IN ('gemini','anthropic'));
ALTER TABLE messages ADD COLUMN ai_model text;
-- Previously the exact Gemini model was not recorded.
UPDATE messages SET ai_provider='gemini' WHERE ai_reply IS NOT NULL;
ALTER TABLE messages ADD CONSTRAINT message_attribution CHECK ((ai_reply IS NULL) = (ai_provider IS NULL));
