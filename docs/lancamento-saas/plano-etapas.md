# Lançamento do Bwipo como SaaS multiempresa: plano por etapas

Documento de continuidade entre sessões. Pagamentos estão fora do escopo.

- **Origem:** auditoria da jornada "cadastro em bwipo.com → primeiro atendimento pelo WhatsApp oficial", aprovada pelo dono com as Etapas 0 a 5.
- **Regra combinada:** uma etapa por vez. Cada etapa termina com relatório (correções, testes, riscos residuais, migrations) e só avança com aprovação explícita.
- **Ambiente:** nada vai para produção sem a promoção manual (`promote-production.yml`). Migration nova em produção é aplicada pelo operador (ver "Migrations" abaixo).

## Situação

| Etapa | Tema | Situação |
|---|---|---|
| 0 | Fora do código (Meta, e-mail, DNS, env, jurídico) | Pendente. Responsável: operação |
| 1 | Segurança e isolamento entre empresas | Implementada e aprovada |
| 1.1 | Pendências de segurança da Etapa 1 | **Implementada, aguardando aprovação** |
| 2 | Custo e abuso | Não iniciada. Depende das decisões abaixo |
| 3 | Jornada sem intervenção | Não iniciada |
| 4 | Neutralizar a operação interna | Não iniciada |
| 5 | Ensaio de lançamento | Não iniciada |

### Decisões pendentes do dono, antes da Etapa 2

1. O WhatsApp por QR (Baileys) faz parte da oferta comercial ou fica desligado por padrão?
2. Quais os limites do plano gratuito: usuários, canais, contatos, armazenamento e minutos de transcrição?
3. O cadastro abre totalmente, ou durante o beta a empresa nasce pendente e depende de aprovação?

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


## Etapa 1.1 — Pendências de segurança (implementada, aguardando aprovação)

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

## Etapa 2 — Custo e abuso

- **Cadastro e e-mail:** captcha no cadastro; rate limit por e-mail e por empresa em convite, reenvio e verificação de código (tentativas por usuário).
- **Copiloto de automação:**
  - lista fixa de modelos;
  - perfil `api.ai` aplicado;
  - orçamento diário por empresa.
- **Transcrição (Groq):** cache, limite de tamanho e cota por empresa.
- **Relay SMTP:** desligar o fallback global para clientes.
- **Plano e limites:**
  - assinatura "free" criada no cadastro;
  - tetos mínimos aplicados: usuários, canais, sessões Baileys, armazenamento e importações simultâneas;
  - `recordUsage` com chamadores reais.
- **Super-admin:** rota para ajustar plano e override de limites.
- **Empresa suspensa:** bloqueio também na API por token, nos workers, nas campanhas e na IA.
- **Controle do cadastro:** chave para desligar o cadastro; limpeza das empresas nunca verificadas, que liberam o slug; lista única de slugs reservados (`www`, `api`, `mcp`, `integrations`, `admin`, `status`, `connect`…).
- **Pendências da Etapa 1:** verificação entre empresas de Instagram, Página e Baileys.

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
