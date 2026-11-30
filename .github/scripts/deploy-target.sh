#!/usr/bin/env bash
# Decide o ambiente do deploy automático a partir do evento e da ref.
#
# Regra (decisão do dono, 30/11/2026):
#   push em refs/heads/main  -> dev
#   qualquer outra coisa     -> none (sem webhook)
#
# NÃO existe saída "produção": produção só muda pelo promote-production.yml,
# disparado manualmente pelo dono. A ref `digitalocean`, a `DEV_BRANCH` e o
# workflow_dispatch não fazem deploy por aqui.
#
# Entrada: EVENT_NAME, BRANCH_REF. Saída: target=dev|none.
set -euo pipefail

OUT=${GITHUB_OUTPUT:-/dev/stdout}
TARGET=none
if [ "${EVENT_NAME:-}" = "push" ] && [ "${BRANCH_REF:-}" = "refs/heads/main" ]; then
  TARGET=dev
fi
echo "target=$TARGET" >> "$OUT"
echo "Evento ${EVENT_NAME:-?} em ${BRANCH_REF:-?}: deploy automático -> $TARGET" >&2
