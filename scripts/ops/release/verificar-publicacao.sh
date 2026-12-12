#!/usr/bin/env bash
# Atalho para a verificação da publicação (somente leitura). Veja docs/operacao/verificacao-da-publicacao.md.
#
# Uso:
#   verificar-publicacao.sh <modo> <sha-backend> <sha-frontend> [publicado-em-ISO8601]
#   modo: linha-de-base | pos-30min | pos-24h | pos-rollback
#
# Variáveis opcionais:
#   SAIDA_DIR     pasta dos relatórios (padrão: ./verificacoes-publicacao)
#   BASELINE      JSON da linha de base (padrão: o mais recente de linha-de-base em SAIDA_DIR, se houver)
#   DECLARACOES   JSON com a versão declarada por serviço (opcional; sem ele nenhum serviço permite SEGUIR)
#   ROLLBACK_MANTEM_407  sim|nao: só no pos-rollback, se o alvo mantém o #407
#   INICIO_PUBLICACAO     início (ISO 8601 com fuso, ex.: ...Z) do workflow de promoção; o boot declarado é comparado com ele (sem ele, vale publicado-em)
#   TOLERANCIA_BOOT_MIN   minutos de tolerância entre o boot declarado e o início da publicação (padrão 10)
#   MARGEM_RELOGIO_MIN    minutos além do "agora" do banco que uma data de boot ainda pode ter antes de virar "no futuro" (padrão 2)
#   CONFIRMAR_APOS_S      segundos entre as duas leituras que confirmam uma falha técnica (padrão 120)
#   GATILHOS_METRICAS     observacao (padrão) | rollback-por-metrica (MODO ANTIGO, fora da política de 11/12/2026)
#   JANELA_M4     janela maior para M4/G2 (ex.: "2 hours"); o padrão de 30 min costuma ter amostra pequena de manhã
# Saída de status: 0 seguir, 1 observar, 2 voltar, 3 uso inválido ou conexão recusada.
set -euo pipefail

if [ "$#" -lt 3 ]; then
  sed -n '2,20p' "$0" >&2
  exit 3
fi

modo="$1"
sha="$2"
sha_fe="$3"
publicado="${4:-}"
aqui="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
raiz="$(cd "$aqui/../../.." && pwd)"
saida="${SAIDA_DIR:-./verificacoes-publicacao}"
mkdir -p "$saida"
carimbo="$(date -u +%Y%m%dT%H%M%SZ)"

args=(--modo "$modo" --sha "$sha" --sha-frontend "$sha_fe"
  --saida-md "$saida/$modo-$carimbo.md" --saida-json "$saida/$modo-$carimbo.json")
[ -n "$publicado" ] && args+=(--publicado-em "$publicado")

base="${BASELINE:-}"
if [ -z "$base" ] && [ "$modo" != "linha-de-base" ]; then
  # shellcheck disable=SC2012
  base="$(ls -1t "$saida"/linha-de-base-*.json 2>/dev/null | head -n 1 || true)"
fi
[ -n "$base" ] && args+=(--baseline "$base")
[ -n "${DECLARACOES:-}" ] && args+=(--declaracoes-versao "$DECLARACOES")
[ -n "${ROLLBACK_MANTEM_407:-}" ] && args+=(--rollback-mantem-407 "$ROLLBACK_MANTEM_407")
[ -n "${JANELA_M4:-}" ] && args+=(--janela-m4 "$JANELA_M4")
[ -n "${INICIO_PUBLICACAO:-}" ] && args+=(--inicio-publicacao "$INICIO_PUBLICACAO")
[ -n "${TOLERANCIA_BOOT_MIN:-}" ] && args+=(--tolerancia-boot-min "$TOLERANCIA_BOOT_MIN")
[ -n "${MARGEM_RELOGIO_MIN:-}" ] && args+=(--margem-relogio-min "$MARGEM_RELOGIO_MIN")
[ -n "${CONFIRMAR_APOS_S:-}" ] && args+=(--confirmar-apos-s "$CONFIRMAR_APOS_S")
[ -n "${GATILHOS_METRICAS:-}" ] && args+=(--gatilhos-metricas "$GATILHOS_METRICAS")

cd "$raiz"
status=0
npx tsx scripts/ops/release/verificar-publicacao.ts "${args[@]}" || status=$?
echo "Relatório: $saida/$modo-$carimbo.md (e .json)" >&2
exit "$status"
