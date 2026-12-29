#!/usr/bin/env bash
# Publica uma atualização OTA do app mobile (GitHub Actions do repo mobile).
#
# Instalado em /usr/local/sbin/eplenarius-ota-install e amarrado à chave do repo mobile:
#   command="/usr/local/sbin/eplenarius-ota-install",restrict ssh-ed25519 AAAA... github-actions-eplenarius-ota
#
# Comandos:
#   "ota <runtimeVersion> <updateId> [teste|producao]" + tar.gz no stdin (gerado por scripts/ota.mjs)
#       teste    → só os tablets com APK do canal de teste recebem (slot "teste")
#       producao → todos recebem (slot "current"; o teste acompanha). Padrão, se omitido.
#   "promote <runtimeVersion>" → leva para produção a versão que está no canal de teste.
# Só arquivos estáticos: nada do pacote é executado. O manifesto já vem ASSINADO de fora
# da VPS — o app recusa qualquer manifesto sem a assinatura do certificado embutido no APK.
set -euo pipefail

ROOT=/srv/sites/eplenarius-updates
LOG=/var/log/eplenarius-ota.log
KEEP=5

log() { echo "[$(date -Is)] $*" | tee -a "$LOG"; }
die() { log "ERRO: $*"; exit 1; }

valid_rt() { [[ "$1" =~ ^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$ && "$1" != *..* ]] || { echo "runtime inválido" >&2; exit 2; }; }

# Troca atômica do slot servido ("current" = produção, "teste" = canal de teste)
point() { ln -sfn "$3" "$1/.$2.tmp" && mv -Tf "$1/.$2.tmp" "$1/$2"; }

prune() {
  # Mantém as $KEEP mais recentes; as servidas em produção e teste nunca são apagadas
  local dir=$1 cur tst
  cur=$(readlink "$dir/current" 2>/dev/null || true)
  tst=$(readlink "$dir/teste" 2>/dev/null || true)
  find "$dir" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%T@ %f\n' | sort -rn | awk -v k="$KEEP" 'NR>k {print $2}' \
    | while read -r old; do [ "$old" = "$cur" ] || [ "$old" = "$tst" ] || rm -rf "${dir:?}/$old"; done
}

publish() {
  local rt=$1 id=$2 ch=$3
  valid_rt "$rt"
  [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "id inválido" >&2; exit 2; }
  [[ "$ch" = teste || "$ch" = producao ]] || { echo "canal inválido" >&2; exit 2; }

  local dir="$ROOT/$rt/android"
  install -d -m 755 "$dir"
  STAGE=$(mktemp -d "$dir/.stage.XXXXXX")
  trap 'rm -rf "${STAGE:-}"' EXIT

  head -c 104857600 | tar xzf - -C "$STAGE" --no-same-owner --no-same-permissions || die "pacote inválido"
  [ -f "$STAGE/manifest.multipart" ] || die "pacote sem manifest.multipart"
  grep -q "\"id\":\"$id\"" "$STAGE/manifest.multipart" || die "id do manifesto não confere com o comando"
  grep -q "\"runtimeVersion\":\"$rt\"" "$STAGE/manifest.multipart" || die "runtime do manifesto não confere"
  [ -z "$(find "$STAGE" -mindepth 1 ! -type f ! -type d)" ] || die "pacote com links/arquivos especiais"
  chmod -R u=rwX,go=rX "$STAGE"

  rm -rf "${dir:?}/$id"
  mv "$STAGE" "$dir/$id"
  STAGE=

  point "$dir" teste "$id"
  [ "$ch" = producao ] && point "$dir" current "$id"
  prune "$dir"
  log "publicada $id (runtime $rt, canal $ch)"
}

promote() {
  local rt=$1
  valid_rt "$rt"
  local dir="$ROOT/$rt/android" id
  id=$(readlink "$dir/teste" 2>/dev/null) || die "nada no canal de teste do runtime $rt"
  [ -f "$dir/$id/manifest.multipart" ] || die "versão de teste $id incompleta"
  point "$dir" current "$id"
  log "promovida $id para produção (runtime $rt)"
}

main() {
  local verb a b c
  read -r verb a b c _ <<<"${SSH_ORIGINAL_COMMAND:-}"
  exec 9>/var/lock/eplenarius-ota.lock
  flock -w 60 9 || die "outra publicação em andamento"
  case "$verb" in
    ota) publish "$a" "$b" "${c:-producao}" ;;
    promote) promote "$a" ;;
    *) echo "comando não permitido" >&2; exit 2 ;;
  esac
}

main "$@"
