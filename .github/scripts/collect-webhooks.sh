#!/usr/bin/env bash
# Monta a lista de webhooks do EasyPanel a partir de variáveis de ambiente.
#
# Entrada:
#   SERVICE_VARS  pares `serviço:VARIAVEL` separados por espaço, por exemplo
#                 "api:WH_API worker-etl:WH_WORKER_ETL". Cada VARIAVEL vem do
#                 `env:` do step, alimentada por um secret.
# Saída ($GITHUB_OUTPUT, ou stdout fora do Actions):
#   webhooks  `serviço|url` separados por espaço (só os que têm secret)
#   skipped   serviços sem secret cadastrado (exigem reinício manual se o
#             serviço existir no painel)
#   count     quantidade de webhooks
#
# Os valores nunca são impressos; o log mostra só nomes de serviço.
set -euo pipefail
set -f

OUT=${GITHUB_OUTPUT:-/dev/stdout}
WEBHOOKS=""
SKIPPED=""
COUNT=0
for pair in ${SERVICE_VARS:-}; do
  name=${pair%%:*}
  var=${pair#*:}
  case "$var" in
    ''|*[!A-Za-z0-9_]*) echo "::error::Nome de variável inválido para $name"; exit 1 ;;
  esac
  # Trim de \r\n: valores colados no GitHub UI com Enter acidental quebravam
  # o parser de $GITHUB_OUTPUT com "Invalid format".
  url=$(printf '%s' "${!var:-}" | tr -d '\r\n ')
  if [ -z "$url" ]; then
    SKIPPED="$SKIPPED $name"
    continue
  fi
  WEBHOOKS="$WEBHOOKS $name|$url"
  COUNT=$((COUNT+1))
done
WEBHOOKS=$(echo $WEBHOOKS)
SKIPPED=$(echo $SKIPPED)
{
  echo "webhooks=$WEBHOOKS"
  echo "skipped=$SKIPPED"
  echo "count=$COUNT"
} >> "$OUT"
echo "Webhooks cadastrados: $COUNT. Sem secret: ${SKIPPED:-nenhum}." >&2
