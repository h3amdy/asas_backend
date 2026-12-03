-- Add password lifecycle fields to users (Phase 1: unified numeric temp passwords + weak password policy)
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "must_change_password" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "password_changed_at" TIMESTAMP(3);
