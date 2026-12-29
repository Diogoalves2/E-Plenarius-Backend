#!/usr/bin/env bash
# Backup diário do banco + uploads. Instalado na VPS em /usr/local/sbin/eplenarius-backup
# (fora do alcance do deploy automático). Cron (root):
#   15 3 * * * /usr/local/sbin/eplenarius-backup >> /var/log/eplenarius-backup.log 2>&1
set -euo pipefail
umask 077
cd /srv/sites/eplenarius
set -a; . ./.env.prod; set +a

STAMP=$(date +%Y%m%d-%H%M)
KEEP_DAYS=${KEEP_DAYS:-14}
mkdir -p backups

docker exec eplenarius_db pg_dump -U "${DB_USER:-eplenarius}" -d "${DB_NAME:-eplenarius}" -Fc \
  > "backups/db-$STAMP.dump"
docker run --rm -v eplenarius_uploads:/u:ro -v "$PWD/backups":/b alpine \
  tar czf "/b/uploads-$STAMP.tgz" -C /u .

find backups -type f -mtime +"$KEEP_DAYS" -delete
echo "[$(date -Is)] backup ok: db-$STAMP.dump uploads-$STAMP.tgz"

# ── Cópia externa: AWS S3 São Paulo, criptografada com age, imutável por 90 dias (Object Lock) ──
# Pacote diário = dump do banco + uploads + .env.prod (AUDIT_HMAC_KEY!). Só a chave PÚBLICA fica aqui;
# a privada fica offline com o dono. A chave AWS só pode enviar (não lê, não apaga).
# Configuração: eplenarius-offsite-setkey (chave AWS) + age-recipient.txt (chave pública).
OFFSITE_CONF=/root/.config/eplenarius-offsite
OFFSITE_BUCKET=${OFFSITE_BUCKET:-backup-vps-k7q3m2}
OFFSITE_STATUS=/var/lib/eplenarius-offsite

offsite() {
  if [ ! -f "$OFFSITE_CONF/aws.env" ] || [ ! -s "$OFFSITE_CONF/age-recipient.txt" ]; then
    echo "[$(date -Is)] offsite: NÃO CONFIGURADO (rode eplenarius-offsite-setkey)"; return 1
  fi
  local name="eplenarius-$STAMP.tar.age" tmp
  tmp=$(mktemp -d /tmp/eplen-offsite.XXXXXX)
  trap 'rm -rf "$tmp"' RETURN
  # (set -e não vale dentro de "if ! offsite": cada passo checado com || return 1)
  cp ".env.prod" "$tmp/env.prod" || return 1
  tar cf - -C backups "db-$STAMP.dump" "uploads-$STAMP.tgz" -C "$tmp" env.prod \
    | age -R "$OFFSITE_CONF/age-recipient.txt" -o "$tmp/$name" || return 1
  rm -f "$tmp/env.prod"
  [ -s "$tmp/$name" ] || return 1
  ( set -a; . "$OFFSITE_CONF/aws.env"; AWS_EC2_METADATA_DISABLED=true; set +a
    aws s3 cp "$tmp/$name" "s3://$OFFSITE_BUCKET/db/eplenarius/$name" \
      --region sa-east-1 --storage-class GLACIER_IR --checksum-algorithm SHA256 --only-show-errors ) || return 1
  install -d -m 755 "$OFFSITE_STATUS" || return 1
  printf '%s %s %s\n' "$(date -Is)" "$name" "$(stat -c %s "$tmp/$name")" > "$OFFSITE_STATUS/last-ok"
  echo "[$(date -Is)] offsite ok: s3://$OFFSITE_BUCKET/db/eplenarius/$name ($(du -h "$tmp/$name" | cut -f1))"
}

if ! offsite; then
  echo "[$(date -Is)] offsite: FALHOU — backup local ok, cópia externa não enviada"
  exit 1
fi
