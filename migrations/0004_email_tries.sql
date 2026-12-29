-- When the email job last tried to send someone an email. Whoever it hasn't tried lately goes first.
ALTER TABLE billing ADD COLUMN email_tried_at INTEGER;
