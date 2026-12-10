# CI/CD — GitHub Actions + GHCR + EasyPanel (pipeline simples)

Decisão do dono (30/11/2026): **merge no `main` vai só para o DEV**. A
produção só muda quando o dono manda ("sobe o #N") e ele mesmo dispara a
promoção.

```
PR -> checks.yml (lint + testes + catraca de tipos)
        |
   merge no main
        |
        v
build-and-deploy.yml   checks -> imagem :<sha> + :main + :dev -> redeploy do DEV
        |
   dono testa no DEV e manda "sobe o #N"
        |
        v
promote-production.yml (manual, só o dono)
        confere SHA no main + imagem :<sha>
        -> :latest e :digitalocean apontam para o MESMO digest (sem rebuild)
        -> webhooks de produção (DigitalOcean)
```

## Workflows

| Arquivo | Quando roda | O que faz |
|---|---|---|
| `checks.yml` | push em qualquer branch e PR | lint, testes, catraca de tipos. Não publica nada. |
| `build-and-deploy.yml` | push no `main` | checks, imagem `:<sha>`, `:main` e `:dev`, redeploy **só do DEV**. Não usa nenhum secret de produção. |
| `promote-production.yml` | manual (`workflow_dispatch`, entrada `sha`) | promove um commit do `main` para produção. **Só o dono dispara.** |
| `integration-postgres.yml` | push em qualquer branch e PR | suíte inteira num Postgres (pgvector, schema das migrações) e num Redis efêmeros, com `INTEGRATION_PG=1`: roda os ~320 testes de integração que o `checks.yml` pula. Não publica nada. |
| `coverage-integration.yml` | push em qualquer branch e PR | integração da cobertura de espera humana (sombra) num Postgres efêmero. Não publica nada. |
| `workflow-lint.yml` | PR que mexe em `.github/` | actionlint + shellcheck nos workflows. |
| `mirror-base-image.yml` | semanal / manual | espelha a imagem base do Node no GHCR. |

## Tags da imagem `ghcr.io/caiovpinheiro/backend_crm1`

| Tag | Quem escreve | Quem usa |
|---|---|---|
| `:<sha>` | build do `main` (imutável) | entrada da promoção; rollback |
| `:main` | build do `main` | DEV (recomendado) |
| `:dev` | build do `main` (alias de `:main`) | DEV (serviços configurados antes desta mudança) |
| `:latest`, `:digitalocean` | **só** `promote-production.yml` | PRODUÇÃO (DigitalOcean) |

A `DEV_BRANCH` e a ref `digitalocean` não fazem mais deploy pelo arquivo do
`main`. Atenção: um push numa branch roda o workflow **daquela branch**; por
isso a cópia do workflow dentro da `DEV_BRANCH` precisa da mesma mudança, e a
branch `digitalocean` (que ainda tem o arquivo antigo) deve ficar protegida
ou ser apagada pelo dono.

## Como promover para produção (dono)

1. Confira no DEV que o PR aprovado está funcionando.
2. Abra o PR mergeado e copie o SHA do merge (aparece em "merged commit …").
3. GitHub → **Actions** → **Promote to Production** → **Run workflow**.
4. Branch: `main`. Campo `sha`: cole o SHA. **Run workflow**.
5. Ao terminar, abra o run e leia o resumo: SHA, digest, digest anterior e
   serviços sem webhook (reinicie esses no painel, se existirem).
6. Vermelho = algo não completou; o resumo diz o quê. "Re-run failed jobs"
   repete com segurança (reapontar a mesma tag para o mesmo digest não muda
   nada).

O promote recusa SHA sem **evidência de DEV**: precisa existir um run verde do
`build-and-deploy.yml` (push no `main`) para aquele SHA exato. O resumo mostra
o link desse run e se o DEV ainda roda aquele commit.

**Rollback de produção:** rode o mesmo workflow com o SHA anterior.

**Rollback do pipeline** (reverter o PR que criou este fluxo): **não
recomendado** — volta o deploy automático em produção a cada merge. A
contingência é corrigir para frente.

## Deploy parcial não fica verde

Se algum webhook do EasyPanel não aceitar o redeploy (depois de 6 rodadas de
tentativa), o job falha e o resumo lista os serviços que ficaram com a imagem
anterior. Serviço sem secret cadastrado é pulado e listado à parte.

## Secrets

Os nomes dos secrets por serviço estão no cabeçalho de cada workflow:
DEV em `build-and-deploy.yml` (`EASYPANEL_WEBHOOK_DEV*`), produção em
`promote-production.yml` (`EASYPANEL_WEBHOOK_DO_*`, `EASYPANEL_WEBHOOK_PROD_BAILEYS`,
`WEBHOOK_DEPLOY_MCP`). Os demais `EASYPANEL_WEBHOOK_PROD*` apontam para o
servidor antigo e não são chamados.

Envs de runtime (`DATABASE_URL`, `REDIS_URL`, `META_APP_SECRET`,
`NEXTAUTH_SECRET` etc.) ficam no EasyPanel, não no build. O
`docker-entrypoint.sh` roda `prisma migrate deploy` no boot.

## Scripts (`.github/scripts/`)

- `deploy-target.sh`: push no `main` → `dev`; qualquer outra coisa → `none`.
  Não existe saída "produção".
- `collect-webhooks.sh`: monta a lista `serviço|url` a partir dos secrets e
  lista os serviços sem secret.
- `easypanel-redeploy.sh`: chama os webhooks com retry em rodadas e falha se
  algum não receber.
- `verify-sha-on-main.sh`: valida o SHA da promoção (formato, existência, no
  `main`).
- `verify-dev-run.sh`: exige run verde do build-and-deploy para o SHA.
