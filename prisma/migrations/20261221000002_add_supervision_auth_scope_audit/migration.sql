-- M2: Supervision Auth, Scope, Supervisor Assignments, Single-ADMIN Partial Unique Index (D-02), and Append-Only Audit
-- Strictly additive & backward-compatible (SRS Database Design v1.7 + P0 Gate Report)

-- 1) Enums
CREATE TYPE "SupervisionRole" AS ENUM (
  'PROVINCE_EDUCATION_DIRECTOR',
  'PROVINCE_REPORT_VIEWER',
  'PROVINCE_GUIDANCE_DIRECTOR',
  'DISTRICT_REPORT_VIEWER',
  'SUPERVISOR'
);

CREATE TYPE "SupervisionSessionAccountKind" AS ENUM (
  'OFFICIAL',
  'SCHOOL_PRINCIPAL'
);

CREATE TYPE "SupervisorAssignmentStatus" AS ENUM (
  'ACTIVE',
  'ENDED',
  'REVOKED'
);

CREATE TYPE "SupervisorGeoScopeMode" AS ENUM (
  'SELECTED_DISTRICTS',
  'SELECTED_SCHOOLS'
);

CREATE TYPE "SupervisorSubjectScopeMode" AS ENUM (
  'ALL_SUBJECTS',
  'SELECTED_SUBJECTS'
);

CREATE TYPE "SupervisorTeacherScopeMode" AS ENUM (
  'ALL_TEACHERS',
  'SELECTED_TEACHERS'
);

CREATE TYPE "SupervisionAuditActorType" AS ENUM (
  'SUPERVISION_USER',
  'PLATFORM_ADMIN'
);

-- 2) Composite FK target on users(id, school_id) + D-02 single active ADMIN per school
CREATE UNIQUE INDEX "users_id_school_key"
  ON "users"("id", "school_id");

CREATE UNIQUE INDEX "users_single_active_admin_per_school_uidx"
  ON "users"("school_id")
  WHERE "user_type" = 'ADMIN' AND "is_deleted" = false AND "school_id" IS NOT NULL;

-- 3) supervision_users
CREATE TABLE "supervision_users" (
  "id" SERIAL NOT NULL,
  "uuid" TEXT NOT NULL,
  "username" VARCHAR(80) NOT NULL,
  "email" VARCHAR(160),
  "phone" VARCHAR(32),
  "name" VARCHAR(160) NOT NULL,
  "job_title" VARCHAR(160) NOT NULL,
  "role" "SupervisionRole" NOT NULL,
  "province_id" INTEGER NOT NULL,
  "district_id" INTEGER,
  "password_hash" TEXT NOT NULL,
  "must_change_password" BOOLEAN NOT NULL DEFAULT true,
  "password_changed_at" TIMESTAMPTZ(3),
  "authorization_version" INTEGER NOT NULL DEFAULT 1,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "is_deleted" BOOLEAN NOT NULL DEFAULT false,
  "deleted_at" TIMESTAMPTZ(3),
  "last_login_at" TIMESTAMPTZ(3),
  "created_by_platform_id" INTEGER,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "supervision_users_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "supervision_users_role_district_chk" CHECK (
    ("role" = 'DISTRICT_REPORT_VIEWER' AND "district_id" IS NOT NULL)
    OR
    ("role" <> 'DISTRICT_REPORT_VIEWER' AND "district_id" IS NULL)
  )
);

CREATE UNIQUE INDEX "supervision_users_uuid_key" ON "supervision_users"("uuid");
CREATE UNIQUE INDEX "supervision_users_username_key" ON "supervision_users"("username");
CREATE UNIQUE INDEX "supervision_users_email_key" ON "supervision_users"("email");
CREATE INDEX "supervision_users_province_role_idx" ON "supervision_users"("province_id", "role", "is_active", "is_deleted");
CREATE INDEX "supervision_users_district_role_idx" ON "supervision_users"("district_id", "role", "is_active", "is_deleted");

ALTER TABLE "supervision_users"
  ADD CONSTRAINT "supervision_users_province_id_fkey"
  FOREIGN KEY ("province_id") REFERENCES "provinces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supervision_users"
  ADD CONSTRAINT "supervision_users_district_id_province_id_fkey"
  FOREIGN KEY ("district_id", "province_id") REFERENCES "districts"("id", "province_id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supervision_users"
  ADD CONSTRAINT "supervision_users_created_by_platform_id_fkey"
  FOREIGN KEY ("created_by_platform_id") REFERENCES "platform_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4) supervision_auth_sessions (with composite FK (school_user_id, school_id) -> users(id, school_id))
CREATE TABLE "supervision_auth_sessions" (
  "id" SERIAL NOT NULL,
  "uuid" TEXT NOT NULL,
  "account_kind" "SupervisionSessionAccountKind" NOT NULL,
  "supervision_user_id" INTEGER,
  "school_user_id" INTEGER,
  "school_id" INTEGER,
  "refresh_token_hash" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_seen_at" TIMESTAMPTZ(3),
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "revoked_at" TIMESTAMPTZ(3),
  "revoke_reason" "RevokeReason",

  CONSTRAINT "supervision_auth_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "supervision_auth_sessions_kind_xor_chk" CHECK (
    ("account_kind" = 'OFFICIAL'
      AND "supervision_user_id" IS NOT NULL
      AND "school_user_id" IS NULL
      AND "school_id" IS NULL)
    OR
    ("account_kind" = 'SCHOOL_PRINCIPAL'
      AND "supervision_user_id" IS NULL
      AND "school_user_id" IS NOT NULL
      AND "school_id" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "supervision_auth_sessions_uuid_key" ON "supervision_auth_sessions"("uuid");
CREATE UNIQUE INDEX "supervision_auth_sessions_refresh_token_hash_key" ON "supervision_auth_sessions"("refresh_token_hash");
CREATE INDEX "supervision_sessions_official_revoked_idx" ON "supervision_auth_sessions"("supervision_user_id", "revoked_at");
CREATE INDEX "supervision_sessions_school_user_revoked_idx" ON "supervision_auth_sessions"("school_user_id", "school_id", "revoked_at");
CREATE INDEX "supervision_sessions_expires_idx" ON "supervision_auth_sessions"("expires_at");

ALTER TABLE "supervision_auth_sessions"
  ADD CONSTRAINT "supervision_auth_sessions_supervision_user_id_fkey"
  FOREIGN KEY ("supervision_user_id") REFERENCES "supervision_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supervision_auth_sessions"
  ADD CONSTRAINT "supervision_auth_sessions_school_user_id_school_id_fkey"
  FOREIGN KEY ("school_user_id", "school_id") REFERENCES "users"("id", "school_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "supervision_auth_sessions"
  ADD CONSTRAINT "supervision_auth_sessions_school_id_fkey"
  FOREIGN KEY ("school_id") REFERENCES "School"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 5) supervisor_assignments + 4 join tables
CREATE TABLE "supervisor_assignments" (
  "id" SERIAL NOT NULL,
  "uuid" TEXT NOT NULL,
  "supervisor_user_id" INTEGER NOT NULL,
  "province_id" INTEGER NOT NULL,
  "status" "SupervisorAssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
  "geo_scope_mode" "SupervisorGeoScopeMode" NOT NULL,
  "subject_scope_mode" "SupervisorSubjectScopeMode" NOT NULL,
  "teacher_scope_mode" "SupervisorTeacherScopeMode" NOT NULL,
  "effective_from" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "effective_to" TIMESTAMPTZ(3),
  "notes" TEXT,
  "created_by_supervision_id" INTEGER,
  "created_by_platform_id" INTEGER,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "supervisor_assignments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "supervisor_assignments_dates_chk" CHECK (
    "effective_to" IS NULL OR "effective_to" > "effective_from"
  ),
  CONSTRAINT "supervisor_assignments_creator_xor_chk" CHECK (
    ("created_by_supervision_id" IS NOT NULL AND "created_by_platform_id" IS NULL)
    OR
    ("created_by_supervision_id" IS NULL AND "created_by_platform_id" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "supervisor_assignments_uuid_key" ON "supervisor_assignments"("uuid");
CREATE INDEX "supervisor_assignments_active_lookup_idx" ON "supervisor_assignments"("supervisor_user_id", "status", "effective_from", "effective_to");
CREATE INDEX "supervisor_assignments_province_status_idx" ON "supervisor_assignments"("province_id", "status");

ALTER TABLE "supervisor_assignments"
  ADD CONSTRAINT "supervisor_assignments_supervisor_user_id_fkey"
  FOREIGN KEY ("supervisor_user_id") REFERENCES "supervision_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supervisor_assignments"
  ADD CONSTRAINT "supervisor_assignments_province_id_fkey"
  FOREIGN KEY ("province_id") REFERENCES "provinces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supervisor_assignments"
  ADD CONSTRAINT "supervisor_assignments_created_by_supervision_id_fkey"
  FOREIGN KEY ("created_by_supervision_id") REFERENCES "supervision_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supervisor_assignments"
  ADD CONSTRAINT "supervisor_assignments_created_by_platform_id_fkey"
  FOREIGN KEY ("created_by_platform_id") REFERENCES "platform_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "supervisor_assignment_districts" (
  "assignment_id" INTEGER NOT NULL,
  "district_id" INTEGER NOT NULL,
  CONSTRAINT "supervisor_assignment_districts_pkey" PRIMARY KEY ("assignment_id", "district_id")
);
CREATE INDEX "supervisor_assignment_districts_district_idx" ON "supervisor_assignment_districts"("district_id", "assignment_id");
ALTER TABLE "supervisor_assignment_districts"
  ADD CONSTRAINT "supervisor_assignment_districts_assignment_id_fkey"
  FOREIGN KEY ("assignment_id") REFERENCES "supervisor_assignments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supervisor_assignment_districts"
  ADD CONSTRAINT "supervisor_assignment_districts_district_id_fkey"
  FOREIGN KEY ("district_id") REFERENCES "districts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "supervisor_assignment_schools" (
  "assignment_id" INTEGER NOT NULL,
  "school_id" INTEGER NOT NULL,
  CONSTRAINT "supervisor_assignment_schools_pkey" PRIMARY KEY ("assignment_id", "school_id")
);
CREATE INDEX "supervisor_assignment_schools_school_idx" ON "supervisor_assignment_schools"("school_id", "assignment_id");
ALTER TABLE "supervisor_assignment_schools"
  ADD CONSTRAINT "supervisor_assignment_schools_assignment_id_fkey"
  FOREIGN KEY ("assignment_id") REFERENCES "supervisor_assignments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supervisor_assignment_schools"
  ADD CONSTRAINT "supervisor_assignment_schools_school_id_fkey"
  FOREIGN KEY ("school_id") REFERENCES "School"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "supervisor_assignment_subjects" (
  "assignment_id" INTEGER NOT NULL,
  "subject_dictionary_id" INTEGER NOT NULL,
  CONSTRAINT "supervisor_assignment_subjects_pkey" PRIMARY KEY ("assignment_id", "subject_dictionary_id")
);
CREATE INDEX "supervisor_assignment_subjects_dict_idx" ON "supervisor_assignment_subjects"("subject_dictionary_id", "assignment_id");
ALTER TABLE "supervisor_assignment_subjects"
  ADD CONSTRAINT "supervisor_assignment_subjects_assignment_id_fkey"
  FOREIGN KEY ("assignment_id") REFERENCES "supervisor_assignments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supervisor_assignment_subjects"
  ADD CONSTRAINT "supervisor_assignment_subjects_subject_dictionary_id_fkey"
  FOREIGN KEY ("subject_dictionary_id") REFERENCES "subject_dictionary"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "supervisor_assignment_teachers" (
  "assignment_id" INTEGER NOT NULL,
  "teacher_user_id" INTEGER NOT NULL,
  CONSTRAINT "supervisor_assignment_teachers_pkey" PRIMARY KEY ("assignment_id", "teacher_user_id")
);
CREATE INDEX "supervisor_assignment_teachers_teacher_idx" ON "supervisor_assignment_teachers"("teacher_user_id", "assignment_id");
ALTER TABLE "supervisor_assignment_teachers"
  ADD CONSTRAINT "supervisor_assignment_teachers_assignment_id_fkey"
  FOREIGN KEY ("assignment_id") REFERENCES "supervisor_assignments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supervisor_assignment_teachers"
  ADD CONSTRAINT "supervisor_assignment_teachers_teacher_user_id_fkey"
  FOREIGN KEY ("teacher_user_id") REFERENCES "teachers"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 6) supervision_audit_events + Append-Only Triggers (D-01: UPDATE, DELETE, and TRUNCATE prohibited)
CREATE TABLE "supervision_audit_events" (
  "id" BIGSERIAL NOT NULL,
  "event_uuid" TEXT NOT NULL,
  "actor_type" "SupervisionAuditActorType" NOT NULL,
  "actor_id" INTEGER NOT NULL,
  "actor_role_at_event" "SupervisionRole",
  "action" VARCHAR(80) NOT NULL,
  "target_type" VARCHAR(60) NOT NULL,
  "target_id" VARCHAR(80) NOT NULL,
  "province_id" INTEGER,
  "district_id" INTEGER,
  "school_id" INTEGER,
  "result" VARCHAR(20) NOT NULL,
  "reason_code" VARCHAR(80),
  "request_id" VARCHAR(80),
  "before_safe" JSONB,
  "after_safe" JSONB,
  "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "supervision_audit_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "supervision_audit_events_event_uuid_key" ON "supervision_audit_events"("event_uuid");
CREATE INDEX "supervision_audit_province_action_idx" ON "supervision_audit_events"("province_id", "action", "occurred_at" DESC);
CREATE INDEX "supervision_audit_actor_idx" ON "supervision_audit_events"("actor_type", "actor_id", "occurred_at" DESC);
CREATE INDEX "supervision_audit_target_idx" ON "supervision_audit_events"("target_type", "target_id", "occurred_at" DESC);

CREATE OR REPLACE FUNCTION prevent_supervision_audit_mutation()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'supervision_audit_events is append-only; % is prohibited', TG_OP
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_supervision_audit_events_immutable
  BEFORE UPDATE OR DELETE ON "supervision_audit_events"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_supervision_audit_mutation();

CREATE TRIGGER trg_supervision_audit_events_no_truncate
  BEFORE TRUNCATE ON "supervision_audit_events"
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_supervision_audit_mutation();
