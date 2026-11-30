#!/usr/bin/env bash
# Dispara o Deploy Hook do EasyPanel de cada serviço e FALHA (exit 1) se algum
# não receber o redeploy. Usado pelo deploy de DEV (build-and-deploy.yml) e
# pela promoção para produção (promote-production.yml).
#
# Deploy parcial NÃO termina verde: em 07/11 o DEV ficou com código velho sem
# ninguém perceber porque os webhooks deram "Connection timed out" e o run saiu
# verde (`continue-on-error`). Para refazer: "Re-run failed jobs" no run ou
# Deploy manual no painel dos serviços listados no resumo.
#
# Entrada (variáveis de ambiente):
#   SERVICES    lista separada por espaço de `serviço|url` (collect-webhooks.sh)
#   IMAGE       imagem que os serviços vão puxar (só para mensagens)
#   ENV_LABEL   "DEV" ou "PRODUÇÃO" (só para mensagens)
#   USER_AGENT  opcional
#   WAITS       opcional; esperas entre rodadas, em segundos (padrão abaixo)
#   CURL        opcional; binário do curl (os testes locais usam um falso)
#
# Retry em RODADAS com backoff: a cada rodada tenta só os serviços pendentes.
# Se a conexão nem abre (EasyPanel fora do ar), os demais da rodada são
# adiados sem gastar um connect-timeout cada — todos estão no mesmo painel.
# As URLs nunca são impressas (são segredos); o stderr do curl é descartado
# porque a mensagem pode citar o host.
set -uo pipefail
set -f  # URLs têm `?`: sem glob na expansão das listas

SERVICES=${SERVICES:-}
IMAGE=${IMAGE:-<imagem>}
ENV_LABEL=${ENV_LABEL:-?}
USER_AGENT=${USER_AGENT:-github-actions/easypanel-redeploy}
WAITS=${WAITS:-0 15 30 60 90 120}
CURL=${CURL:-curl}
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}

if [ -z "$SERVICES" ]; then
  echo "::error title=Nenhum webhook::Nenhum serviço com webhook para $ENV_LABEL."
  exit 1
fi

PENDING="$SERVICES"
TOTAL=$(echo $SERVICES | wc -w | tr -d ' ')
OK_LIST=""
ROUND=0
for WAIT in $WAITS; do
  [ -z "$PENDING" ] && break
  ROUND=$((ROUND+1))
  if [ "$WAIT" -gt 0 ]; then
    echo "Aguardando ${WAIT}s antes da rodada $ROUND..."
    sleep "$WAIT"
  fi
  echo "── Rodada $ROUND ($ENV_LABEL) ──"
  NEXT=""
  LAST=""
  UNREACHABLE=0
  for ITEM in $PENDING; do
    NAME=${ITEM%%|*}
    URL=${ITEM#*|}
    if [ "$UNREACHABLE" = "1" ]; then
      NEXT="$NEXT $ITEM"
      continue
    fi
    out=$("$CURL" -sS -o /dev/null \
      -w "%{http_code} %{exitcode} %{time_connect}" \
      --connect-timeout 10 --max-time 45 \
      -X POST "$URL" \
      -H "User-Agent: $USER_AGENT" 2>/dev/null) || true
    code=$(printf '%s' "$out" | awk '{print $1}')
    ex=$(printf '%s' "$out" | awk '{print $2}')
    tconn=$(printf '%s' "$out" | awk '{print $3}')
    connected=1
    case "${tconn:-0}" in 0|0.0|0.000|0.000000) connected=0 ;; esac
    case "$code" in
      2*)
        echo "  $NAME: redeploy aceito (HTTP $code)."
        OK_LIST="$OK_LIST $NAME"
        continue ;;
    esac
    # Timeout de LEITURA após conectar: o EasyPanel já RECEBEU o POST e faz o
    # redeploy de forma assíncrona (ele mantém a conexão aberta transmitindo).
    if [ "$ex" = "28" ] && [ "$connected" = "1" ]; then
      echo "  $NAME: timeout de leitura após envio — redeploy disparado (assíncrono)."
      OK_LIST="$OK_LIST $NAME"
      continue
    fi
    echo "  $NAME: falhou (HTTP ${code:-000}, curl exit ${ex:-?}, connect ${tconn:-?}s)."
    if [ "$connected" = "0" ]; then
      echo "  EasyPanel inalcançável — demais serviços adiados para a próxima rodada."
      UNREACHABLE=1
      # Vai para o FIM da fila: se o problema for só o host deste webhook, a
      # próxima rodada começa por outro serviço.
      LAST="$ITEM"
    else
      NEXT="$NEXT $ITEM"
    fi
  done
  PENDING=$(echo $NEXT $LAST)
done

OK_LIST=$(echo $OK_LIST)
if [ -z "$PENDING" ]; then
  echo "Todos os $TOTAL serviço(s) de $ENV_LABEL dispararam redeploy."
  {
    echo "### ✅ Redeploy $ENV_LABEL disparado"
    echo ""
    echo "Imagem \`$IMAGE\`. Serviços ($TOTAL): $(for n in $OK_LIST; do printf '`%s` ' "$n"; done)"
  } >> "$SUMMARY"
  exit 0
fi

MISSING=""
for ITEM in $PENDING; do MISSING="$MISSING ${ITEM%%|*}"; done
MISSING=$(echo $MISSING)
COUNT=$(echo $MISSING | wc -w | tr -d ' ')
echo "::error title=Redeploy $ENV_LABEL não disparado::O EasyPanel não recebeu o redeploy de $COUNT de $TOTAL serviço(s): $MISSING. Use 'Re-run failed jobs' neste run ou faça Deploy manual desses serviços no painel."
{
  echo "### ❌ Redeploy $ENV_LABEL não disparado (deploy parcial)"
  echo ""
  echo "Imagem \`$IMAGE\`. O EasyPanel não recebeu o redeploy de **$COUNT de $TOTAL** serviço(s) após $ROUND rodada(s):"
  echo ""
  for NAME in $MISSING; do echo "- \`$NAME\`"; done
  echo ""
  [ -n "$OK_LIST" ] && echo "Receberam: $(for n in $OK_LIST; do printf '`%s` ' "$n"; done)" && echo ""
  echo "Para corrigir: **Re-run failed jobs** neste run ou **Deploy** manual de cada um no painel."
} >> "$SUMMARY"
exit 1
