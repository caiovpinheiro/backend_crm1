# Checklist do piloto assistido (uma empresa externa)

Roteiro operacional do piloto. Decisões e correções estão em [`plano-etapas.md`](plano-etapas.md) (seção "Etapa P").

Marque cada item com responsável e data. **Nenhum passo pula o anterior.** Qualquer "fail" no `pilot-check` interrompe o roteiro até ser resolvido.

## Legenda

- 🔒 = segurança/isolamento; ⚠️ = afeta empresas atuais; 📄 = registro obrigatório.
- `API` = `https://<host-da-api>`; `<ORG>` = id da empresa piloto; as chamadas de super-admin usam a sessão de um super admin com MFA.

---

## A. Pré-requisitos (antes da homologação)

- [ ] 📄 Contrato e acordo de tratamento de dados (LGPD) assinados com o cliente; Termos de Uso publicados.
- [ ] 🔒 Meta: o App compartilhado do Bwipo pode atender a WABA do cliente (Tech Provider / Advanced Access de `whatsapp_business_management` e `whatsapp_business_messaging`). Sem isso, o piloto não começa.
- [ ] 🔒 Meta: callback global do App em `/api/webhooks/meta` (sem slug), como hoje.
- [ ] 🔒 Cliente tem: Business Manager verificado, número dedicado (não usado em nenhum outro lugar), chave própria de IA (OpenAI e/ou Anthropic) se for usar agente.
- [ ] 🔒 MFA ativado em todas as contas de super admin (Perfil › Segurança).
- [ ] Backup do banco de produção confirmado (e restauração testada recentemente). Plano de reversão: voltar a imagem anterior (as migrations são aditivas).
- [ ] Definir a equipe de implantação (nomes e e-mails). Domínio(s) da equipe para o `pilot-check` (ex.: `bwipo.com,eduit.com.br`).

## B. Homologação (DEV)

1. [ ] Publicar a branch em DEV: **backend primeiro, depois o frontend** (o frontend passou a depender da rota `/api/transcribe` do backend).
2. [ ] ⚠️ `GROQ_API_KEY` presente no ambiente do **backend** (antes só o frontend precisava). Sem ela, a transcrição manual das empresas atuais para.
3. [ ] Suíte completa e integração em DEV (`INTEGRATION_PG=1`): só podem falhar os 3 testes que já falham na `main` (`api-cost-metrics`, `email-webchat-proactive-guard`, `system-presence-ping-throttle`).
4. [ ] ⚠️ Fumaça das empresas atuais em DEV: login, inbox (enviar/receber texto e mídia), transcrever áudio, agente de IA respondendo, campanha pequena, automação, e-mail (SMTP da conta), WhatsApp por QR conectado.
5. [ ] Ensaio completo do piloto em DEV (seções D a F) com uma empresa de teste e um número de teste.

## C. Implantação em produção

### C1. Diagnósticos só leitura (antes do deploy)

Rodar as consultas de `plano-etapas.md`, tratar o que aparecer e registrar o resultado:

- [ ] ⚠️ "Diagnóstico de dados para B1" (número da Meta em mais de uma empresa).
- [ ] ⚠️ Etapa 1.1, "Verificações para o operador": contas que perdem o seletor de empresas; Instagram/Página duplicados; Baileys em mais de uma empresa (informativo); papéis personalizados que perdem acesso a canais.
- [ ] ⚠️ Etapa 2.1, "Verificações para o operador": empresas acima do teto de canais (informativo).
- [ ] 🔒 Nenhuma empresa com a trava antispam desligada sem motivo conhecido:

```sql
SELECT "organizationId", value FROM organization_settings WHERE key = 'outbound.guard';
```

### C2. Variáveis de ambiente (backend; API **e** workers)

- [ ] ⚠️ `SMTP_RELAY_GLOBAL_CUTOFF` = data/hora do deploy (UTC, ISO). Empresas atuais mantêm o relay compartilhado.
- [ ] ⚠️ `PLATFORM_FALLBACK_CUTOFF` = mesma data/hora (empresas atuais mantêm as credenciais da plataforma; empresa nova não).
- [ ] 🔒 `META_ENV_FALLBACK_ORG_IDS` vazio ou só com ids de empresas internas. **Nunca `*`.**
- [ ] 🔒 `OUTBOUND_GUARD_DISABLED` ausente.
- [ ] ⚠️ `GROQ_API_KEY` no backend (item B2).
- [ ] Frontend: nenhuma variável nova. `GROQ_API_KEY` do frontend pode ser removida depois do deploy (não é mais lida).

### C3. Deploy

- [ ] Backup imediatamente antes.
- [ ] Deploy do backend (migration `20261214120000_user_email_ownership` aplicada pelo operador, conforme `docs/deploy-seguro.md`), depois do frontend.
- [ ] 🔒 Fechar o cadastro público (super admin):

```bash
curl -X PUT "$API/api/admin/platform/signups" -H 'Content-Type: application/json' --cookie "$SESSAO" -d '{"mode":"closed"}'
```

  Confirmar: `GET $API/api/signup` responde `{"open": false, ...}` e a tela de cadastro mostra "cadastros fechados".
- [ ] ⚠️ Fumaça das empresas atuais em produção (mesma lista do item B4).
- [ ] Limpeza de cadastros não confirmados: deixar só o relatório (sem `UNVERIFIED_SIGNUP_CLEANUP_APPLY`).

## D. Montagem do piloto (equipe)

1. [ ] Criar a empresa (de um checkout com o `DATABASE_URL` de produção, como os diagnósticos):

```bash
npx tsx scripts/pilot-create-organization.ts --name "Nome do Cliente" --slug cliente --operator voce@bwipo.com --dry-run
```

```bash
npx tsx scripts/pilot-create-organization.ts --name "Nome do Cliente" --slug cliente --operator voce@bwipo.com
```

   📄 Anotar o `organizationId` (`<ORG>`).
2. [ ] Convidar **apenas** quem fará o setup (role ADMIN), pelo super admin:

```bash
curl -X POST "$API/api/admin/organizations/<ORG>/invite" -H 'Content-Type: application/json' --cookie "$SESSAO" -d '{"email":"pessoa@bwipo.com","role":"ADMIN"}'
```

   Cada pessoa aceita o convite e ativa MFA.
3. [ ] 🔒 Conectar o WhatsApp **Cloud API** pelo Embedded Signup com o Business do cliente (nunca QR; o sistema recusa). Conferir em Canais › Saúde: número registrado, webhook inscrito.
4. [ ] Configurar funil, etapas, motivos de perda, campos, respostas rápidas, departamentos, modelos de mensagem.
5. [ ] Agentes de IA (se houver): cadastrar a **chave do cliente** em cada agente. Sem chave, o agente não responde.
6. [ ] E-mail (se houver): conta SMTP **do cliente** (o relay da plataforma não atende o piloto).
7. [ ] Verificação da fase de setup:

```bash
curl "$API/api/admin/organizations/<ORG>/pilot-check?phase=setup&teamDomains=bwipo.com,eduit.com.br" --cookie "$SESSAO"
```

   Esperado: nenhum `fail`. Os `warn` de usuários da equipe são normais nesta fase.

## E. Ensaio de isolamento (antes de dados reais)

Com um usuário do piloto e um usuário de uma empresa existente, em janelas separadas:

- [ ] 🔒 O piloto não vê contatos, conversas, negócios, usuários, canais, modelos, relatórios nem arquivos da outra empresa, e vice-versa (lista e busca; abrir URL com id da outra empresa → 404).
- [ ] 🔒 Mensagem enviada ao número do piloto cai só no piloto; resposta sai pelo número do piloto.
- [ ] 🔒 Mídia recebida no piloto abre no piloto; o link não abre na outra empresa.
- [ ] 🔒 ADMIN do piloto tenta alterar a trava antispam (`PUT /api/settings/org` com `outbound.guard`) → 403.
- [ ] 🔒 ADMIN do piloto tenta criar canal por QR → recusado.
- [ ] 🔒 Copiloto de automação e botão "Transcrever" no piloto → mensagem "Configure a credencial própria…" (limitação conhecida). Nas empresas atuais continuam funcionando.
- [ ] Suspender o piloto (super admin) bloqueia login e envios; reativar devolve tudo.
- [ ] 📄 Registrar o resultado (prints e data).

## F. Entrega ao cliente

1. [ ] Convidar o ADMIN do cliente (mesmo comando do D2, com o e-mail dele). Ele aceita o convite (comprova o e-mail), define a senha e **ativa MFA**.
2. [ ] Cliente confirma acesso e cria os próprios usuários.
3. [ ] 🔒 Revogar o acesso da equipe, para cada pessoa:

```bash
curl -X DELETE "$API/api/admin/organizations/<ORG>/users/<USER_ID>" --cookie "$SESSAO"
```

   (anonimiza a conta, encerra as sessões e apaga os tokens dela). Convites da equipe ainda pendentes:

```sql
UPDATE organization_invites SET "revokedAt" = now()
 WHERE "organizationId" = '<ORG>' AND "acceptedAt" IS NULL AND "revokedAt" IS NULL
   AND email ILIKE '%@bwipo.com';
```

   Tokens de API/MCP criados durante o setup: revogar em Configurações › API/MCP (ou confirmar que eram de usuário anonimizado).
4. [ ] 🔒 Verificação final:

```bash
curl "$API/api/admin/organizations/<ORG>/pilot-check?phase=delivery&teamDomains=bwipo.com,eduit.com.br" --cookie "$SESSAO"
```

   Esperado: `status` sem nenhum `fail` (equipe, convites e tokens da equipe = zero; ADMIN do cliente presente; credenciais da plataforma negadas). 📄 Arquivar o JSON.
5. [ ] Combinar com o cliente o canal de suporte. Acesso futuro da equipe só com novo convite pedido pelo cliente, e nova revogação.

## G. Operação assistida (primeiras semanas)

- [ ] Acompanhar `/admin/monitoring` e os logs (erros de envio, `org_suspended`, `OWN_CREDENTIALS_REQUIRED`, `outbound_guard`).
- [ ] Saúde do número no painel do cliente (qualidade, limites da Meta).
- [ ] `pilot-check?phase=delivery` semanal (📄).
- [ ] Antes de abrir para mais empresas: fechar as pendências da Etapa 1.1 e retomar as Etapas 2.2, 3, 4 e 5.
