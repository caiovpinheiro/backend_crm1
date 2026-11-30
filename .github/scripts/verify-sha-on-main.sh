#!/usr/bin/env bash
# Valida o SHA pedido na promoção: formato, existência e presença no `main`.
#
# Entrada: INPUT_SHA (7 a 40 caracteres hexadecimais; o SHA curto que o GitHub
# mostra no PR mergeado serve). MAIN_REF opcional (padrão origin/main).
# SKIP_FETCH=1 pula o fetch (usado nos testes locais).
# Saída: sha=<SHA completo, 40 caracteres>.
set -euo pipefail

OUT=${GITHUB_OUTPUT:-/dev/stdout}
MAIN_REF=${MAIN_REF:-refs/remotes/origin/main}

raw=$(printf '%s' "${INPUT_SHA:-}" | tr -d '[:space:]' | tr 'A-F' 'a-f')
if ! [[ "$raw" =~ ^[0-9a-f]{7,40}$ ]]; then
  echo "::error title=SHA inválido::Informe o SHA do commit (7 a 40 caracteres hexadecimais)."
  exit 1
fi

if [ "${SKIP_FETCH:-0}" != "1" ]; then
  git fetch --no-tags --quiet origin "+refs/heads/main:$MAIN_REF"
fi

if ! full=$(git rev-parse --verify --quiet "${raw}^{commit}"); then
  echo "::error title=SHA não encontrado::O commit $raw não existe no repositório ou o prefixo é ambíguo. Use o SHA completo."
  exit 1
fi

if ! git merge-base --is-ancestor "$full" "$MAIN_REF"; then
  echo "::error title=SHA fora do main::O commit $full não está no main. Só se promove o que já passou pelo main e pelo DEV."
  exit 1
fi

echo "sha=$full" >> "$OUT"
echo "SHA $full confirmado no main." >&2
