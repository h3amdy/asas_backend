-- SRS-WEB-001 v1.2 (M1): Add School.web_slug and RevokeReason.CONCURRENT_SESSION_LIMIT
-- Additive, backwards-compatible with Flutter mobile clients.
-- Note: AuthSession index decision is deferred until EXPLAIN (ANALYZE, BUFFERS) verification (T-BE-10).

ALTER TYPE "RevokeReason" ADD VALUE IF NOT EXISTS 'CONCURRENT_SESSION_LIMIT';

ALTER TABLE "School"
  ADD COLUMN IF NOT EXISTS "web_slug" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "School_web_slug_key"
  ON "School"("web_slug");
