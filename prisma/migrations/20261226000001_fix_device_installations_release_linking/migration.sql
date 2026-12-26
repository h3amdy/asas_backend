-- Add composite index for fast release-to-device matching and aggregation by (app_id, current_build)
CREATE INDEX IF NOT EXISTS "device_installations_app_build_idx"
  ON "device_installations"("app_id", "current_build");

-- Sync app_code from apps.code for all linked device installations
UPDATE "device_installations" d
SET "app_code" = a."code"
FROM "apps" a
WHERE d."app_id" = a."id"
  AND d."app_code" IS DISTINCT FROM a."code";

-- Backfill release_id to the device's actual installed non-deleted release
-- Priority: exact version_code match, then legacy split-per-abi (1001..2999 -> % 1000), else NULL.
-- Rows with app_id IS NULL are intentionally untouched.
UPDATE "device_installations" d
SET "release_id" = COALESCE(
  (
    SELECT r."id"
    FROM "releases" r
    WHERE r."app_id" = d."app_id"
      AND r."is_deleted" = false
      AND r."version_code" = d."current_build"
    LIMIT 1
  ),
  (
    SELECT r."id"
    FROM "releases" r
    WHERE d."current_build" BETWEEN 1001 AND 2999
      AND (d."current_build" % 1000) > 0
      AND r."app_id" = d."app_id"
      AND r."is_deleted" = false
      AND r."version_code" = (d."current_build" % 1000)
    LIMIT 1
  )
)
WHERE d."app_id" IS NOT NULL;
