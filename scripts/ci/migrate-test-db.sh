#!/usr/bin/env bash
# Aplica a cadeia de migrações do Prisma num Postgres DESCARTÁVEL de teste.
#
# A cadeia não sobe do zero sem ajuda: a `20240101000000_init` é um retrato
# consolidado em 14/05/2026, e as migrações anteriores a essa data recriam o
# que ela já cria. Este script aplica tudo com `prisma migrate deploy` e,
# quando uma migração falha, só a marca como aplicada se as DUAS condições
# valerem:
#   - é anterior ao retrato (nome < 20260514);
#   - o erro é "já existe" (42701 coluna, 42710 objeto, 42P07 tabela,
#     42P06 schema, 42723 função, 42712 alias).
# Qualquer outra falha derruba o script. A lista das puladas vai para a
# saída (e para o resumo do CI).
#
# Travas: só roda com DATABASE_URL em localhost e nome de banco terminado em
# `_test`. Nunca use em banco de produção (lá a tabela _prisma_migrations já
# registra tudo e o comando certo é o `migrate deploy` do AGENTS.md).
#
# MIGRATE_TEST_EXTRA_SKIP: nomes separados por vírgula que também podem ser
# pulados (ex.: `20260424000000_add_ai_agents` numa máquina sem pgvector).
# No CI fica vazio: a imagem do Postgres tem pgvector.
set -euo pipefail

url="${DATABASE_URL:-}"
db="$(node -e 'try{const u=new URL(process.argv[1]);console.log(u.hostname+" "+u.pathname.slice(1))}catch{console.log("")}' "$url")"
host="${db%% *}"; name="${db##* }"
if [[ ! "$host" =~ ^(localhost|127\.0\.0\.1|::1)$ ]] || [[ "$name" != *_test ]]; then
  echo "recusado: DATABASE_URL precisa ser localhost e o banco terminar em _test (atual: ${host:-?}/${name:-?})" >&2
  exit 2
fi

IFS=',' read -r -a extra <<< "${MIGRATE_TEST_EXTRA_SKIP:-}"
skipped=()
for _ in $(seq 1 200); do
  set +e
  out="$(npx prisma migrate deploy 2>&1)"; rc=$?
  set -e
  if [ $rc -eq 0 ]; then
    echo "migrações aplicadas; puladas por colisão com a init: ${#skipped[@]}"
    printf '  %s\n' "${skipped[@]}"
    exit 0
  fi
  mig="$(grep -oE 'Migration name: [0-9A-Za-z_]+' <<< "$out" | head -1 | sed 's/Migration name: //' || true)"
  [ -z "$mig" ] && mig="$(grep -oE '`[0-9]{8,14}_[0-9A-Za-z_]+`' <<< "$out" | head -1 | tr -d '`' || true)"
  code="$(grep -oE 'Database error code: [0-9A-Z]+' <<< "$out" | head -1 | sed 's/Database error code: //' || true)"
  allowed=false
  if [[ -n "$mig" && "$mig" < "20260514" && "$code" =~ ^(42701|42710|42P07|42P06|42723|42712)$ ]]; then allowed=true; fi
  for e in "${extra[@]}"; do [[ -n "$e" && "$mig" == "$e" ]] && allowed=true; done
  if [ "$allowed" != true ]; then
    echo "falha não tolerada em ${mig:-?} (código ${code:-?}):" >&2
    tail -25 <<< "$out" >&2
    exit 1
  fi
  skipped+=("$mig ($code)")
  npx prisma migrate resolve --rolled-back "$mig" >/dev/null 2>&1 || true
  npx prisma migrate resolve --applied "$mig" >/dev/null
done
echo "excedeu o número de rodadas" >&2
exit 1
