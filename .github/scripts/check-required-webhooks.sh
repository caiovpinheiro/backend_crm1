#!/usr/bin/env bash
# Cruza a lista de serviços SEM gatilho (saída `skipped` do collect-webhooks.sh)
# com o manifesto `deploy/services.json` e acusa o serviço OBRIGATÓRIO sem
# gatilho de publicação (Deploy Hook do Easypanel).
#
# Por que existe: o serviço sem secret é pulado e o run fica verde. Foi assim que
# worker-campaigns e worker-distribution ficaram 30 de 30 promoções sem receber
# a imagem nova, sem ninguém ver.
#
# Entrada (variáveis de ambiente):
#   DEPLOY_ENV  "prod" ou "dev"
#   SKIPPED     serviços sem secret, separados por espaço (collect-webhooks.sh)
#   STRICT      "1" = o step FALHA (exit 1) se faltar gatilho obrigatório.
#               Qualquer outro valor (padrão) = SÓ RELATA: o erro aparece como
#               anotação e no resumo, mas o step sai 0 e a publicação segue
#               exatamente como hoje. Vem de `vars.DEPLOY_STRICT_WEBHOOKS_DEV` ou `_PROD`.
#   MANIFEST    caminho do manifesto (padrão deploy/services.json)
#
# Só nomes de serviço e de secret aparecem na saída; nenhum valor.
# Saída ($GITHUB_OUTPUT): missing = serviços obrigatórios sem gatilho.
set -uo pipefail
set -f

DEPLOY_ENV=${DEPLOY_ENV:-}
SKIPPED=${SKIPPED:-}
STRICT=${STRICT:-0}
MANIFEST=${MANIFEST:-deploy/services.json}
OUT=${GITHUB_OUTPUT:-/dev/null}
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}

if [ "$STRICT" = "1" ]; then MODE="exige"; else MODE="só relata"; fi

fail_soft() {
  # Em modo "só relata" um problema do próprio verificador não pode mudar o
  # resultado da publicação.
  echo "::warning title=Verificação de gatilhos::$1"
  [ "$STRICT" = "1" ] && exit 1
  exit 0
}

case "$DEPLOY_ENV" in
  prod|dev) ;;
  *) fail_soft "DEPLOY_ENV inválido ('$DEPLOY_ENV'); esperado prod ou dev." ;;
esac
command -v jq >/dev/null 2>&1 || fail_soft "jq não encontrado."
[ -r "$MANIFEST" ] || fail_soft "manifesto $MANIFEST não encontrado."
jq -e '.services | type == "array"' "$MANIFEST" >/dev/null 2>&1 || fail_soft "manifesto $MANIFEST inválido."

REQUIRED=$(jq -r --arg env "$DEPLOY_ENV" '.services[] | select(.[$env].required == true) | .name' "$MANIFEST")
MISSING=""
for name in $SKIPPED; do
  if printf '%s\n' "$REQUIRED" | grep -qx -- "$name"; then
    MISSING="$MISSING $name"
  fi
done
# Serviço pulado que o manifesto nem conhece: o workflow e o manifesto divergiram.
UNKNOWN=""
ALL=$(jq -r '.services[].name' "$MANIFEST")
for name in $SKIPPED; do
  printf '%s\n' "$ALL" | grep -qx -- "$name" || UNKNOWN="$UNKNOWN $name"
done
MISSING=$(echo $MISSING)
UNKNOWN=$(echo $UNKNOWN)
echo "missing=$MISSING" >> "$OUT"

TOTAL=$(printf '%s\n' "$REQUIRED" | grep -c . || true)
echo "Gatilhos obrigatórios ($DEPLOY_ENV): $TOTAL no manifesto; sem gatilho: ${MISSING:-nenhum}. Modo: $MODE." >&2

{
  echo ""
  echo "### Gatilhos obrigatórios de publicação ($DEPLOY_ENV) — modo: $MODE"
  if [ -z "$MISSING" ] && [ -z "$UNKNOWN" ]; then
    echo ""
    echo "Todos os $TOTAL serviços obrigatórios têm gatilho."
  fi
} >> "$SUMMARY"

for name in $MISSING; do
  SECRET=$(jq -r --arg env "$DEPLOY_ENV" --arg n "$name" '.services[] | select(.name == $n) | .[$env].webhookSecret' "$MANIFEST")
  WAVE=$(jq -r --arg n "$name" '.services[] | select(.name == $n) | .wave' "$MANIFEST")
  echo "::error title=SEM GATILHO ($MODE)::$name ($DEPLOY_ENV) não tem Deploy Hook cadastrado (secret $SECRET). A promoção NÃO atualiza esse serviço: ele segue na imagem do último Deploy manual. Hipótese a confirmar na tela: Reiniciar não troca a imagem; o Deploy no Easypanel troca."
  echo "- **SEM GATILHO:** \`$name\` (secret \`$SECRET\`, onda $WAVE). A publicação não o atualiza." >> "$SUMMARY"
done
for name in $UNKNOWN; do
  echo "::error title=Serviço fora do manifesto::$name aparece no workflow mas não em $MANIFEST. Atualize o manifesto."
  echo "- **FORA DO MANIFESTO:** \`$name\`." >> "$SUMMARY"
done

if [ "$STRICT" = "1" ] && { [ -n "$MISSING" ] || [ -n "$UNKNOWN" ]; }; then
  echo "::error title=Publicação bloqueada::DEPLOY_STRICT_WEBHOOKS_(DEV|PROD)=1 e há serviço obrigatório sem gatilho. Nada foi reapontado nem reimplantado."
  exit 1
fi
exit 0
