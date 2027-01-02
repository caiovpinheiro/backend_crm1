#!/usr/bin/env bash
# Atalho para a lista de candidatos à recuperação de mensagens (SOMENTE LEITURA; não envia nada).
# Veja a seção "Recuperação de mensagens" de docs/operacao/verificacao-da-publicacao.md.
#
# Uso:
#   candidatos-recuperacao.sh listar     "<ini UTC>" "<fim UTC>" [empresa]
#   candidatos-recuperacao.sh reconferir <arquivo-de-ids>
#   candidatos-recuperacao.sh conferir   <arquivo-de-ids> "<reenviado-em UTC>"
#
# Variáveis opcionais:
#   SAIDA_DIR        pasta dos relatórios (padrão: ./recuperacao-de-mensagens)
#   ORGS_COM_FREIO   empresas com o freio ligado, separadas por vírgula (informadas pelo dono)
# Status de saída: 0 ok, 1 conferir com duplicidade ou item que não saiu, 3 uso inválido ou conexão recusada.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  sed -n '2,13p' "$0" >&2
  exit 3
fi

modo="$1"
aqui="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
raiz="$(cd "$aqui/../../.." && pwd)"
saida="${SAIDA_DIR:-./recuperacao-de-mensagens}"
mkdir -p "$saida"
carimbo="$(date -u +%Y%m%dT%H%M%SZ)"
base="$saida/$modo-$carimbo"

args=(--modo "$modo" --saida-md "$base.md" --saida-json "$base.json")
[ -n "${ORGS_COM_FREIO:-}" ] && args+=(--orgs-com-freio "$ORGS_COM_FREIO")

case "$modo" in
  listar)
    [ "$#" -ge 3 ] || { sed -n '2,13p' "$0" >&2; exit 3; }
    args+=(--ini "$2" --fim "$3" --saida-csv "$base.csv")
    [ -n "${4:-}" ] && args+=(--org "$4")
    ;;
  reconferir)
    args+=(--ids "$2")
    ;;
  conferir)
    [ "$#" -ge 3 ] || { sed -n '2,13p' "$0" >&2; exit 3; }
    args+=(--ids "$2" --reenviado-em "$3")
    ;;
  *)
    sed -n '2,13p' "$0" >&2
    exit 3
    ;;
esac

cd "$raiz"
status=0
npx tsx scripts/ops/release/candidatos-recuperacao.ts "${args[@]}" || status=$?
echo "Relatório: $base.md (e .json)" >&2
[ "$modo" = "listar" ] && echo "CSV (ids e flags, sem conteúdo): $base.csv" >&2
exit "$status"
