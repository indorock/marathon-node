-- NULL means no decision yet. A decline ('off') persists across configuration changes.
ALTER TABLE athletes ADD COLUMN chat_consent text;
