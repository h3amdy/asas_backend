-- PLATFORM-LESSON-IMPORT-MEDIA-MIGRATION:
-- Independent Platform MediaAsset adoption tracking, immutable source_asset_uuid idempotency, and Saga operations table.

-- 1. Add source tracking columns to media_assets
ALTER TABLE "media_assets"
  ADD COLUMN IF NOT EXISTS "source_asset_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "source_asset_uuid" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'media_assets_source_asset_id_fkey'
  ) THEN
    ALTER TABLE "media_assets"
      ADD CONSTRAINT "media_assets_source_asset_id_fkey"
      FOREIGN KEY ("source_asset_id") REFERENCES "media_assets"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "media_assets_source_asset_id_idx"
  ON "media_assets"("source_asset_id");

CREATE INDEX IF NOT EXISTS "media_assets_source_asset_uuid_idx"
  ON "media_assets"("source_asset_uuid");

-- Partial unique index: guarantees 1 active Platform asset per school source UUID even if school hard-deletes source
CREATE UNIQUE INDEX IF NOT EXISTS "media_assets_platform_source_asset_uuid_uq"
  ON "media_assets" ("source_asset_uuid")
  WHERE "owner_type" = 'PLATFORM' AND "is_deleted" = false AND "source_asset_uuid" IS NOT NULL;

-- 2. Saga table for Platform Media Adoption operations
CREATE TABLE IF NOT EXISTS "media_adoption_operations" (
  "id" SERIAL NOT NULL,
  "uuid" TEXT NOT NULL,
  "actor_platform_user_id" INTEGER NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  "requested_uuids_json" JSONB NOT NULL,
  "mapping_json" JSONB,
  "created_asset_ids_json" JSONB,
  "copied_keys_json" JSONB,
  "failed_cleanup_keys_json" JSONB,
  "error_message" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  "finished_at" TIMESTAMPTZ(3),

  CONSTRAINT "media_adoption_operations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "media_adoption_operations_uuid_key"
  ON "media_adoption_operations"("uuid");

CREATE INDEX IF NOT EXISTS "media_adoption_ops_status_created_idx"
  ON "media_adoption_operations"("status", "created_at");

CREATE INDEX IF NOT EXISTS "media_adoption_ops_actor_created_idx"
  ON "media_adoption_operations"("actor_platform_user_id", "created_at");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'media_adoption_operations_actor_platform_user_id_fkey'
  ) THEN
    ALTER TABLE "media_adoption_operations"
      ADD CONSTRAINT "media_adoption_operations_actor_platform_user_id_fkey"
      FOREIGN KEY ("actor_platform_user_id") REFERENCES "platform_users"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

