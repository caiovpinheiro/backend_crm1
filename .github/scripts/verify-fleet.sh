#!/usr/bin/env bash
# Confere, depois de uma publicação, que cada serviço obrigatório está rodando o
# SHA esperado: consulta GET /api/health/deploy-integrity?expected=<sha> da API
# até o relatório ficar OK ou o prazo acabar.
#
# Confirmação: UMA consulta OK não basta (uma instância nova fica "assentada" em
# 30 s e um loop de quedas com intervalo >= 30 s parece saudável nesse instante).
# Só confirma com duas consultas OK seguidas, CONFIRM_GAP_SEC (210 s) ou mais
# distantes, com as MESMAS instâncias assentadas (instanceId). Se alguma
# instância muda no meio (reinício), ou se uma consulta falha (404, 5xx,
# timeout), a contagem recomeça. Além disso a API marca INSTAVEL quando o modo
# teve mais de 2 x réplicas boots em 10 min (o membro do índice sobrevive à
# chave). Um loop que começa junto com a publicação é pego até período ~P (ver
# docs/operacao/integridade-das-publicacoes.md, seção da simulação). Limite: uma
# queda que ainda não aconteceu (instância que cai só depois de ~4 min no ar) não
# é detectável aqui.
#
# Pior caso de tempo do passo (o resumo final precisa caber no timeout-minutes
# do passo, 16 min = 960 s): polling até DEADLINE_SEC + CONFIRM_GAP_SEC = 810 s,
# mais a última espera (INTERVAL_SEC = 15) e a última consulta (curl 20 s), mais
# a consulta de saúde (curl 20 s): ~865 s. Folga de ~95 s.
#
# Estados que o relatório pode acusar por serviço:
#   DIVERGENTE  roda outro SHA (código desatualizado)
#   PARCIAL     parte das instâncias no SHA novo, parte no velho
#   SEM_SINAL   nenhuma instância assentada (não subiu / travou no boot / loop de quedas)
#   INSTAVEL    mais instâncias vivas do que réplicas (reinícios em sequência)
#   SEM GATILHO (vem de SKIPPED) serviço obrigatório sem Deploy Hook. NÃO é
#               esperado: nunca vai convergir sozinho, então não segura o prazo
#               (é relatado, com a versão que ele roda agora). Em MODE=enforce,
#               se estiver divergente ou sem sinal, o step sai 1 DEPOIS de relatar,
#               sem esperar por ele; em report só anota.
#   (SKIPPED também é filtrado pelo manifesto: serviço com [env].required=false
#   no ambiente, como api-public/crm-mcp/worker-distribution no DEV, não existe
#   no relatório daquele ambiente e NÃO reprova; só é anotado.)
#
# O que "confirmado" quer dizer: versão certa e sinal de vida contínuo (mais de
# 25 s, sem loop de quedas). NÃO prova que o worker consome a fila. A saúde da
# API (/api/health) é consultada no fim e só relatada.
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
#   CONFIRM_GAP_SEC  distância mínima entre as duas consultas OK (padrão 210)
#   MANIFEST      manifesto dos serviços (padrão deploy/services.json), só para saber
#                 quais serviços sem gatilho são exigidos no ambiente
#   SKIPPED       serviços sem gatilho (collect-webhooks.sh), só para o relatório
#   DEPLOY_ENV    "prod" ou "dev" (rótulo)
#   CURL, SLEEP, CLOCK  binários (os testes locais usam falsos; CLOCK imprime
#                 os segundos atuais, ignora os argumentos)
#
# O token e as URLs nunca são impressos.
set -uo pipefail
set -f

BASE_URL=${BASE_URL:-}
EXPECTED_SHA=${EXPECTED_SHA:-}
MODE=${MODE:-report}
DEADLINE_SEC=${DEADLINE_SEC:-600}
INTERVAL_SEC=${INTERVAL_SEC:-15}
CONFIRM_GAP_SEC=${CONFIRM_GAP_SEC:-210}
MANIFEST=${MANIFEST:-deploy/services.json}
SKIPPED=${SKIPPED:-}
DEPLOY_ENV=${DEPLOY_ENV:-?}
CURL=${CURL:-curl}
SLEEP=${SLEEP:-sleep}
CLOCK=${CLOCK:-date}
now_s() { "$CLOCK" +%s; }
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

# Serviço sem gatilho que o manifesto marca como NÃO exigido neste ambiente
# ([env].required == false) não faz parte do relatório do ambiente (env=): não
# reprova, só é anotado. Serviço exigido, desconhecido do manifesto, ou manifesto
# ilegível: continua em SKIPPED (comportamento conservador, como antes).
NOT_REQUIRED=""
case "$DEPLOY_ENV" in
  prod|dev)
    if [ -r "$MANIFEST" ] && jq -e '.services | type == "array"' "$MANIFEST" >/dev/null 2>&1; then
      KEPT=""
      for name in $SKIPPED; do
        req=$(jq -r --arg env "$DEPLOY_ENV" --arg n "$name" \
          '[.services[] | select(.name == $n) | (.[$env].required | tostring)] | first // "unknown"' "$MANIFEST" 2>/dev/null)
        if [ "$req" = "false" ]; then NOT_REQUIRED="$NOT_REQUIRED $name"; else KEPT="$KEPT $name"; fi
      done
      SKIPPED=$(echo $KEPT)
      NOT_REQUIRED=$(echo $NOT_REQUIRED)
    fi
    ;;
esac

URL="${BASE_URL%/}/api/health/deploy-integrity?expected=${EXPECTED_SHA}"
# Só cobra os serviços obrigatórios deste ambiente (o DEV não tem todos).
case "$DEPLOY_ENV" in prod|dev) URL="${URL}&env=${DEPLOY_ENV}" ;; esac
# Pronto = há SHA esperado e nenhum serviço bloqueante, EXCETO os sem gatilho
# (esses não convergem sozinhos; esperar por eles gastaria o prazo inteiro).
READY_FILTER='($sk | split(" ") | map(select(length > 0))) as $s
  | (.expectedSha != null)
  and ([.services[] | select(.blocking == true) | .name as $n | select(($s | any(. == $n)) | not)] | length == 0)'
# Só os bloqueantes que ainda são esperados.
WAITING_FILTER='($sk | split(" ") | map(select(length > 0))) as $s
  | .services[] | select(.blocking == true) | .name as $n | select(($s | any(. == $n)) | not)
  | [.name, .state, .detail] | @tsv'
# Estado atual de um serviço sem gatilho.
SKIPPED_STATE_FILTER='.services[] | select(.name == $n) | "\(.state): \(.detail)"'
SKIPPED_BLOCKING_FILTER='.services[] | select(.name == $n) | .blocking == true'
# Instâncias assentadas dos serviços esperados: a "impressão digital" que precisa
# ser a mesma nas duas consultas OK.
SIGNATURE_FILTER='($sk | split(" ") | map(select(length > 0))) as $s
  | [.services[] | .name as $n | select(($s | any(. == $n)) | not)
     | (.instances // [])[] | select(.settled == true) | "\($n)=\(.instanceId)"]
  | sort | join(",")'
START=$(now_s)
BODY=""
LAST_FAILURE="sem resposta"
ATTEMPT=0
CAND_SET=0
CAND_SIG=""
CAND_AT=0
while :; do
  ATTEMPT=$((ATTEMPT+1))
  RESP=$("$CURL" -sS --max-time 20 -w $'\n%{http_code}' -H "X-Health-Token: ${HEALTH_TOKEN}" "$URL" 2>/dev/null) || RESP=$'\n000'
  CODE=${RESP##*$'\n'}
  BODY=${RESP%$'\n'*}
  if [ "$CODE" = "200" ] && printf '%s' "$BODY" | jq -e '.services | type == "array"' >/dev/null 2>&1; then
    if printf '%s' "$BODY" | jq -e --arg sk "$SKIPPED" "$READY_FILTER" >/dev/null 2>&1; then
      SIG=$(printf '%s' "$BODY" | jq -r --arg sk "$SKIPPED" "$SIGNATURE_FILTER" 2>/dev/null)
      NOW=$(now_s)
      if [ "$CAND_SET" = "1" ] && [ "$SIG" = "$CAND_SIG" ]; then
        if [ $((NOW - CAND_AT)) -ge "$CONFIRM_GAP_SEC" ]; then
          LAST_FAILURE=""
          break
        fi
        LAST_FAILURE="OK nas consultas, falta estabilidade: mesmas instâncias por ${CONFIRM_GAP_SEC}s (já $((NOW - CAND_AT))s)"
      else
        if [ "$CAND_SET" = "1" ]; then
          LAST_FAILURE="as instâncias mudaram entre duas consultas OK (reinício): contagem de estabilidade recomeçou"
        else
          LAST_FAILURE="OK na 1ª consulta, falta estabilidade: mesmas instâncias por ${CONFIRM_GAP_SEC}s"
        fi
        CAND_SET=1
        CAND_SIG="$SIG"
        CAND_AT=$NOW
      fi
    else
      CAND_SET=0
      LAST_FAILURE="serviços ainda não confirmados"
    fi
  elif [ "$CODE" = "401" ]; then
    echo "::error title=Verificação de versão ($LABEL)::A API recusou o token (401). Confira o secret HEALTH_TOKEN deste ambiente."
    echo "Verificação pós-publicação ($DEPLOY_ENV, $LABEL): token recusado (401)." >> "$SUMMARY"
    finish 1
  elif [ "$CODE" = "404" ]; then
    CAND_SET=0
    LAST_FAILURE="a API ainda não tem o endpoint (404): versão sem o mecanismo, ou a API nova ainda não subiu"
  else
    CAND_SET=0
    LAST_FAILURE="HTTP $CODE"
  fi
  NOW=$(now_s)
  ELAPSED=$((NOW - START))
  # Com uma consulta OK já em curso, deixa terminar a janela de estabilidade.
  LIMIT=$DEADLINE_SEC
  if [ "$CAND_SET" = "1" ]; then LIMIT=$((DEADLINE_SEC + CONFIRM_GAP_SEC)); fi
  if [ "$ELAPSED" -ge "$LIMIT" ]; then break; fi
  echo "Consulta $ATTEMPT: $LAST_FAILURE. Nova tentativa em ${INTERVAL_SEC}s." >&2
  "$SLEEP" "$INTERVAL_SEC"
done

TABLE_HEADER_DONE=0
table_header() {
  if [ "$TABLE_HEADER_DONE" = "0" ]; then
    {
      echo ""
      echo "| Serviço | Estado | Detalhe |"
      echo "|---|---|---|"
    } >> "$SUMMARY"
    TABLE_HEADER_DONE=1
  fi
}

# Relata cada serviço sem gatilho com a versão que roda agora. Devolve (na
# variável SKIPPED_BAD) quantos estão divergentes ou sem sinal (ou ausentes do
# relatório): em MODE=enforce isso reprova o step, sem ter esperado por eles.
SKIPPED_BAD=0
report_skipped() {
  local name now_state is_blocking
  for name in $SKIPPED; do
    now_state=$(printf '%s' "$BODY" | jq -r --arg n "$name" "$SKIPPED_STATE_FILTER" 2>/dev/null | head -n 1)
    is_blocking=$(printf '%s' "$BODY" | jq -r --arg n "$name" "$SKIPPED_BLOCKING_FILTER" 2>/dev/null | head -n 1)
    if [ "$is_blocking" != "false" ]; then SKIPPED_BAD=$((SKIPPED_BAD+1)); fi
    echo "::error title=SEM GATILHO ($LABEL)::$name ($DEPLOY_ENV) não tem Deploy Hook: a publicação não o atualiza sozinha (a versão só muda por Deploy manual). Agora: ${now_state:-sem relatório}."
    table_header
    echo "| \`$name\` | **SEM GATILHO** | ${now_state:-sem relatório}; a publicação não o atualiza sozinha (sem Deploy Hook) |" >> "$SUMMARY"
  done
}

# Serviços sem gatilho que o ambiente não exige: só anota (não reprova).
report_not_required() {
  local name
  for name in $NOT_REQUIRED; do
    echo "::notice title=Sem gatilho, não exigido ($LABEL)::$name ($DEPLOY_ENV) não tem Deploy Hook, mas o manifesto não o exige em $DEPLOY_ENV: não entra na verificação."
    table_header
    echo "| \`$name\` | não exigido | sem gatilho; o manifesto não exige este serviço em $DEPLOY_ENV |" >> "$SUMMARY"
  done
}

# Saúde da API: só relata (HTTP do /api/health). Não prova consumo de fila.
report_health() {
  local hc
  hc=$("$CURL" -sS --max-time 20 -o /dev/null -w '%{http_code}' -H "X-Health-Token: ${HEALTH_TOKEN}" "${BASE_URL%/}/api/health" 2>/dev/null) || hc=000
  hc=${hc##*$'\n'}
  if [ "$hc" = "200" ]; then
    echo "Saúde da API (/api/health): 200." | tee -a "$SUMMARY" >&2
  else
    echo "::warning title=Saúde da API ($LABEL)::/api/health respondeu HTTP $hc em $DEPLOY_ENV (a versão pode estar certa com a API degradada)."
    echo "Saúde da API (/api/health): HTTP $hc." >> "$SUMMARY"
  fi
  echo "Nota: confirmado = versão certa e sinal contínuo; consumo de fila dos workers não é verificado." >> "$SUMMARY"
}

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
  report_skipped
  report_not_required
  report_health
  if [ "$SKIPPED_BAD" -gt 0 ]; then
    echo "::error title=Publicação NÃO confirmada ($LABEL)::$SKIPPED_BAD serviço(s) obrigatório(s) sem gatilho em $DEPLOY_ENV rodam código desatualizado ou sem sinal; faça o Deploy manual deles."
    echo "Resultado: NÃO confirmado ($SKIPPED_BAD serviço(s) sem gatilho desatualizado(s) ou sem sinal)." >> "$SUMMARY"
    finish 1
  fi
  exit 0
fi

echo "::error title=Publicação NÃO confirmada ($LABEL)::Prazo de ${DEADLINE_SEC}s esgotado em $DEPLOY_ENV: $LAST_FAILURE."
if printf '%s' "$BODY" | jq -e '.services | type == "array"' >/dev/null 2>&1; then
  table_header
  while IFS=$'\t' read -r NAME STATE DETAIL; do
    [ -z "$NAME" ] && continue
    echo "::error title=$STATE ($LABEL)::$NAME ($DEPLOY_ENV): $DETAIL"
    echo "| \`$NAME\` | **$STATE** | $DETAIL |" >> "$SUMMARY"
  done < <(printf '%s' "$BODY" | jq -r --arg sk "$SKIPPED" "$WAITING_FILTER")
else
  echo "Sem relatório da API: $LAST_FAILURE." >> "$SUMMARY"
fi
report_skipped
report_not_required
report_health
echo "Referência de versão: $REF_SRC." >> "$SUMMARY"
finish 1
