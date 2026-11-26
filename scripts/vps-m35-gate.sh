#!/usr/bin/env bash
# scripts/vps-m35-gate.sh
# ═══════════════════════════════════════════════════════════════════════════
# 🛡️ سكريبت التشغيل المعزول لبوابات الخادم الحية: M3-AB + M3-C4 + M5-P2-1
#
# يفرض العزل التام على 5 مستويات دون المساس ببيئة الإنتاج (/www/* أو asasprod):
#   1. cgroups v2 (systemd-run --scope): CPUQuota=100%, MemoryMax=2G, TasksMax=128
#   2. PostgreSQL مستقل: دور asas_m35_bench_user محدود + قاعدة asas_m35_bench
#   3. R2 Sandbox حصراً: يرفض التشغيل عند وجود أي متغير R2_* غير R2_SANDBOX_*
#   4. منفذ داخلي مغلق 127.0.0.1:3019 (بدون لمس Nginx أو PM2)
#   5. Watchdog على إنتاج :3010 (يُوقف الاختبار فوراً إذا تعطل أو تباطأ >250ms مرتين)
#      + trap cleanup EXIT يحذف القاعدة والدور ومفاتيح R2 Sandbox ومجلد /tmp/m35-bench
# ═══════════════════════════════════════════════════════════════════════════

set -euo pipefail

if [[ -d "/www/server/nvm/versions/node/v22.19.0/bin" ]]; then
  export PATH="/www/server/nvm/versions/node/v22.19.0/bin:${PATH}"
fi

R2_ENV_FILE=""
SOURCE_DIR=""
APP_TARBALL=""
SKIP_BACKUP="false"
DRY_RUN="false"

PROD_HEALTH_URL="http://127.0.0.1:3010/api/v1"
STAGING_PORT="3019"
RUN_ID="m35_$(date +%Y%m%d_%H%M%S)"
WORK_DIR="/tmp/m35-bench-${RUN_ID}"
STORAGE_DIR="${WORK_DIR}/storage"
APP_DIR="${WORK_DIR}/app"
FIXTURES_DIR="${WORK_DIR}/fixtures"
SANDBOX_ENV_COPY="${WORK_DIR}/.env.r2-sandbox"
PREFIXES_FILE="${WORK_DIR}/r2-prefixes.txt"
REPORT_FILE="${WORK_DIR}/m35-report.json"
WATCHDOG_LOG="${WORK_DIR}/prod-watchdog.jsonl"
FINAL_REPORT_COPY="/tmp/m35-vps-gate-report-${RUN_ID}.json"
FINAL_WATCHDOG_COPY="/tmp/m35-vps-gate-watchdog-${RUN_ID}.jsonl"

SCOPE_UNIT="m35-gate-${RUN_ID}"
DB_NAME="asas_m35_bench_${RUN_ID}"
DB_USER="m35_bench_${RUN_ID}"
DB_PASS=""
DB_CREATED="false"
ROLE_CREATED="false"
WATCHDOG_PID=""

usage() {
  cat <<EOF
Usage:
  bash scripts/vps-m35-gate.sh --r2-env <path> [--source-dir <path> | --app-tarball <path>] [--skip-backup] [--dry-run]

Options:
  --r2-env <path>       ملف متغيرات R2 Sandbox (يجب أن يحتوي R2_SANDBOX_* فقط)
  --source-dir <path>   مجلد تطبيق مبني مسبقاً (يحتوي dist/ و node_modules/ و prisma/)
  --app-tarball <path>  أرشيف tar.gz للمشروع المبني يُفك داخل ${APP_DIR}
  --skip-backup         تخطي أخذ pg_dump احتياطي لـ asasprod (غير موصى به)
  --dry-run             فحص الشروط المسبقة وطباعة الخطة دون إنشاء أو تشغيل أي شيء
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --r2-env)
      R2_ENV_FILE="${2:-}"
      shift 2
      ;;
    --source-dir)
      SOURCE_DIR="${2:-}"
      shift 2
      ;;
    --app-tarball)
      APP_TARBALL="${2:-}"
      shift 2
      ;;
    --skip-backup)
      SKIP_BACKUP="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "❌ Unknown argument: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ -z "${R2_ENV_FILE}" || ! -f "${R2_ENV_FILE}" ]]; then
  echo "❌ --r2-env is required and must point to an existing file" >&2
  exit 1
fi

if [[ "${WORK_DIR}" != /tmp/m35-bench* ]]; then
  echo "❌ SAFETY: WORK_DIR must reside under /tmp/m35-bench*" >&2
  exit 1
fi

# حارس صارم ضد أي متغير R2 إنتاجي داخل ملف R2_ENV_FILE
if grep -E '^[[:space:]]*(export[[:space:]]+)?R2_(ACCOUNT_ID|ACCESS_KEY_ID|SECRET_ACCESS_KEY|BUCKET_NAME|ENDPOINT)[[:space:]]*=' "${R2_ENV_FILE}" >/dev/null 2>&1; then
  echo "❌ SAFETY: ${R2_ENV_FILE} contains non-sandbox R2_* variables. Only R2_SANDBOX_* allowed." >&2
  exit 1
fi

for req_var in \
  R2_SANDBOX_ACCOUNT_ID \
  R2_SANDBOX_ALLOWED_ACCOUNT_ID \
  R2_SANDBOX_BUCKET_NAME \
  R2_SANDBOX_ENDPOINT \
  R2_SANDBOX_ACCESS_KEY_ID \
  R2_SANDBOX_SECRET_ACCESS_KEY
do
  if ! grep -E "^[[:space:]]*(export[[:space:]]+)?${req_var}=" "${R2_ENV_FILE}" >/dev/null 2>&1; then
    echo "❌ Missing ${req_var} in ${R2_ENV_FILE}" >&2
    exit 1
  fi
done

run_psql_admin() {
  local sql="$1"
  if id -u postgres >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"${sql}\""
  else
    psql -h 127.0.0.1 -p 5432 -U postgres -v ON_ERROR_STOP=1 -c "${sql}"
  fi
}

cleanup() {
  local exit_code=$?
  set +e

  if [[ -n "${WATCHDOG_PID}" ]]; then
    kill "${WATCHDOG_PID}" >/dev/null 2>&1 || true
    wait "${WATCHDOG_PID}" 2>/dev/null || true
  fi

  if command -v systemctl >/dev/null 2>&1; then
    systemctl stop "${SCOPE_UNIT}.scope" >/dev/null 2>&1 || true
  fi

  # شبكة أمان ثانية لحذف مفاتيح R2 Sandbox حتى لو انقطعت العملية
  local env_src="${SANDBOX_ENV_COPY}"
  if [[ ! -f "${env_src}" && -f "${R2_ENV_FILE}" ]]; then
    env_src="${R2_ENV_FILE}"
  fi
  if [[ -f "${PREFIXES_FILE}" && -f "${APP_DIR}/dist/src/tools/m35-vps-gate-runner.js" && -f "${env_src}" ]]; then
    local prefixes_csv
    prefixes_csv="$(cat "${PREFIXES_FILE}" 2>/dev/null || true)"
    if [[ -n "${prefixes_csv}" ]]; then
      echo "🧹 Cleanup pass on R2 Sandbox prefixes: ${prefixes_csv}"
      env -i PATH="${PATH}" \
        bash -c "set -a; source '${env_src}'; set +a; node '${APP_DIR}/dist/src/tools/m35-vps-gate-runner.js' --cleanup-only --prefixes '${prefixes_csv}'" \
        >/dev/null 2>&1 || true
    fi
  fi

  if [[ "${DB_CREATED}" == "true" ]]; then
    echo "🧹 Dropping isolated DB ${DB_NAME}..."
    run_psql_admin "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME}';" >/dev/null 2>&1 || true
    run_psql_admin "DROP DATABASE IF EXISTS \"${DB_NAME}\";" >/dev/null 2>&1 || true
  fi

  if [[ "${ROLE_CREATED}" == "true" ]]; then
    echo "🧹 Dropping isolated role ${DB_USER}..."
    run_psql_admin "DROP ROLE IF EXISTS \"${DB_USER}\";" >/dev/null 2>&1 || true
  fi

  if [[ -f "${REPORT_FILE}" ]]; then
    cp "${REPORT_FILE}" "${FINAL_REPORT_COPY}" 2>/dev/null || true
    echo "📄 Report copied to ${FINAL_REPORT_COPY}"
  fi
  if [[ -f "${WATCHDOG_LOG}" ]]; then
    cp "${WATCHDOG_LOG}" "${FINAL_WATCHDOG_COPY}" 2>/dev/null || true
    echo "📄 Watchdog log copied to ${FINAL_WATCHDOG_COPY}"
  fi

  rm -rf "${WORK_DIR}" >/dev/null 2>&1 || true

  echo "🔍 Post-cleanup production check:"
  curl -sf "${PROD_HEALTH_URL}" >/dev/null && echo "  ✅ Prod :3010 healthy" || echo "  ⚠️ Prod :3010 check failed"
  pgrep -a ffmpeg >/dev/null 2>&1 && echo "  ⚠️ Warning: ffmpeg still running" || echo "  ✅ Zero ffmpeg processes"
  if id -u postgres >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
    echo "  🗄️ PG DBs: $(su - postgres -c "psql -tAc \"SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname;\"" | tr '\n' ' ')"
  fi
  command -v pm2 >/dev/null 2>&1 && pm2 status || true

  exit "${exit_code}"
}

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "🧪 DRY RUN MODE — No DB, files, R2, or systemd scope will be created."
  echo "  RUN_ID=${RUN_ID}"
  echo "  WORK_DIR=${WORK_DIR}"
  echo "  DB_NAME=${DB_NAME} (isolated role=${DB_USER})"
  echo "  R2_ENV_FILE=${R2_ENV_FILE} (validated sandbox-only)"
  echo "  STAGING_PORT=${STAGING_PORT}"
  echo "  PROD_WATCHDOG=${PROD_HEALTH_URL}"
  echo "  SCOPE=systemd-run --scope --unit=${SCOPE_UNIT} CPUQuota=100% MemoryMax=2G TasksMax=128 IOWeight=50"
  exit 0
fi

trap cleanup EXIT INT TERM

echo "═══ Phase 0: Pre-flight checks ═══"
for bin in node npx psql pg_dump ffmpeg ffprobe systemd-run curl openssl; do
  command -v "${bin}" >/dev/null 2>&1 || { echo "❌ Missing binary: ${bin}" >&2; exit 1; }
done

FREE_GB=$(df -BG / | awk 'NR==2 {gsub("G","",$4); print $4}')
MEM_AVAIL_MB=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
echo "  Disk Free (/): ${FREE_GB} GB | MemAvailable: ${MEM_AVAIL_MB} MB"
if [[ "${FREE_GB}" -lt 10 || "${MEM_AVAIL_MB}" -lt 4096 ]]; then
  echo "❌ Insufficient resources (need >= 10GB disk and >= 4096MB RAM)" >&2
  exit 1
fi

curl -sf "${PROD_HEALTH_URL}" >/dev/null || {
  echo "❌ Production ${PROD_HEALTH_URL} is not responding before test start" >&2
  exit 1
}

if [[ "${SKIP_BACKUP}" != "true" ]]; then
  mkdir -p "${HOME}/backups"
  BACKUP_FILE="${HOME}/backups/asasprod_pre_m35_${RUN_ID}.dump"
  echo "💾 Taking fresh backup of asasprod -> ${BACKUP_FILE}"
  if id -u postgres >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
    su - postgres -c "pg_dump -d asasprod -Fc" > "${BACKUP_FILE}"
  else
    pg_dump -h 127.0.0.1 -p 5432 -U asasuser -d asasprod -Fc -f "${BACKUP_FILE}"
  fi
  if [[ ! -s "${BACKUP_FILE}" ]]; then
    echo "❌ Backup file ${BACKUP_FILE} is empty or missing" >&2
    exit 1
  fi
  ls -lh "${BACKUP_FILE}"
fi

mkdir -p "${APP_DIR}" "${STORAGE_DIR}" "${FIXTURES_DIR}"
cp "${R2_ENV_FILE}" "${SANDBOX_ENV_COPY}"
chmod 600 "${SANDBOX_ENV_COPY}"

if [[ -n "${APP_TARBALL}" ]]; then
  tar -xzf "${APP_TARBALL}" -C "${APP_DIR}"
elif [[ -n "${SOURCE_DIR}" ]]; then
  cp -a "${SOURCE_DIR}/." "${APP_DIR}/"
else
  echo "❌ Provide --source-dir or --app-tarball" >&2
  exit 1
fi

if [[ ! -d "${APP_DIR}/node_modules" ]]; then
  echo "📦 Installing Linux native node_modules in ${APP_DIR}..."
  (cd "${APP_DIR}" && npm ci --no-audit --no-fund && npx prisma generate)
fi

if [[ ! -f "${APP_DIR}/dist/src/tools/m35-vps-gate-runner.js" ]]; then
  echo "❌ Missing ${APP_DIR}/dist/src/tools/m35-vps-gate-runner.js (run npm run build first)" >&2
  exit 1
fi

DB_PASS="$(openssl rand -hex 24)"
STG_JWT_SECRET="$(openssl rand -base64 32)"
STG_ENC_KEY="$(openssl rand -base64 32)"
STG_HMAC_KEY="$(openssl rand -base64 32)"
DATABASE_URL_ISOLATED="postgresql://${DB_USER}:${DB_PASS}@127.0.0.1:5432/${DB_NAME}"

echo "🗄️ Creating isolated PostgreSQL role & database (${DB_NAME})..."
run_psql_admin "CREATE ROLE \"${DB_USER}\" WITH LOGIN PASSWORD '${DB_PASS}' NOSUPERUSER NOCREATEDB NOCREATEROLE;"
ROLE_CREATED="true"
run_psql_admin "CREATE DATABASE \"${DB_NAME}\" OWNER \"${DB_USER}\";"
DB_CREATED="true"
run_psql_admin "REVOKE ALL ON DATABASE asasprod FROM \"${DB_USER}\";" >/dev/null 2>&1 || true

echo "🧱 Applying Prisma migrations on isolated DB..."
(
  cd "${APP_DIR}"
  DATABASE_URL="${DATABASE_URL_ISOLATED}" npx prisma migrate deploy
)

# تشغيل Watchdog لمراقبة استقرار وزمن استجابة الإنتاج
(
  consec_slow=0
  while true; do
    ts="$(date -Iseconds)"
    probe="$(curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time 2 "${PROD_HEALTH_URL}" || echo '000 2.000')"
    code="${probe%% *}"
    sec="${probe##* }"
    ms="$(awk -v s="${sec}" 'BEGIN { printf "%.1f", s * 1000 }')"
    printf '{"ts":"%s","code":"%s","ms":%s}\n' "${ts}" "${code}" "${ms}" >> "${WATCHDOG_LOG}"

    if [[ "${code}" != "200" ]]; then
      echo "🚨 WATCHDOG ABORT: Prod ${PROD_HEALTH_URL} returned HTTP ${code}" >&2
      systemctl stop "${SCOPE_UNIT}.scope" >/dev/null 2>&1 || true
      exit 1
    fi

    is_slow="$(awk -v m="${ms}" 'BEGIN { print (m > 250.0) ? 1 : 0 }')"
    if [[ "${is_slow}" -eq 1 ]]; then
      consec_slow=$((consec_slow + 1))
      if [[ "${consec_slow}" -ge 2 ]]; then
        echo "🚨 WATCHDOG ABORT: Prod latency > 250ms twice consecutively (${ms}ms)" >&2
        systemctl stop "${SCOPE_UNIT}.scope" >/dev/null 2>&1 || true
        exit 1
      fi
    else
      consec_slow=0
    fi
    sleep 2
  done
) &
WATCHDOG_PID=$!

echo "🚀 Launching M35 Gate inside isolated systemd-run scope (${SCOPE_UNIT})..."
systemd-run --scope --unit="${SCOPE_UNIT}" \
  -p CPUQuota=100% \
  -p MemoryMax=2G \
  -p TasksMax=128 \
  -p IOWeight=50 \
  env -i \
    PATH="${PATH}" \
    HOME="${WORK_DIR}" \
    NODE_ENV="staging" \
    APP_ENV="staging" \
    PORT="${STAGING_PORT}" \
    DATABASE_URL="${DATABASE_URL_ISOLATED}" \
    JWT_SECRET="${STG_JWT_SECRET}" \
    ACTIVATION_CODE_ENC_KEY_V1="${STG_ENC_KEY}" \
    ACTIVATION_CODE_HMAC_KEY_V1="${STG_HMAC_KEY}" \
    MEDIA_STORAGE_PATH="${STORAGE_DIR}" \
    BACKUP_STORAGE_PATH="${WORK_DIR}/backups" \
    VIDEO_UPLOAD_ENABLED="true" \
    VIDEO_FASTPATH_ENABLED="true" \
    MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK="true" \
    MEDIA_R2_KINDS="IMAGE,AUDIO,DOCUMENT" \
    MEDIA_R2_OWNERS="PLATFORM,SCHOOL" \
    MEDIA_QUEUE_KINDS="IMAGE,AUDIO" \
    MEDIA_DIRECT_UPLOAD_KINDS="IMAGE,AUDIO,DOCUMENT,VIDEO" \
    MEDIA_DIRECT_UPLOAD_OWNERS="PLATFORM,SCHOOL" \
    MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS="" \
    VIDEO_FFMPEG_PRESET="veryfast" \
    VIDEO_FFMPEG_THREADS="1" \
    VIDEO_FFMPEG_DECODE_THREADS="1" \
    VIDEO_FFMPEG_FILTER_THREADS="1" \
    VIDEO_TRANSCODE_CONCURRENCY="1" \
    MEDIA_FFMPEG_NICE="15" \
    MEDIA_FFMPEG_IONICE_CLASS="2" \
    MEDIA_FFMPEG_IONICE_LEVEL="7" \
    WORKER_MAX_LOAD_AVG="2.6" \
    WORKER_MAX_CPU_PCT="70" \
    WORKER_MIN_FREE_RAM_MB="2048" \
    MEDIA_WORKER_MIN_FREE_BYTES="5368709120" \
    M35_RUN_ID="${RUN_ID}" \
    M35_FIXTURES_DIR="${FIXTURES_DIR}" \
    M35_REPORT_PATH="${REPORT_FILE}" \
    M35_CLEANUP_PREFIXES_FILE="${PREFIXES_FILE}" \
    bash -c "set -a; source '${SANDBOX_ENV_COPY}'; set +a; cd '${APP_DIR}' && node dist/src/tools/m35-vps-gate-runner.js"

echo "✅ M35 Gate completed successfully."

