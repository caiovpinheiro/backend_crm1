# Lançamento do Bwipo como SaaS multiempresa: plano por etapas

Documento de continuidade entre sessões. Pagamentos estão fora do escopo.

- **Origem:** auditoria da jornada "cadastro em bwipo.com → primeiro atendimento pelo WhatsApp oficial", aprovada pelo dono com as Etapas 0 a 5.
- **Regra combinada:** uma etapa por vez. Cada etapa termina com relatório (correções, testes, riscos residuais, migrations) e só avança com aprovação explícita.
- **Ambiente:** nada vai para produção sem a promoção manual (`promote-production.yml`). Migration nova em produção é aplicada pelo operador (ver "Migrations" abaixo).

## Situação

| Etapa | Tema | Situação |
|---|---|---|
| 0 | Fora do código (Meta, e-mail, DNS, env, jurídico) | Pendente. Responsável: operação |
| 1 | Segurança e isolamento entre empresas | **Implementada, aguardando aprovação** |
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

### Riscos residuais da Etapa 1 (a tratar nas próximas etapas)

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
| `20261214120000_user_email_ownership` | `ALTER TABLE users ADD COLUMN IF NOT EXISTS "emailOwnershipVerifiedAt" TIMESTAMP(3)` e backfill `= "emailVerifiedAt"` | Aditiva e idempotente. Ninguém perde login nem o seletor de empresas. Testada numa base criada do zero pela cadeia completa (`scripts/ci/migrate-test-db.sh`). |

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
