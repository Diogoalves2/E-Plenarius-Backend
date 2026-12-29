#!/usr/bin/env bash
# Grava a chave AWS (só envio) do backup externo. Instalado em /usr/local/sbin/eplenarius-offsite-setkey.
# Rode na VPS, interativo:  ssh -t emas eplenarius-offsite-setkey
# A chave secreta não aparece na tela nem fica no histórico do shell.
set -euo pipefail
umask 077
D=/root/.config/eplenarius-offsite
install -d -m 700 "$D"
read -rp "Access key ID (começa com AKIA): " id
read -rsp "Secret access key (não aparece ao digitar): " sec; echo
id=$(printf '%s' "$id" | tr -d '[:space:]'); sec=$(printf '%s' "$sec" | tr -d '[:space:]')
[[ "$id" =~ ^AKIA[0-9A-Z]{16}$ ]] || { echo "✗ Access key ID inválido"; exit 1; }
[[ "$sec" =~ ^[A-Za-z0-9/+]{40}$ ]] || { echo "✗ Secret access key inválida (devem ser 40 caracteres)"; exit 1; }
printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n' "$id" "$sec" > "$D/aws.env.tmp"
mv -f "$D/aws.env.tmp" "$D/aws.env"
echo "✔ Chave salva em $D/aws.env (só root lê)."
