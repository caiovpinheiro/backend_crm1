#!/usr/bin/env bash
# Evidência de que o SHA passou pelo DEV antes de ir para produção.
#
# Exige um run VERDE do build-and-deploy.yml (evento push, branch main) para
# esse SHA exato. No workflow atual, run verde = checks + imagem + redeploy do
# DEV aceito por todos os serviços com webhook (deploy parcial deixa o run
# vermelho). Sem esse run, a promoção é recusada.
#
# Limite: para commits anteriores a este pipeline, o run verde é do workflow
# antigo (que publicava produção); serve como prova de build, não de teste no
# DEV. O resumo da promoção mostra o link do run para o dono conferir.
#
# Entrada: SHA (40 caracteres), REPO (owner/nome), GH_TOKEN (permissão
# actions: read). Saída: run_id, run_url, run_date.
set -euo pipefail

OUT=${GITHUB_OUTPUT:-/dev/stdout}
WORKFLOW=${WORKFLOW:-build-and-deploy.yml}

if ! RUN=$(gh api -X GET "repos/$REPO/actions/workflows/$WORKFLOW/runs" \
      -f head_sha="$SHA" -f event=push -f branch=main -f status=success -f per_page=1 \
      --jq '.workflow_runs[0] // empty | "\(.id) \(.html_url) \(.updated_at)"'); then
  echo "::error title=Sem acesso aos runs::Não consegui consultar os runs do $WORKFLOW."
  exit 1
fi

if [ -z "$RUN" ]; then
  echo "::error title=SHA sem deploy verde no DEV::Não há run verde do $WORKFLOW (push no main) para $SHA. Promova só um commit que passou pelo DEV com sucesso."
  exit 1
fi

set -- $RUN
{
  echo "run_id=$1"
  echo "run_url=$2"
  echo "run_date=$3"
} >> "$OUT"
echo "Run verde do DEV para $SHA: $2 ($3)" >&2
