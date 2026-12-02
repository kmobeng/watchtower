-- Data-only: no schema change.
-- Already-dispatched outbox events still hold email verification codes and
-- password-reset tokens in plain text. The poller now strips these fields
-- when it marks an event processed; this clears the rows written before that.
-- Pending events (processedAt IS NULL) are left alone: they still need them.
UPDATE "OutboxEvent"
SET "payload" = "payload" - 'token' - 'resetToken' - 'verificationToken'
WHERE "processedAt" IS NOT NULL
  AND "payload" ?| ARRAY['token', 'resetToken', 'verificationToken'];
