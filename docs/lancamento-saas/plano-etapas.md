# Lançamento do Bwipo como SaaS multiempresa: plano por etapas

Documento de continuidade entre sessões. Pagamentos estão fora do escopo.

- **Origem:** auditoria da jornada "cadastro em bwipo.com → primeiro atendimento pelo WhatsApp oficial", aprovada pelo dono com as Etapas 0 a 5.
- **Regra combinada:** uma etapa por vez. Cada etapa termina com relatório (correções, testes, riscos residuais, migrations) e só avança com aprovação explícita.
- **Ambiente:** nada vai para produção sem a promoção manual (`promote-production.yml`). Migration nova em produção é aplicada pelo operador (ver "Migrations" abaixo).

## Situação

**Cenário atual (decisão do dono, 14/12/2026): piloto com UMA empresa externa, implantação assistida pela nossa equipe.** O lançamento aberto (cadastro público, onboarding automático, painel do Super Admin) fica para depois do piloto. O que a equipe faz à mão não é bloqueador. Roteiro operacional: [`checklist-piloto.md`](checklist-piloto.md).

| Etapa | Tema | Situação |
|---|---|---|
| 0 | Fora do código (Meta, e-mail, DNS, env, jurídico) | Pendente. Responsável: operação. Para o piloto, só o que está no checklist |
| 1 | Segurança e isolamento entre empresas | Implementada e aprovada (sem deploy) |
| 1.1 | Pendências de segurança da Etapa 1 | Implementada e aprovada (sem deploy) |
| 2.1 | Proteção operacional contra abuso | Implementada e aprovada (sem deploy) |
| 2.2 | Painel do Super Admin | **Suspensa** (auditoria feita; nada implementado) |
| P | Piloto assistido: correções indispensáveis | **Implementada, aguardando aprovação** |
| 3, 4, 5 | Jornada sem intervenção, neutralizar operação interna, ensaio de lançamento | Adiadas para depois do piloto (o ensaio mínimo está no checklist) |

### Decisões do dono para o piloto (definitivas)

1. Só WhatsApp Cloud API oficial da Meta. Nada de Baileys para o cliente.
2. O cliente é ADMIN da própria empresa. A equipe tem acesso temporário só durante o setup, revogado na entrega.
3. O cliente usa só as próprias chaves de IA, transcrição e demais serviços de consumo. Nenhum fallback para as nossas.
4. Cadastro público fechado; empresa criada manualmente.
5. Expansão do Super Admin suspensa.

### Decisões ainda abertas (não bloqueiam o piloto)

- Baileys na oferta comercial; planos e limites comerciais; cadastro aberto no lançamento.

---

## Etapa 0 — Fora do código (em paralelo)

- **Meta:**
  - confirmar Tech Provider e Advanced Access de `whatsapp_business_management` e `whatsapp_business_messaging`;
  - fixar o callback global em `/api/webhooks/meta` (sem slug);
  - usar um App Meta separado para DEV.
- **E-mail:** Mailjet com SPF e DKIM do `bwipo.com`. Sem e-mail configurado, ninguém confirma o cadastro.
- **Infraestrutura:** DNS wildcard e TLS de `*.bwipo.com`.
- **Variáveis de ambiente:**
  - `TENANT_LOOKUP_STRICT=true` (impede enumerar as empresas de um e-mail);
  - `META_ENV_FALLBACK_ORG_IDS` vazio;
  - revisar `SMTP_RELAY_*` (relay global não deve atender cliente externo).
- **Jurídico:** Termos de Uso publicados (o cadastro já os cita).

## Etapa 1 — Segurança e isolamento (implementada)

Cada correção tem teste de regressão entre duas empresas. Os testes estão listados mais abaixo.

| # | Bloqueador | Correção |
|---|---|---|
| B1 | `phoneNumberId` da Meta sequestrável por outra empresa | Recusa (409) número já usado por **outra** empresa ao criar, editar ou provisionar (`assertMetaPhoneNumberIdAvailable` em `src/services/channels.ts`). Provisionamento confere na Graph API que o número pertence à WABA do token (`assertPhoneNumberBelongsToWaba`, fail-closed). Webhook: busca por número com ordem determinística (CONNECTED primeiro, depois o mais recente). Canal legado que não troca de número segue editável. |
| B2 | Rotas de onboarding e `POST /api/channels` sem permissão | `/api/onboarding/*` exige ADMIN (`requireAdmin`). `POST /api/channels` exige `channel:create` ou `settings:channels` (o preset Gestor mantém o acesso). O frontend manda quem não é admin de `/onboarding` para o CRM. |
| B3 | Admin cria usuário com e-mail alheio "verificado" e vê as empresas da vítima | Coluna nova `User.emailOwnershipVerifiedAt`: só confirmação de e-mail, redefinição de senha ou aceite de convite comprovam posse. O seletor de empresas (`/api/me/organizations` e troca de org) exige posse na origem **e** no destino. Trocar o e-mail (admin ou o próprio usuário) zera a posse. Login não muda (`emailVerifiedAt`). |
| B4 | Tags de contato sem validação de empresa | `contacts/[id]/tags` confere contato e tag na empresa antes de gravar ou apagar (404 se de outra). |
| B5 | `TeamChatWorkItem` sem escopo | `TeamChatWorkItem`, `TeamChatWorkItemEntry` e `TeamChatWorkItemEntryRevision` entraram no `SCOPED_MODELS`. Teste-guarda (`scoped-models-guard.test.ts`) falha quando surge modelo com `organizationId` fora do escopo e fora da lista de exceções justificadas. |
| B6 | Importação e `ownerId` resolvem usuário de outra empresa | SQL por e-mail filtra a empresa. `ownerId` e `assignedToId` da importação, dono e contato de negócio (criar e editar) e responsável de chamada agendada são conferidos na empresa (`src/lib/tenant-refs.ts`). Erro vira 400 "Referência inválida". |
| B7 | Mídia de exemplo de template: path traversal, storage de outra empresa e SSRF | `src/lib/meta-whatsapp/template-example-media.ts`: storage só da empresa da sessão; `/uploads` confinado a `public/uploads`; HTTPS pelo `safeFetchBytes` (IP público, redirects revalidados, teto de bytes e de tempo). O worker Baileys passou a usar o mesmo confinamento e a ler storage só da empresa dona do canal. |
| — | PIN de 2 etapas do número na resposta da API | `twoStepPin` não sai em nenhuma resposta de canal (lista, criar, editar, provisionar). PUT sem o PIN preserva o gravado. |

### Riscos residuais da Etapa 1

Os itens abaixo foram tratados na Etapa 1.1, exceto onde indicado. A lista atualizada está em "Riscos residuais depois da Etapa 1.1".

- **Permissões de canal:**
  - `PUT` e `DELETE /api/channels/:id` seguem pelo escopo de canal (`requireChannelScope`), sem exigir `settings:channels` (Etapa 3);
  - a rota legada `channels/embedded-signup` ainda aceita `appSecret` no corpo.
- **Unicidade de outros identificadores:** não há verificação entre empresas para Instagram, Página do Facebook e número do Baileys (Etapa 2).
- **Webhook:** um lote de eventos com números de empresas diferentes ainda vai inteiro para a empresa do primeiro número.
- **Sem índice único no banco para B1:** a regra é aplicada na aplicação; o índice depende do diagnóstico abaixo.
- **38 modelos com `organizationId` fora do `SCOPED_MODELS`:**
  - cada um tem justificativa no teste-guarda;
  - os marcados "revisar" devem ser revistos um a um.
  - `connect` de FK em Prisma não valida empresa por si: rota nova que aceita id externo precisa usar `tenant-refs` ou um `findFirst` escopado.
- **Contas criadas por admin antes desta mudança:**
  - receberam posse no backfill (status quo; até hoje as empresas são internas);
  - quem quiser endurecer pode zerar a posse das contas criadas por admin; o titular recupera com "Esqueci minha senha".
- **`TENANT_LOOKUP_STRICT`:** segue desligado até a Etapa 0.
- **Download HTTPS pelo Baileys:** URL HTTPS de mídia no worker Baileys é baixada pela própria biblioteca, sem `safeFetch`. Essas URLs nascem das rotas de envio; revisar na Etapa 2.
- **Cache da lista de canais:** a lista em cache (startup-cache) pode conter o PIN até a próxima invalidação ou expiração do cache depois do deploy.

### Diagnóstico de dados para B1 (rodar em produção, só leitura)

Números da Meta usados por mais de uma empresa:

```sql
SELECT config->>'phoneNumberId' AS phone_number_id,
       count(DISTINCT "organizationId") AS empresas,
       array_agg(id || ':' || "organizationId" || ':' || status ORDER BY "updatedAt" DESC) AS canais
FROM channels
WHERE coalesce(config->>'phoneNumberId', '') <> ''
GROUP BY 1
HAVING count(DISTINCT "organizationId") > 1;
```

- **Sem linhas:** dá para criar o índice abaixo.
- **Com linhas:** decidir, caso a caso, qual canal fica com o número e desconectar o outro.

Índice proposto (migration futura, depois do diagnóstico; também barra duplicata dentro da mesma empresa, então conferir isso antes):

```sql
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "channels_meta_phone_number_id_key"
  ON channels ((config->>'phoneNumberId'))
  WHERE provider = 'META_CLOUD_API' AND coalesce(config->>'phoneNumberId', '') <> '';
```

### Migrations da Etapa 1

| Migration | O que faz | Compatibilidade |
|---|---|---|
| `20261214120000_user_email_ownership` | `ALTER TABLE users ADD COLUMN IF NOT EXISTS "emailOwnershipVerifiedAt" TIMESTAMP(3)` e backfill seletivo (revisto na Etapa 1.1, ver abaixo) | Aditiva e idempotente. Ninguém perde login. Testada numa base criada do zero pela cadeia completa (`scripts/ci/migrate-test-db.sh`). |

Em produção, o operador aplica a migration (o agente não roda migration em produção):

```bash
npx prisma migrate deploy
```

O backend novo lê a coluna (login com troca de empresa, convites, redefinição de senha), então a migration precisa estar aplicada antes ou junto do deploy do backend. Com `RUN_MIGRATIONS_ON_BOOT` ligado, a API aplica no boot.

### Testes da Etapa 1

- **Unitários novos:**
  - `src/app/api/onboarding/__tests__/onboarding-authz.test.ts`
  - `src/app/api/channels/__tests__/create-authz.test.ts`
  - `src/services/__tests__/channels-phone-number-isolation.test.ts` (inclui o PIN)
  - `src/app/api/users/__tests__/email-ownership.test.ts`
  - `src/lib/__tests__/scoped-models-guard.test.ts`
  - `src/app/api/contacts/[id]/tags/__tests__/cross-org.test.ts`
  - `src/lib/__tests__/tenant-refs.test.ts`
  - `src/lib/meta-whatsapp/__tests__/template-example-media.test.ts`
- **Unitários ampliados:**
  - `channels-meta-provision.test.ts` (número fora da WABA, Graph fora do ar, paginação, conflito);
  - `auth/org-switch.test.ts`.
- **Integração com Postgres real:** `src/services/__tests__/etapa1-isolamento.integration.test.ts`.
  - Cobre B1, B3, B4, B5 e B6 com duas empresas.
  - Liga com `INTEGRATION_PG=1`, ou `CROSSORG_SYNTHETIC_DB=1` e `DATABASE_URL` local `*_test`.
  - Junto rodam as suítes existentes `tenant-isolation.integration` e `cross-org.integration`.


## Etapa 1.1 — Pendências de segurança (implementada e aprovada, sem deploy)

Mesma branch da Etapa 1. Nada foi aplicado em produção.

### Correções

| Tema | Correção |
|---|---|
| Lote de webhook com números de empresas diferentes | Sem slug, `handleMetaWebhookPost` divide o lote por empresa dona do número (`splitWhatsappBatchByOrg` em `src/lib/meta-webhook/handler.ts`). Cada parte vira um evento próprio, gravado e enfileirado no contexto da sua empresa. A assinatura é conferida no corpo original. Mudança sem dono vai com a empresa do primeiro número. Lote de uma empresa só segue o caminho de antes. No processamento, mudança cujo número pertence a outra empresa é pulada (`foreign_phone`) em vez de procurar canal. Busca por `entry.id` (Instagram/Messenger) ganhou ordem determinística. Antes da mudança não havia vazamento: a parte da outra empresa se perdia como "número desconhecido". |
| Permissões dos canais | Todas as rotas de canal que leem segredo, conectam, editam ou apagam passaram a exigir permissão de canal (`requireCanAny`): criar (`channel:create`/`channel:edit`/`settings:channels`), ver detalhe (`channel:view`…), editar, conectar, QR e segredos do webchat (`channel:edit`/`settings:channels`), apagar e desconectar (`channel:delete`/`settings:channels`). Admin e Gestor mantêm o acesso; Membro perde. Ficaram abertas a lista, o status, o filtro do inbox e a lista de WhatsApps (usadas pelo inbox). A rota legada `channels/embedded-signup` ignora `appSecret` do corpo e usa só `CRM_META_APP_SECRET`. |
| Unicidade de identificadores | Instagram (`instagramUserId`/`instagramAccountId`) e Página do Facebook (`pageId`) usados por outra empresa são recusados com 409 ao criar ou editar canal (`assertMessagingIdsAvailable`). O cadastro manual do Instagram grava o id devolvido pela Meta, não o enviado pelo navegador. Número do Baileys repetido em outra empresa só gera alerta no log (`warnIfNumberLinkedElsewhere`): o pareamento exige o celular, e bloquear derrubaria quem já usa. |
| Mídia no worker Baileys | URL de mídia que não é do storage é baixada por `safeFetchBytes` (só IP público, redirects revalidados, teto de bytes e de tempo). Caminho que não é http(s) nem storage não vai mais para a biblioteca (que abriria arquivo local); a mensagem é marcada como falha. |
| Cache do PIN | O cache da lista de canais mudou de nome (`channels_v2`): nada gravado antes do deploy, possivelmente com `twoStepPin`, é servido. |
| Posse do e-mail das contas antigas | Backfill da migration revisto. Recebe posse quem tem `emailVerifiedAt` **e** (e-mail não repetido em outra empresa **ou** evidência: token de confirmação usado, redefinição de senha usada, ou convite aceito pela conta). Conta com e-mail repetido sem evidência fica sem posse: entra normalmente, mas não vê nem é vista pelo seletor de empresas até confirmar o e-mail ou redefinir a senha. |
| Modelos fora do escopo | Revisados os 40 modelos da lista de exceções (o relatório anterior dizia 38). `DistributionLeadsParticipant`, `DistributionLeadsSlot`, `DistributionLeadsAssignment` e `DistributionLeadsExecution` entraram no `SCOPED_MODELS`: o histórico e os indicadores da Distribuição por Leads listavam atribuições de todas as empresas. A busca de usuários dos participantes passou a filtrar a empresa. Os demais seguem fora com motivo conferido no teste-guarda (tabelas filhas acessadas pelo pai escopado, tabelas do sistema, tabelas lidas só por id já escopado). |
| 10 falhas conhecidas (`it.fails`) | Todas corrigidas. Nenhuma era alcançável hoje (os ids sempre vêm de busca escopada), mas eram SQL cru sem filtro de empresa. `sent-materials.ts`, `touchInbound`, `touchConversationLastMessageAt`, `touchContactLastMessage`, `carryContactLastMessage` e `recalcDealValues` filtram pela empresa do contexto (sem contexto, comportamento de antes) e exigem a mesma empresa nas junções. `getEngineAudit` filtra conversas, mensagens e contatos pela empresa pedida. O buffer de status (`flushMessages`) grava a empresa de cada escrita e só atualiza mensagem dela. Os testes viraram `it` comum. |

### Verificações para o operador (produção, só leitura, antes do deploy)

1. **Contas que vão perder o seletor de empresas.** Rode antes de aplicar a migration. Cada linha é uma conta que fica sem posse do e-mail. Se alguma for de uso legítimo, oriente o titular a usar "Esqueci minha senha" depois do deploy, o que devolve a posse.

```sql
WITH shared AS (
  SELECT lower(email) AS e FROM users
  WHERE "organizationId" IS NOT NULL
  GROUP BY 1 HAVING count(DISTINCT "organizationId") > 1
)
SELECT u.id, u.email, u."organizationId", u."createdAt"
FROM users u JOIN shared s ON s.e = lower(u.email)
WHERE u."emailVerifiedAt" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM email_verification_tokens t WHERE t."userId" = u.id AND t."usedAt" IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM password_reset_tokens t WHERE t."userId" = u.id AND t."usedAt" IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM organization_invites i WHERE i."acceptedById" = u.id AND i."acceptedAt" IS NOT NULL)
ORDER BY lower(u.email), u."createdAt";
```

   Confira os nomes das colunas de token (`usedAt`) no banco antes de rodar; a migration usa os mesmos.

2. **Instagram e Página usados por mais de uma empresa.** Com linhas, a edição desses canais passa a dar 409 só se o id mudar; decidir caso a caso qual empresa fica com a conta.

```sql
SELECT k AS campo, config->>k AS valor,
       array_agg(id || ':' || "organizationId" || ':' || status) AS canais
FROM channels, unnest(ARRAY['instagramUserId','instagramAccountId','pageId']) AS k
WHERE type IN ('INSTAGRAM','FACEBOOK') AND coalesce(config->>k, '') <> ''
GROUP BY 1, 2
HAVING count(DISTINCT "organizationId") > 1;
```

3. **Número do Baileys conectado em mais de uma empresa** (só informativo; não bloqueia):

```sql
SELECT "phoneNumber", array_agg(id || ':' || "organizationId" || ':' || status) AS canais
FROM channels
WHERE provider = 'BAILEYS_MD' AND coalesce("phoneNumber", '') <> ''
GROUP BY 1
HAVING count(DISTINCT "organizationId") > 1;
```

4. **Diagnóstico do B1** (seção acima) continua valendo antes de criar o índice único.
5. **Permissões:** papéis personalizados que hoje editam canais sem `channel:*` nem `settings:channels` vão receber 403. Conferir em Configurações › Papéis quem precisa da permissão.
6. **Cache:** nenhuma ação. O nome novo do cache faz a lista antiga expirar sozinha (TTL de 10 minutos).

### Migrations da Etapa 1.1

Nenhuma migration nova. A migration da Etapa 1 (`20261214120000_user_email_ownership`) foi reescrita antes de chegar a qualquer ambiente: continua aditiva e idempotente (`ADD COLUMN IF NOT EXISTS`, backfill só onde a coluna está nula). Testada numa base criada do zero e num cenário com e-mails repetidos, convite aceito e redefinição de senha.

### Testes da Etapa 1.1

- **Unitários novos:**
  - `src/lib/meta-webhook/__tests__/foreign-phone-processing-guard.test.ts`
  - `src/app/api/channels/__tests__/routes-authz-matrix.test.ts` (16 rotas × Membro, Gestor e Admin)
  - `src/workers/baileys/__tests__/outbound-media-guard.test.ts`
- **Unitários ampliados:**
  - `scoped-foreign-phone.test.ts` (lote dividido, assinatura do corpo original, mesma empresa com dois números);
  - `channels-phone-number-isolation.test.ts` (Instagram e Página);
  - `scoped-models-guard.test.ts`, `conversation-last-message.test.ts`.
- **Integração com Postgres real:**
  - `cross-org.integration.test.ts`: 18 de 18 passam, sem `it.fails`;
  - `etapa1-isolamento.integration.test.ts`: novo caso da Distribuição por Leads.
- **Suíte completa** (base criada pela cadeia de migrations, integração ligada): só falham os 3 testes que já falhavam na `main` (`api-cost-metrics`, `email-webchat-proactive-guard`, `system-presence-ping-throttle`).
- **Catracas:** inventário de SQL cru e matriz de configuração regravados sem pendência; `tsc` sem erro novo além das variações de caminho do ambiente local (111 erros contra 112 no baseline).

### Riscos residuais depois da Etapa 1.1

- **Sem índice único no banco** para número da Meta, Instagram e Página: a regra fica na aplicação até o diagnóstico de produção.
- **Modelos fora do `SCOPED_MODELS`:** os que sobraram têm motivo conferido, mas dependem de o acesso passar pelo pai escopado. Candidatos a escopo por defesa em profundidade numa etapa futura.
- **`connect` de FK em Prisma** não valida empresa: rota nova com id externo usa `tenant-refs` ou `findFirst` escopado.
- **Permissões de etapa e funil nos papéis** (`roles.ts`): `stageId`/`pipelineId` do grant não são conferidos contra a empresa. Baixo risco (só grava, não lê dados de outra empresa); tratar na Etapa 3.
- **Buffer de status de campanha** (`flushRecipients`) não tem a empresa na escrita; os ids vêm de busca por `wamid` já escopada.
- **Número do Baileys** pode estar em duas empresas (só alerta).
- **`TENANT_LOOKUP_STRICT`** segue desligado até a Etapa 0.

---

## Etapa 2 — Reformulada: Etapa 2.1, proteção operacional contra abuso

Decisão do dono (aprovação da Etapa 1.1): **sem planos, produtos, preços, assinaturas ou limites comerciais por enquanto**. A Etapa 2 virou a 2.1: proteção técnica contra abuso. Todos os limites são técnicos, configuráveis por env ou pelo super-admin, e independentes de plano. Os padrões são folgados para não afetar as empresas que já operam. Os temas comerciais (assinatura "free", tetos por plano, `recordUsage` com chamadores, override de limites por plano) ficam para quando o dono decidir.

## Etapa 2.1 — Proteção operacional contra abuso (implementada e aprovada, sem deploy)

### Correções

| Tema | Correção |
|---|---|
| Cadastro público | `POST /api/signup`, nesta ordem: cadastro fechado → 403 `SIGNUPS_CLOSED`; limite por IP (curto e diário); captcha (Cloudflare Turnstile, só quando configurado) → 400 `CAPTCHA_FAILED`; domínio de e-mail recusado → 400 `EMAIL_DOMAIN_BLOCKED`; teto global por hora → 429 `SIGNUPS_BUSY`. `GET /api/signup` diz ao frontend se o cadastro está aberto e se o captcha é exigido. Lista única de slugs reservados (`src/lib/platform/signup-policy.ts`: `www`, `api`, `app`, `admin`, `mcp`, `integrations`, `status`, `connect`, `auth`, `mail`, `bwipo`, `eduit`, `crm` e outros). |
| Controle pelo super-admin | `GET/PUT /api/admin/platform/signups`: `mode` (`open`/`closed`) e `blockedEmailDomains` (domínio e subdomínios). Gravado em `system_settings`, vale na hora em todas as réplicas, auditado (`signups_policy_update`). Valor desconhecido no modo, ou erro ao ler o banco, = **fechado**. |
| E-mails transacionais | Toda saída de e-mail da plataforma (`src/lib/mail/send.ts`) passa por limite por destinatário (hash do e-mail) e por teto global por hora; acima disso o envio é pulado com `reason: "throttled"`. Reenvio de confirmação e "esqueci a senha" têm limite próprio por e-mail (`auth.mail.email`), sem revelar se a conta existe. |
| Código de confirmação | Tentativas por e-mail limitadas (`auth.verify-code`); acima do limite a confirmação é recusada até a janela passar. |
| Convites | Teto diário de convites por empresa (`org.invites`), 429 nas rotas de convite e reenvio. Convites criados pelo super-admin não contam. |
| IA da plataforma (copiloto) | Só modelos da lista (`DEFAULT_COPILOT_MODEL` + `COPILOT_ALLOWED_MODELS`); outro modelo pedido é ignorado. Mensagem truncada em 8.000 caracteres. Por empresa: requisições por minuto e orçamento diário de tokens (429 `AI_RATE_LIMITED` / `AI_DAILY_BUDGET`). Os tokens usados são descontados depois da resposta. |
| Transcrição (Groq da plataforma) | `/api/transcribe`: cache por empresa + hash do áudio (7 dias, áudio repetido não gasta de novo), requisições por minuto e teto diário por empresa. O fallback de transcrição dos agentes de IA sem chave própria passa pela mesma cota. Agente com chave própria não é afetado. |
| SMTP compartilhado | O relay global (env) deixou de valer para qualquer empresa. `platform.smtpRelay.globalMode`: `legacy` (padrão: só empresas criadas antes de `SMTP_RELAY_GLOBAL_CUTOFF`), `allowlist` (só as de `platform.smtpRelay.globalOrgIds`) ou `off`. Empresa com relay próprio não muda. Quem usa o relay global tem teto por hora por empresa (`SMTP_RELAY_GLOBAL_MAX_PER_ORG_PER_HOUR`). |
| Empresa suspensa ou arquivada | Além de sessão, token de API, MCP, webchat e webhook por empresa (já existentes): `isOrgBlocked` (cache de 30 s, `invalidateOrgStatus` ao mudar o status) é conferido no webhook da Meta (evento marcado `org_suspended`, sem processar), automações, campanhas (refill, disparo e envio), leads, ETL, distribuição, fila de envio proativo e outbound do Baileys (mensagem marcada como falha "Empresa suspensa: mensagem não enviada."), `reserveOutbound` para remetente não humano, e sessões Baileys (não sobem no `startAll`, `connect` recusa, `renewAll` fecha a sessão sem mudar o status do canal). Falha ao ler o status = segue (não derruba operação por erro de banco). |
| Cadastros não confirmados | `src/services/platform/unverified-signup-cleanup.ts`. Candidata: nasceu do cadastro público (`createdById` = o próprio admin, membro da empresa), mais velha que `UNVERIFIED_SIGNUP_CLEANUP_DAYS` (padrão 14, mínimo 3), onboarding não concluído, um único usuário com e-mail nunca confirmado e **nenhum** canal, contato, negócio, conversa, mensagem, empresa-cliente, produto, automação, token de API ou convite. Padrão = só relatório (log diário no worker `meta-webhook`, uma instância por dia). Apagar exige `UNVERIFIED_SIGNUP_CLEANUP_APPLY=1` ou `POST /api/admin/platform/unverified-signups {"apply": true}` (super-admin; `GET` é a prévia). Cada candidata é reconferida em transação com trava na linha; qualquer dado novo a mantém. Exclusão auditada com hash do e-mail, nunca o e-mail. Apagar a empresa libera slug e e-mail. |
| Infraestrutura | Teto técnico de canais por empresa: `MAX_CHANNELS_PER_ORG` (100) e `MAX_BAILEYS_CHANNELS_PER_ORG` (20, cada um é um socket vivo no worker). Só barra canal **novo** (409 com mensagem clara); canais existentes seguem funcionando mesmo acima do teto. `0` desliga. Já existiam e foram mantidos: upload de 16 MB, uma importação ativa por empresa, ritmo de campanha, justiça entre empresas nas automações, guarda de sobrecarga e buckets de custo por usuário. |
| Frontend | Cadastro mostra o widget do Turnstile quando `NEXT_PUBLIC_TURNSTILE_SITE_KEY` existe (token enviado como `captchaToken`, renovado a cada falha) e avisa "cadastros temporariamente fechados" quando o `GET /api/signup` diz fechado. Sem a chave, nada muda. |

### Configuração (env do backend; todos opcionais, padrão entre parênteses)

| Variável | Uso |
|---|---|
| `SIGNUPS_MODE` (`open`) | Modo do cadastro quando não há valor no `system_settings`. |
| `SIGNUP_BLOCKED_EMAIL_DOMAINS` | Domínios recusados, separados por vírgula (somados aos do super-admin). |
| `TURNSTILE_SECRET_KEY` | Liga o captcha no backend (fail-closed). Ligar junto com `NEXT_PUBLIC_TURNSTILE_SITE_KEY` no frontend. |
| `SIGNUP_MAX_PER_IP_PER_DAY` (5), `SIGNUP_MAX_PER_HOUR` (30) | Cadastro por IP por dia e global por hora. |
| `VERIFY_CODE_MAX_ATTEMPTS` (10 / 30 min) | Tentativas de código por e-mail. |
| `AUTH_MAIL_MAX_PER_EMAIL_PER_HOUR` (5) | Reenvio de confirmação e redefinição de senha por e-mail. |
| `MAIL_MAX_PER_RECIPIENT_PER_HOUR` (10), `MAIL_MAX_PER_HOUR` (2000) | E-mail transacional por destinatário e global. |
| `INVITES_MAX_PER_ORG_PER_DAY` (100) | Convites por empresa por dia. |
| `COPILOT_ALLOWED_MODELS` | Modelos extras aceitos pelo copiloto (vírgula). |
| `PLATFORM_COPILOT_MAX_PER_MINUTE` (10), `PLATFORM_COPILOT_DAILY_TOKENS` (3.000.000) | Copiloto por empresa. |
| `PLATFORM_TRANSCRIBE_MAX_PER_MINUTE` (30), `PLATFORM_TRANSCRIBE_DAILY_MAX` (3000) | Transcrição com a chave da plataforma por empresa. |
| `SMTP_RELAY_GLOBAL_CUTOFF` (`2026-12-15T00:00:00Z`) | No modo `legacy`, empresas criadas antes desta data mantêm o relay global. **Ajustar para a data/hora do deploy.** |
| `SMTP_RELAY_GLOBAL_MAX_PER_ORG_PER_HOUR` (300) | E-mails por hora por empresa no relay global. |
| `ORG_STATUS_CACHE_MS` (30000) | Atraso máximo para a suspensão chegar aos workers. |
| `UNVERIFIED_SIGNUP_CLEANUP_DAYS` (14), `UNVERIFIED_SIGNUP_CLEANUP_APPLY` (desligado), `UNVERIFIED_SIGNUP_CLEANUP_WORKER` (ligado; `0` desliga) | Limpeza de cadastros não confirmados. |
| `MAX_CHANNELS_PER_ORG` (100), `MAX_BAILEYS_CHANNELS_PER_ORG` (20) | Teto técnico de canais novos. |

Frontend: `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (opcional).

Chaves do `system_settings` (super-admin; `PUT /api/settings/system` ou rota própria):

- `platform.signups.mode`: `open` / `closed`;
- `platform.signups.blockedEmailDomains`: lista separada por vírgula;
- `platform.smtpRelay.globalMode`: `legacy` / `allowlist` / `off`;
- `platform.smtpRelay.globalOrgIds`: ids de empresa separados por vírgula.

Os limites usam o Redis (`rate-limiter-flexible`). Perfis de autenticação (`auth.*`) caem para limite em memória se o Redis falhar; os demais deixam passar (não derrubam operação).

### Verificações para o operador (antes do deploy)

1. **Relay SMTP global:** definir `SMTP_RELAY_GLOBAL_CUTOFF` com a data/hora do deploy, para que só empresas novas percam o relay global. Se alguma empresa atual não deve usá-lo, passar para `allowlist`.
2. **Relatório da limpeza:** depois do deploy, ler o log `[unverified-signup-cleanup] relatório diário` ou chamar `GET /api/admin/platform/unverified-signups`. Só ligar `UNVERIFIED_SIGNUP_CLEANUP_APPLY=1` depois de conferir a lista.
3. **Empresas acima do teto de canais** (só informativo; elas não perdem nada, só não criam canal novo):

```sql
SELECT "organizationId", count(*) AS canais,
       count(*) FILTER (WHERE provider = 'BAILEYS_MD') AS baileys
  FROM channels GROUP BY 1
 HAVING count(*) >= 100 OR count(*) FILTER (WHERE provider = 'BAILEYS_MD') >= 20;
```

4. **Captcha:** ligar `TURNSTILE_SECRET_KEY` (backend) e `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (frontend) **juntos**. Só o segredo no backend recusa todo cadastro.
5. **Copiloto:** se alguma empresa usa outro modelo além do padrão, incluí-lo em `COPILOT_ALLOWED_MODELS`.

### Migrations da Etapa 2.1

Nenhuma. Os ajustes usam a tabela `system_settings`, que já existe.

### Testes da Etapa 2.1

- **Unitários novos:**
  - `src/lib/platform/__tests__/signup-protection.test.ts` (modo, domínios, captcha, slugs, limites de e-mail e de código);
  - `src/lib/platform/__tests__/ai-budget.test.ts`;
  - `src/lib/platform/__tests__/org-status.test.ts`;
  - `src/services/__tests__/smtp-relay-global-guard.test.ts`;
  - `channels-phone-number-isolation.test.ts` ampliado com o teto de canais;
  - frontend: `src/components/auth/__tests__/turnstile-widget.test.tsx`.
- **Integração com Postgres real:** `src/services/__tests__/unverified-signup-cleanup.integration.test.ts` (só a empresa "lixo" é apagada; ficam a com e-mail confirmado, com dado, recente, criada pelo super-admin e com onboarding concluído).
- **Suíte completa:** ver relatório da etapa.

### Riscos residuais da Etapa 2.1

- **Suspensão não é instantânea:** até `ORG_STATUS_CACHE_MS` (30 s) por processo.
- **Sweepers e crons** ainda podem gravar dados de CRM de empresa suspensa (por exemplo, snapshots e retenção). Nenhuma mensagem automática sai.
- **Trabalho pulado não é retomado sozinho:** disparos de campanha e operações em lote pulados durante a suspensão precisam ser reiniciados pela empresa (os destinatários de campanha ficam `PENDING`).
- **Limites por IP** dependem do IP real no proxy (`x-forwarded-for` confiável).
- **Teto de canais** não cobre armazenamento nem número de contatos: sem limite técnico por empresa ainda (seriam limites de plano).
- **`recordUsage`** segue sem chamadores (era item comercial).

### Pendências de isolamento da Etapa 1.1 — OBRIGATÓRIAS antes de abrir para mais empresas

Continuam abertas e **bloqueiam o lançamento aberto**. Para o piloto único, com implantação assistida, foram reavaliadas: o item 1 (só o diagnóstico, só leitura) é obrigatório antes do deploy (ver checklist); os demais não expõem dados do piloto porque a equipe controla o número, os usuários e a configuração (motivo de cada um em "Etapa P"). Lista:

1. Rodar as verificações do operador da Etapa 1.1 e o diagnóstico do B1 em produção (só leitura) e resolver duplicidades.
2. Depois do diagnóstico, criar índice único no banco para `phoneNumberId` da Meta, Instagram e Página (hoje a regra fica só na aplicação).
3. Decidir o número do Baileys em mais de uma empresa (hoje só alerta).
4. Ligar `TENANT_LOOKUP_STRICT` (depende da Etapa 0).
5. Revisar os modelos fora do `SCOPED_MODELS` por defesa em profundidade e o `connect` de FK sem validação de empresa.
6. Conferir `stageId`/`pipelineId` dos grants de papel contra a empresa (`roles.ts`).
7. Gravar a empresa no buffer de status de campanha (`flushRecipients`).

---

## Etapa P — Piloto assistido: correções indispensáveis (implementada, aguardando aprovação)

Escopo fechado pelas decisões acima. Nada de onboarding, painel ou estrutura nova de administração.

### Correções

| Tema | Correção |
|---|---|
| Antispam pelo ADMIN | `PUT/DELETE /api/settings/org` recusa (403 `PLATFORM_SETTING`) a chave `outbound.guard` e qualquer `platform.*` (`src/lib/platform/protected-org-settings.ts`). O ADMIN da empresa não desliga nem afrouxa a trava de envio. Nenhuma tela usava essa chave. Ajuste da trava só pela equipe, no banco. |
| Empresa "só credenciais próprias" | `src/lib/platform/platform-resources.ts` (`isOwnCredentialsOnly`). Vale para a empresa listada em `platform.ownCredentialsOnly.orgIds` (o script de criação grava) **ou** criada em/depois de `PLATFORM_FALLBACK_CUTOFF` (sem ela, `SMTP_RELAY_GLOBAL_CUTOFF`; padrão 2026-12-15). Exceção à regra da data: `platform.platformCredentials.allowOrgIds`. Falha ao ler o banco = nega (fail-closed). Empresas existentes seguem como hoje. |
| Pontos de consumo bloqueados para essa empresa | Copiloto de automação (Anthropic da plataforma) e transcrição pelo Groq da plataforma (botão do inbox e fallback do agente sem chave): `reservePlatformAi` devolve `reason: "policy"` → 403 `OWN_CREDENTIALS_REQUIRED`. Relay SMTP global: negado mesmo se a empresa estiver na lista do relay. Token Meta do ambiente: negado no download de mídia (`resolveMetaMediaAccess`, webhook `resolveAccessToken`) e no fallback da automação (`META_ENV_FALLBACK_ORG_IDS`). Baileys: criar, trocar provider para QR, conectar e reabrir no boot recusados. |
| Agentes de IA | Já usavam só a chave do próprio agente (OpenAI, Anthropic, voz). Não havia fallback para chave da plataforma (confirmado no código). |
| Transcrição pelo frontend | O botão "Transcrever" chamava a rota `/api/transcribe` **do frontend**, que usava o Groq direto com a chave do servidor do frontend, por fora das travas da 2.1 e de qualquer política. Agora ela só encaminha ao backend (cookie da sessão), que aplica cache, limites e a política. **Pré-requisito de deploy:** `GROQ_API_KEY` no ambiente do backend (ver checklist). |
| Criação manual da empresa | `scripts/pilot-create-organization.ts` (`createPilotOrganization`): cria a empresa sem usuário, com os papéis padrão e a marca "só credenciais próprias". Sem e-mail. Usuários entram por convite do super-admin (`POST /api/admin/organizations/:id/invite`), que comprova a posse do e-mail. Sem `createdById`, nunca vira candidata da limpeza de cadastros. Slug reservado ou em uso é recusado. |
| Verificação de credenciais e acessos | `GET /api/admin/organizations/:id/pilot-check?phase=setup|delivery&teamDomains=...` (super-admin, só leitura, auditado). Roda no processo da API e confere: empresa ativa; política ligada e explícita; fora de `META_ENV_FALLBACK_ORG_IDS`; relay SMTP negado; nenhum Baileys; canais Cloud API com token próprio (diferente do da plataforma) e número exclusivo (nem em outra empresa, nem no `.env`); trava antispam ligada (empresa e env); agentes de IA com chave própria; nenhum super admin na empresa; usuários da equipe; ADMIN do cliente; e-mail presente em outra empresa; convites pendentes; tokens de API e MCP. Em `delivery`, qualquer acesso remanescente da equipe é falha. |

### Por que as pendências da 1.1 não bloqueiam o piloto

| Pendência | Motivo |
|---|---|
| Índice único de número/Instagram/Página | A aplicação já recusa duplicado; o diagnóstico e o `pilot-check` confirmam o número do piloto exclusivo. |
| Número Baileys em duas empresas | O piloto não tem Baileys (bloqueado no código). |
| `TENANT_LOOKUP_STRICT` | Só revela o slug da empresa de um e-mail, com limite de tentativas; não expõe dados. |
| Modelos fora do `SCOPED_MODELS`, `connect` de FK | Revisados; acesso passa pelo pai escopado. Nenhuma rota nova foi criada para o piloto. |
| Grants de etapa/funil em papéis | Só gravação; não lê dados de outra empresa. |
| Buffer de status de campanha | Ids vêm de busca escopada por `wamid`. |

### Limitações conhecidas do piloto (decorrem da decisão 3)

- **Copiloto de automação indisponível:** não existe opção de chave própria para ele (sempre foi a chave da plataforma). Resposta: 403 com mensagem neutra.
- **Botão "Transcrever" do inbox indisponível:** a transcrição manual não tem chave por empresa. A transcrição feita pelo **agente de IA** funciona com a chave OpenAI do próprio agente.
- **Sem agente de IA com chave:** o agente não responde (comportamento que já existia).

### Configuração nova

| Onde | Chave | Uso |
|---|---|---|
| env backend | `PLATFORM_FALLBACK_CUTOFF` (opcional) | Data a partir da qual empresa nova é "só credenciais próprias". Recomendado: data/hora do deploy. |
| `system_settings` | `platform.ownCredentialsOnly.orgIds` | Lista explícita (o script grava o piloto). |
| `system_settings` | `platform.platformCredentials.allowOrgIds` | Exceção à regra da data (empresa nova interna que pode usar as nossas). |

### Migrations

Nenhuma.

### Testes

- **Unitários novos:**
  - `src/lib/platform/__tests__/pilot-own-credentials.test.ts` (política, IA, mídia Meta, relay SMTP);
  - `src/app/api/settings/org/route.platform-guard.test.ts`;
  - `channels-phone-number-isolation.test.ts` (Baileys recusado ao criar e ao trocar provider; Cloud API liberada);
  - frontend `src/app/api/transcribe/__tests__/route.test.ts`.
- **Integração (Postgres real):** `src/services/__tests__/pilot-org.integration.test.ts` (criação sem usuário e com papéis; slug repetido/reservado; política só pela lista; verificação: relay, Baileys, token, número de outra empresa, trava antispam por env e por empresa; entrega com equipe e e-mail em outra empresa = falha, depois da revogação = ok; isolamento contra empresa existente).
- Suítes que dependem da política ganharam mock explícito "empresa não é piloto".

### Riscos residuais do piloto

- Envio de e-mail **sem contexto de empresa** ainda pode usar o relay global (caminho de sistema; o e-mail das contas do piloto roda com contexto).
- Indicador de "digitando" de canal Baileys usa o token da plataforma (o piloto não tem Baileys).
- Revogar convite pendente não tem rota: usar SQL do checklist ou deixar expirar.
- A trava antispam do piloto só é ajustável pelo banco.

---

## Etapa 3 — Jornada sem intervenção

- **Onboarding:**
  - redirecionar o admin novo para `/onboarding`;
  - corrigir o modelo "Genérico" (etapa "Ganho" duplicada com as fixas) e deixá-lo como padrão;
  - criar o funil padrão já no cadastro, para o negócio não ser descartado com `no_pipeline`;
  - o passo "Canal" leva ao Embedded Signup (API oficial), não ao Baileys.
- **Entrada:**
  - corrigir `/register` (texto de "cadastro por convite") e a raiz do subdomínio (mostrar login);
  - tratar `emailSent=false` no frontend.
- **Saúde do canal Meta:**
  - mostrar no painel a falha de registro do número (PIN) e o `meta-health`;
  - tratar o erro 190 (token revogado);
  - desinscrever a WABA ao excluir o canal.
- **Primeiros passos:** estados vazios guiados (checklist, "Conectar WhatsApp").
- **Convites e permissões:**
  - tela de convites pendentes (listar, reenviar, revogar);
  - `settings:channels` no PUT e DELETE de canais;
  - proteção do último admin;
  - autoescalada via `settings:permissions`.

## Etapa 4 — Neutralizar a operação interna

- Marca e contatos: "CRM EduIT" no MFA, nos dispositivos do WhatsApp e no prompt do copiloto; e-mails `@eduit.com.br`.
- Textos de "consultor(a)" configuráveis.
- Remover automações importadas da EduIT/Cruzeiro do Sul e menções a DNA.
- Baileys e o módulo acadêmico atrás de flags.
- IDs fixos de produção (App Meta, `config_id`, `connect.bwipo.com`) via env.
- Atualizar docs, `.env.example` e `AGENTS.md` (domínio antigo `crm.eduit.com.br`).

## Etapa 5 — Ensaio de lançamento

- Ponta a ponta com uma empresa de teste e um Business Meta que não sejam da EduIT, do cadastro ao primeiro atendimento.
- Isolamento com duas empresas simultâneas: a suíte de integração da Etapa 1 mais o uso manual.
- Teste de abuso no cadastro e nos convites.

Depois disso entram as melhorias futuras da auditoria, como os prefixos `eduit_`, o login automático após verificar o e-mail e o checklist da Meta pós-conexão.
