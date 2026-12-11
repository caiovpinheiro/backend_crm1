#!/usr/bin/env bash
# Confere, depois de uma publicação, que cada serviço obrigatório está rodando o
# SHA esperado: consulta GET /api/health/deploy-integrity?expected=<sha> da API
# até o relatório ficar OK ou o prazo acabar.
#
# Estados que o relatório pode acusar por serviço:
#   DIVERGENTE  roda outro SHA (código desatualizado)
#   PARCIAL     parte das instâncias no SHA novo, parte no velho
#   SEM_SINAL   nenhuma instância com sinal de vida (não subiu / travou no boot)
#   SEM GATILHO (vem de SKIPPED) serviço obrigatório sem Deploy Hook
#
# Entrada (variáveis de ambiente):
#   BASE_URL      origem da API (ex.: https://api.exemplo.com), sem barra final
#   HEALTH_TOKEN  mesmo valor do HEALTH_TOKEN da API (secret do GitHub)
#   EXPECTED_SHA  commit que acabou de ser publicado
#   MODE          "enforce" = o step FALHA (exit 1) se não confirmar;
#                 qualquer outro valor (padrão "report") = SÓ RELATA: erros viram
#                 anotações e resumo, mas o step sai 0.
#   DEADLINE_SEC  prazo total (padrão 600; cobre ~300 s de migração da API)
#   INTERVAL_SEC  espera entre consultas (padrão 15)
#   SKIPPED       serviços sem gatilho (collect-webhooks.sh), só para o relatório
#   DEPLOY_ENV    "prod" ou "dev" (rótulo)
#   CURL, SLEEP   binários (os testes locais usam falsos)
#
# O token e as URLs nunca são impressos.
set -uo pipefail
set -f

BASE_URL=${BASE_URL:-}
EXPECTED_SHA=${EXPECTED_SHA:-}
MODE=${MODE:-report}
DEADLINE_SEC=${DEADLINE_SEC:-600}
INTERVAL_SEC=${INTERVAL_SEC:-15}
SKIPPED=${SKIPPED:-}
DEPLOY_ENV=${DEPLOY_ENV:-?}
CURL=${CURL:-curl}
SLEEP=${SLEEP:-sleep}
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}

if [ "$MODE" = "enforce" ]; then LABEL="exige"; else LABEL="só relata"; MODE=report; fi

finish() { # $1 = código que o modo "exige" usaria
  if [ "$MODE" = "enforce" ]; then exit "$1"; fi
  exit 0
}

if [ -z "$BASE_URL" ] || [ -z "${HEALTH_TOKEN:-}" ]; then
  echo "::error title=Verificação de versão ($LABEL)::BASE_URL ou HEALTH_TOKEN ausente; não consegui conferir a versão dos serviços ($DEPLOY_ENV)."
  echo "Verificação pós-publicação ($DEPLOY_ENV, $LABEL): NÃO EXECUTADA (falta URL ou token)." >> "$SUMMARY"
  finish 1
fi
if ! [[ "$EXPECTED_SHA" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
  echo "::error title=Verificação de versão ($LABEL)::EXPECTED_SHA inválido."
  finish 1
fi
command -v jq >/dev/null 2>&1 || { echo "::error title=Verificação de versão ($LABEL)::jq não encontrado."; finish 1; }

URL="${BASE_URL%/}/api/health/deploy-integrity?expected=${EXPECTED_SHA}"
# Só cobra os serviços obrigatórios deste ambiente (o DEV não tem todos).
case "$DEPLOY_ENV" in prod|dev) URL="${URL}&env=${DEPLOY_ENV}" ;; esac
START=$(date +%s)
BODY=""
LAST_FAILURE="sem resposta"
ATTEMPT=0
while :; do
  ATTEMPT=$((ATTEMPT+1))
  RESP=$("$CURL" -sS --max-time 20 -w $'\n%{http_code}' -H "X-Health-Token: ${HEALTH_TOKEN}" "$URL" 2>/dev/null) || RESP=$'\n000'
  CODE=${RESP##*$'\n'}
  BODY=${RESP%$'\n'*}
  if [ "$CODE" = "200" ] && printf '%s' "$BODY" | jq -e '.services | type == "array"' >/dev/null 2>&1; then
    if printf '%s' "$BODY" | jq -e '.ok == true' >/dev/null 2>&1; then
      LAST_FAILURE=""
      break
    fi
    LAST_FAILURE="serviços ainda não confirmados"
  elif [ "$CODE" = "401" ]; then
    echo "::error title=Verificação de versão ($LABEL)::A API recusou o token (401). Confira o secret HEALTH_TOKEN deste ambiente."
    echo "Verificação pós-publicação ($DEPLOY_ENV, $LABEL): token recusado (401)." >> "$SUMMARY"
    finish 1
  elif [ "$CODE" = "404" ]; then
    LAST_FAILURE="a API ainda não tem o endpoint (404): versão sem o mecanismo, ou a API nova ainda não subiu"
  else
    LAST_FAILURE="HTTP $CODE"
  fi
  NOW=$(date +%s)
  if [ $((NOW - START)) -ge "$DEADLINE_SEC" ]; then break; fi
  echo "Consulta $ATTEMPT: $LAST_FAILURE. Nova tentativa em ${INTERVAL_SEC}s." >&2
  "$SLEEP" "$INTERVAL_SEC"
done

REF_SRC=$(printf '%s' "$BODY" | jq -r '.expectedSource // "?"' 2>/dev/null || echo "?")
{
  echo ""
  echo "### Verificação pós-publicação ($DEPLOY_ENV) — modo: $LABEL"
  echo ""
  echo "Versão esperada: \`${EXPECTED_SHA:0:12}\`."
} >> "$SUMMARY"

if [ -z "$LAST_FAILURE" ]; then
  N=$(printf '%s' "$BODY" | jq -r '.summary.ok')
  T=$(printf '%s' "$BODY" | jq -r '.summary.total')
  NV=$(printf '%s' "$BODY" | jq -r '.summary.notVerifiable')
  echo "Confirmados: $N de $T serviços na versão esperada ($NV não verificáveis)." | tee -a "$SUMMARY" >&2
  for name in $SKIPPED; do
    echo "::error title=SEM GATILHO ($LABEL)::$name ($DEPLOY_ENV) não tem Deploy Hook: a publicação não o atualiza sozinha (a versão só muda por Deploy manual)."
  done
  exit 0
fi

echo "::error title=Publicação NÃO confirmada ($LABEL)::Prazo de ${DEADLINE_SEC}s esgotado em $DEPLOY_ENV: $LAST_FAILURE."
if printf '%s' "$BODY" | jq -e '.services | type == "array"' >/dev/null 2>&1; then
  {
    echo ""
    echo "| Serviço | Estado | Detalhe |"
    echo "|---|---|---|"
  } >> "$SUMMARY"
  while IFS=$'\t' read -r NAME STATE DETAIL; do
    [ -z "$NAME" ] && continue
    echo "::error title=$STATE ($LABEL)::$NAME ($DEPLOY_ENV): $DETAIL"
    echo "| \`$NAME\` | **$STATE** | $DETAIL |" >> "$SUMMARY"
  done < <(printf '%s' "$BODY" | jq -r '.services[] | select(.blocking == true) | [.name, .state, .detail] | @tsv')
else
  echo "Sem relatório da API: $LAST_FAILURE." >> "$SUMMARY"
fi
for name in $SKIPPED; do
  echo "::error title=SEM GATILHO ($LABEL)::$name ($DEPLOY_ENV) não tem Deploy Hook: a publicação não o atualiza sozinha (a versão só muda por Deploy manual)."
  echo "| \`$name\` | **SEM GATILHO** | a publicação não o atualiza sozinha (sem Deploy Hook) |" >> "$SUMMARY"
done
echo "Referência de versão: $REF_SRC." >> "$SUMMARY"
finish 1
