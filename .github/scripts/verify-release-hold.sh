#!/usr/bin/env bash
# Trava de liberação: se o commit promovido contém `.github/release-hold`,
# a promoção só segue com RELEASE_INPUT igual ao `codigo=` do arquivo.
#
# Entrada: SHA (commit a promover, completo), RELEASE_INPUT (campo do
# workflow; vazio quando não informado).
set -euo pipefail

: "${SHA:?SHA ausente}"
if ! hold=$(git show "${SHA}:.github/release-hold" 2>/dev/null); then
  echo "Sem trava de liberação neste commit." >&2
  exit 0
fi

code=$(printf '%s\n' "$hold" | sed -n 's/^codigo=//p' | head -1 | tr -d '[:space:]')
reason=$(printf '%s\n' "$hold" | sed -n 's/^motivo=//p' | head -1)
given=$(printf '%s' "${RELEASE_INPUT:-}" | tr -d '[:space:]')

if [ -z "$code" ]; then
  echo "::error title=Trava de liberação sem código::.github/release-hold existe mas não tem a linha codigo=. Promoção bloqueada."
  exit 1
fi
if [ "$given" != "$code" ]; then
  echo "::error title=Versão com trava de liberação::Este commit contém uma versão travada para produção (${reason:-sem motivo}). Para promover mesmo assim, o dono informa o código da trava no campo liberar_trava."
  exit 1
fi
echo "Trava de liberação conferida: código informado pelo responsável pela promoção." >&2
