-- Phase 4 (M2): Additive & nullable session security columns for absolute expiry and refresh token reuse detection
ALTER TYPE "RevokeReason" ADD VALUE IF NOT EXISTS 'TOKEN_REUSE_DETECTED';
ALTER TYPE "SupervisionAuditActorType" ADD VALUE IF NOT EXISTS 'SCHOOL_PRINCIPAL';

ALTER TABLE "supervision_auth_sessions"
  ADD COLUMN IF NOT EXISTS "absolute_expires_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "previous_refresh_token_hash" TEXT,
  ADD COLUMN IF NOT EXISTS "rotated_at" TIMESTAMPTZ(3);

CREATE INDEX IF NOT EXISTS "supervision_sessions_prev_refresh_hash_idx"
  ON "supervision_auth_sessions" ("previous_refresh_token_hash")
  WHERE "previous_refresh_token_hash" IS NOT NULL;
