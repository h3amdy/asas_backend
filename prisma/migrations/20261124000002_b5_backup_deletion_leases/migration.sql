-- M2 B5: Two-Phase Lease Barrier table for atomic Backup/Restore vs Media Deletion coordination
CREATE TABLE "media_backup_deletion_leases" (
    "id" SERIAL NOT NULL,
    "lease_token" UUID NOT NULL,
    "holder" VARCHAR(128) NOT NULL,
    "operation" VARCHAR(40) NOT NULL,
    "target_keys_count" INTEGER NOT NULL DEFAULT 0,
    "acquired_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
    "last_heartbeat_at" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "media_backup_deletion_leases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "media_backup_deletion_leases_lease_token_key"
    ON "media_backup_deletion_leases"("lease_token");

CREATE INDEX "media_backup_deletion_leases_expires_at_idx"
    ON "media_backup_deletion_leases"("expires_at");

