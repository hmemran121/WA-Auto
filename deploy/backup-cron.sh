#!/usr/bin/env bash
# ==============================================================================
# Automated Daily PostgreSQL Backup Script for WA-Auto (EAIOS Production Standard)
# Run via crontab: 0 3 * * * /bin/bash /var/www/wa-auto/deploy/backup-cron.sh
# ==============================================================================

set -e

BACKUP_DIR="/var/backups/wa_auto"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
DB_NAME="wa_auto_prod"
DB_USER="wa_admin"
RETENTION_DAYS=14

mkdir -p "${BACKUP_DIR}"

BACKUP_FILE="${BACKUP_DIR}/${DB_NAME}_${TIMESTAMP}.sql.gz"

echo "[$(date)] 📦 Starting PostgreSQL automated backup for ${DB_NAME}..."

# Export database dump compressed directly
PGPASSWORD="${PG_PASSWORD:-wa_admin}" pg_dump -U "${DB_USER}" -h localhost "${DB_NAME}" | gzip > "${BACKUP_FILE}"

# Set permissions
chmod 600 "${BACKUP_FILE}"

FILE_SIZE=$(du -h "${BACKUP_FILE}" | cut -f1)
echo "[$(date)] ✅ Backup completed successfully: ${BACKUP_FILE} (Size: ${FILE_SIZE})"

# Delete backups older than retention period
echo "[$(date)] 🧹 Purging backups older than ${RETENTION_DAYS} days..."
find "${BACKUP_DIR}" -type f -name "${DB_NAME}_*.sql.gz" -mtime +${RETENTION_DAYS} -exec rm -f {} \;
echo "[$(date)] ✨ Backup and cleanup cycle finished."

