/**
 * Registro versionado das tabelas com dado de contato (E0.5a).
 *
 * Uma entrada por tabela que guarda dado de um contato (titular externo):
 * as que têm coluna de contato ou de conversa, as que guardam corpo,
 * telefone ou identificador externo sem essa coluna, e as tabelas de backup
 * do banco de produção. Para cada uma: classe do dado, caminho de exclusão
 * (o que `deleteContact` faz hoje com ela), prazo de retenção e situação.
 *
 * Este arquivo NÃO apaga nada e não muda a exclusão. Ele é a fonte de:
 *  - `contact-data-registry.test.ts` (CI): falha se o `schema.prisma`
 *    ganhar tabela com coluna de contato/conversa, ou com coluna de
 *    telefone/e-mail/documento/corpo, fora deste registro;
 *  - `contact-deletion.integration.test.ts` (Postgres local): compara o
 *    catálogo real com o registro e roda a exclusão atual sobre um contato
 *    sintético, tabela por tabela, antes e depois;
 *  - `retention-backlog.ts`: contagem diária de linhas além do prazo.
 *  - `scripts/privacy-inventory.ts`: relatório do catálogo de produção.
 *
 * Fonte das colunas e FKs: catálogo de produção (`pg_constraint`,
 * `pg_attribute`) lido em 30/11/2026 por `service=crm_leitura`, e
 * `prisma/schema.prisma`. Prazos marcados `provisorio` dependem do
 * controlador (decisão M-3); até lá só são contados.
 */

/** Ação da FK no banco para a coluna de contato/conversa. */
export type FkAction = "cascade" | "set_null" | "restrict" | "sem_fk";

/** Origem da tabela. */
export type TableOrigin =
  /** Model do `schema.prisma`. */
  | "prisma"
  /** Criada por `CREATE TABLE IF NOT EXISTS` em tempo de execução. */
  | "ddl_em_execucao"
  /** Criada por `migration.sql`, sem model no `schema.prisma`. */
  | "migracao"
  /** Existe só em produção, criada à mão (cópia, restauração, backup). */
  | "manual_producao";

export type RegistryCategory =
  /** Coluna de contato/conversa com FK no banco. */
  | "com_fk"
  /** Coluna de contato/conversa sem FK no banco. */
  | "sem_fk"
  /** Dado de contato (corpo, telefone, id externo) sem coluna de contato/conversa. */
  | "pii_sem_chave"
  /** Cópia manual em produção. */
  | "backup"
  /** A própria tabela de contatos. */
  | "raiz";

export type DataClass =
  /** Nome, telefone, e-mail, documento. */
  | "identificacao"
  /** Texto de mensagem, transcrição, corpo bruto de webhook, payload. */
  | "conteudo"
  /** Referência e estado operacional (ids, status, datas), sem texto livre. */
  | "operacional";

/** O que a exclusão do contato (`deleteContact`, `services/contacts.ts`) faz hoje. */
export type DeletionPath =
  /** Cai pela FK em cascata (do contato ou da conversa). */
  | "cascata"
  /** FK `SET NULL`: a linha fica, sem a referência. */
  | "anula_referencia"
  /** `deleteContact` apaga explicitamente. */
  | "apaga_no_delete_contact"
  /** `deleteContact` anula a referência explicitamente. */
  | "anula_no_delete_contact"
  /** A exclusão não alcança: a linha fica com o id do contato/conversa. */
  | "nao_alcanca"
  /** Não há chave: a exclusão por contato nunca acha a linha. */
  | "sem_chave";

export type Retention = {
  /** Coluna de data usada no corte. */
  column: string;
  days: number;
  /**
   * `declarado`: já é alvo de `retentionTargets()` (pode apagar pelo cron).
   * `provisorio`: só contagem, até a decisão do controlador.
   */
  status: "declarado" | "provisorio";
  /** Condição extra, SQL constante (ex.: só eventos processados). */
  onlyWhere?: string;
};

export type RegistryEntry = {
  table: string;
  origin: TableOrigin;
  category: RegistryCategory;
  /** Colunas de contato/conversa e a ação da FK no banco. */
  keys: Record<string, FkAction>;
  dataClass: DataClass;
  deletion: DeletionPath;
  retention: Retention | null;
  /**
   * `pii_sem_chave`: colunas onde fica o dado do contato (telefone, texto,
   * payload). O teste sintético grava o telefone do contato sintético nelas
   * e confere que a exclusão por contato não o alcança.
   */
  contactColumns?: readonly string[];
  note?: string;
};

/** Prazo provisório para dados de IA e operacionais: igual ao de `ai_agent_runs`. */
const PROVISORIO_DIAS = 120;
const prov = (column: string): Retention => ({ column, days: PROVISORIO_DIAS, status: "provisorio" });

export const CONTACT_DATA_REGISTRY: readonly RegistryEntry[] = [
  // ── Raiz ─────────────────────────────────────────────────────────────
  {
    table: "contacts",
    origin: "prisma",
    category: "raiz",
    keys: {},
    dataClass: "identificacao",
    deletion: "apaga_no_delete_contact",
    retention: null,
  },

  // ── Com FK: cascata pelo contato ou pela conversa ────────────────────
  ...(
    [
      ["activity_events", { contactId: "cascade", conversationId: "cascade" }, "operacional", "Particionada; FK no pai."],
      ["ai_simple_conversation_states", { conversationId: "cascade" }, "conteudo", "FK declarada no schema (E0.11) e na migração."],
      ["ai_simple_turn_logs", { conversationId: "cascade" }, "conteudo", "FK declarada no schema (E0.11) e na migração. Texto (inboundText, prompt, reply, llmOutput) anulável por tempo, DESLIGADO: DB_RETENTION_AI_TURN_TEXT_DAYS (docs/decisoes/retencao-texto-turnos.md). A linha segue o prazo provisório."],
      ["automation_contexts", { contactId: "cascade" }, "operacional"],
      ["campaign_recipients", { contactId: "cascade" }, "operacional"],
      ["contact_custom_field_values", { contactId: "cascade" }, "identificacao"],
      ["contact_phone_changes", { contactId: "cascade" }, "identificacao"],
      ["messages", { conversationId: "cascade" }, "conteudo", "deleteContact também apaga explicitamente."],
      ["pinned_messages", { conversationId: "cascade" }, "operacional"],
      ["product_stakeholders", { contactId: "cascade" }, "operacional"],
      ["scheduled_messages", { conversationId: "cascade" }, "conteudo"],
      ["scheduled_whatsapp_calls", { contactId: "cascade", conversationId: "cascade" }, "operacional"],
      ["tags_on_contacts", { contactId: "cascade" }, "operacional"],
      ["webchat_conversation_refs", { conversationId: "cascade" }, "operacional"],
      ["webchat_events", { contactId: "cascade" }, "operacional"],
      ["webchat_live_contexts", { contactId: "cascade" }, "operacional"],
      ["webchat_sessions", { contactId: "cascade" }, "operacional"],
    ] as const
  ).map(
    ([table, keys, dataClass, note]): RegistryEntry => ({
      table,
      origin: "prisma",
      category: "com_fk",
      keys: { ...keys },
      dataClass,
      deletion: "cascata",
      // Log de turno e estado de IA: prazo provisório, só contagem (contra-auditoria P0-2 b).
      retention:
        table === "ai_simple_turn_logs" ? prov("createdAt") : table === "ai_simple_conversation_states" ? prov("updatedAt") : null,
      ...(note ? { note } : {}),
    }),
  ),
  {
    table: "conversation_coverage_episodes",
    origin: "prisma",
    category: "com_fk",
    keys: { conversationId: "cascade" },
    dataClass: "operacional",
    deletion: "cascata",
    retention: { column: "createdAt", days: 120, status: "declarado" },
    note: "Cobertura de espera humana (sombra): só ids, contadores e códigos; nunca texto de cliente. Retenção padrão de 120 dias, configurável por DB_RETENTION_COVERAGE_EPISODES_DAYS.",
  },
  {
    table: "conversation_csat",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "cascade", conversationId: "cascade" },
    dataClass: "operacional",
    deletion: "cascata",
    retention: { column: "createdAt", days: 400, status: "declarado" },
    note: "Pesquisa de satisfação (CSAT): só ids, códigos, nota 1 a 5 e horários; nunca texto de cliente. Retenção padrão de 400 dias, configurável por DB_RETENTION_CSAT_DAYS.",
  },
  {
    table: "contact_proactive_optouts",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "cascade", conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "cascata",
    retention: null,
    note: "Pedido de não receber mensagens proativas: só ids, códigos e datas; nunca texto de cliente. Registro legal, sem retenção automática. A fusão de contatos leva o registro para o contato que fica.",
  },
  {
    table: "automation_session_expiry_claims",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "cascade", conversationId: "set_null" },
    dataClass: "operacional",
    deletion: "cascata",
    retention: null,
  },

  // ── Com FK: a linha fica ou é tratada à mão ──────────────────────────
  {
    table: "conversations",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "restrict" },
    dataClass: "conteudo",
    deletion: "apaga_no_delete_contact",
    retention: null,
    note: "RESTRICT: por isso deleteContact apaga mensagens e conversas antes do contato.",
  },
  {
    table: "activities",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "set_null" },
    dataClass: "conteudo",
    deletion: "apaga_no_delete_contact",
    retention: null,
  },
  {
    table: "notes",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "set_null" },
    dataClass: "conteudo",
    deletion: "apaga_no_delete_contact",
    retention: null,
  },
  {
    table: "deals",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "set_null" },
    dataClass: "identificacao",
    deletion: "anula_no_delete_contact",
    retention: null,
    note: "O negócio fica; título e campos personalizados podem conter nome do contato.",
  },
  {
    table: "deal_conversation_outcomes",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "cascade", conversationId: "set_null" },
    dataClass: "operacional",
    deletion: "cascata",
    retention: { column: "createdAt", days: 730, status: "declarado" },
    note: "Desfecho do negócio ligado à conversa: só ids, códigos, contadores e horários; nunca texto de cliente; a origem do contato (Contact.source) não é gravada, por poder conter nome. Retenção padrão de 730 dias, configurável por DB_RETENTION_DEAL_OUTCOMES_DAYS.",
  },
  {
    table: "whatsapp_call_events",
    origin: "prisma",
    category: "com_fk",
    keys: { contactId: "set_null", conversationId: "set_null" },
    dataClass: "operacional",
    deletion: "anula_no_delete_contact",
    retention: null,
  },
  {
    table: "emails",
    origin: "prisma",
    category: "com_fk",
    keys: { contact_id: "set_null" },
    dataClass: "conteudo",
    deletion: "anula_referencia",
    retention: null,
    note: "O e-mail fica com corpo e endereços, sem o vínculo.",
  },
  {
    table: "calls",
    origin: "prisma",
    category: "com_fk",
    keys: { contact_id: "set_null" },
    dataClass: "operacional",
    deletion: "anula_referencia",
    retention: null,
    note: "A ligação fica com o número, sem o vínculo.",
  },
  {
    table: "contracts",
    origin: "migracao",
    category: "com_fk",
    keys: { contact_id: "set_null" },
    dataClass: "identificacao",
    deletion: "anula_referencia",
    retention: null,
    note: "Sem model no schema.prisma; criada por 20260607134036_add_catalog_module.",
  },

  // ── Sem FK: a exclusão não alcança (exceto automation_logs) ──────────
  {
    table: "ai_agent_runs",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "conteudo",
    deletion: "nao_alcanca",
    retention: { column: "createdAt", days: 120, status: "declarado" },
    note: "ai_agent_messages cai em cascata com o run.",
  },
  {
    table: "ai_inbound_skips",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "nao_alcanca",
    retention: { column: "createdAt", days: 90, status: "declarado" },
    note: "Só códigos e ids; nunca texto de cliente.",
  },
  {
    table: "ai_agent_survey_responses",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk" },
    dataClass: "conteudo",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
  },
  {
    table: "ai_simple_replay_items",
    origin: "ddl_em_execucao",
    category: "sem_fk",
    keys: { conversationId: "sem_fk" },
    dataClass: "conteudo",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
    note: "replay.ts ensureReplaySchema.",
  },
  {
    table: "ai_simple_voice_usage",
    origin: "ddl_em_execucao",
    category: "sem_fk",
    keys: { conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
    note: "voice.ts ensureUsageTable.",
  },
  {
    table: "ai_v2_listen_samples",
    origin: "ddl_em_execucao",
    category: "sem_fk",
    keys: { conversationId: "sem_fk" },
    dataClass: "conteudo",
    deletion: "nao_alcanca",
    retention: prov("updatedAt"),
    note: "listen.ts ensureListenSchema.",
  },
  {
    table: "ai_v2_pending_interactives",
    origin: "prisma",
    category: "sem_fk",
    keys: { conversationId: "sem_fk" },
    dataClass: "conteudo",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
  },
  {
    table: "ai_v2_scheduled_sends",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "conteudo",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
    note: "Envio pendente de contato apagado continua na agenda.",
  },
  {
    table: "automation_logs",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk" },
    dataClass: "conteudo",
    deletion: "apaga_no_delete_contact",
    retention: { column: "executedAt", days: 120, status: "declarado" },
    note: "Sem FK, mas deleteContact apaga (contacts.ts:1514).",
  },
  {
    table: "conversation_turns",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
  },
  {
    table: "distribution_leads_assignments",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
  },
  {
    table: "distribution_leads_pending",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
  },
  {
    table: "distribution_logs",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "nao_alcanca",
    retention: { column: "createdAt", days: 120, status: "declarado" },
  },
  {
    table: "distribution_pending",
    origin: "prisma",
    category: "sem_fk",
    keys: { contactId: "sem_fk", conversationId: "sem_fk" },
    dataClass: "operacional",
    deletion: "nao_alcanca",
    retention: prov("createdAt"),
  },

  // ── Dado de contato sem coluna de contato/conversa ───────────────────
  {
    table: "meta_webhook_events",
    origin: "prisma",
    category: "pii_sem_chave",
    keys: {},
    dataClass: "conteudo",
    deletion: "sem_chave",
    retention: { column: "receivedAt", days: 30, status: "declarado", onlyWhere: `"processed" = true` },
    contactColumns: ["fromPhone", "rawBody"],
    note: "Corpo bruto do webhook, telefone, wamid. Único alvo do expurgo diário.",
  },
  ...(
    [
      ["whatsapp_group_messages", "conteudo", "createdAt", ["fromPhone", "text"], "Mensagens de grupo (WhatsApp QR): texto, telefone, id externo."],
      ["whatsapp_group_members", "identificacao", "updatedAt", ["phone"], "Telefone e nome de participantes de grupo."],
      ["whatsapp_groups", "conteudo", "updatedAt", ["lastMessagePreview", "ownerJid"], "Prévia da última mensagem e jid do dono."],
      ["call_events", "conteudo", "received_at", ["raw_payload"], "Payload bruto do provedor de telefonia."],
      ["activity_outbox", "conteudo", "createdAt", ["payload"], "Payload do evento antes da projeção."],
      ["bulk_operations", "conteudo", "createdAt", ["payload"], "Payload de operação em lote (pode listar contatos)."],
      ["ai_v2_listen_proposals", "conteudo", "createdAt", ["evidence", "summary"], "Evidência e resumo derivados de conversas (ddl em listen.ts)."],
      ["ai_simple_media_texts", "conteudo", "createdAt", ["text"], "Transcrição de mídia por messageId, sem FK (ddl em media-understanding.ts)."],
      ["ai_agent_messages", "conteudo", "createdAt", ["content"], "Trace de IA; cai com ai_agent_runs, que a exclusão não alcança."],
      ["team_chat_message_forwards", "conteudo", "createdAt", ["excerpt"], "Trecho (excerpt) de mensagem encaminhada ao chat interno."],
      ["team_chat_message_anchors", "operacional", "createdAt", ["anchorId"], "anchorType/anchorId: ponteiro genérico, sem FK, para conversa/contato."],
      ["distribution_leads_executions", "operacional", "createdAt", ["result"], "Resultado da distribuição por contexto de automação."],
      ["student_academic_records", "identificacao", "created_at", ["phone", "cpf", "email"], "CPF, nome, e-mail, telefone, nascimento; vínculo por telefone/CPF, não por id. Prazo provisório só para contagem: guarda acadêmica pode exigir prazo maior (decisão do controlador)."],
    ] as const
  ).map(
    ([table, dataClass, column, contactColumns, note]): RegistryEntry => ({
      table,
      origin: ["ai_v2_listen_proposals", "ai_simple_media_texts"].includes(table) ? "ddl_em_execucao" : "prisma",
      category: "pii_sem_chave",
      keys: {},
      dataClass,
      deletion: "sem_chave",
      retention: prov(column),
      contactColumns,
      note,
    }),
  ),

  // ── Backups manuais em produção (destino: E2.6, decisão do dono) ─────
  ...(
    [
      ["_bkp_dbcrm_deals", { contactId: "sem_fk" }, "identificacao", "Cópia de negócios com contactId, título e valor."],
      ["_restore_inbox_20260821", { contact_id: "sem_fk", conversation_id: "sem_fk" }, "operacional", "Restauração do inbox de 21/08."],
      ["_bak_dnawork_checkpoint_20260925", {}, "operacional", "Checkpoint de negócios (motivo de perda em texto livre)."],
      ["_bkp_closedat_20261010", {}, "operacional", "Só ids."],
      ["_bkp_deals_terminal_20261010", {}, "operacional", "Status e motivo de perda por negócio."],
      ["_bkp_dbcrm_pipelines", {}, "operacional", "Configuração; sem dado de contato."],
      ["_bkp_dbcrm_roles", {}, "operacional", "Configuração; sem dado de contato."],
      ["_bkp_dbcrm_stages", {}, "operacional", "Configuração; sem dado de contato."],
      ["_bkp_dbcrm_user_role_assignments", {}, "operacional", "Usuários internos; sem dado de contato."],
      ["backup_ai_agent_configs_20261015_v74", {}, "conteudo", "Cópia de configuração de agentes (prompt pode citar exemplos)."],
    ] as const
  ).map(
    ([table, keys, dataClass, note]): RegistryEntry => ({
      table,
      // Única cópia criada por migração (20261008130000_deals_terminal_stage_status).
      origin: table === "_bkp_deals_terminal_20261010" ? "migracao" : "manual_producao",
      category: "backup",
      keys: { ...keys },
      dataClass,
      deletion: Object.keys(keys).length > 0 ? "nao_alcanca" : "sem_chave",
      retention: null,
      note,
    }),
  ),
];

/**
 * Tabelas que a busca por nome de coluna (telefone, e-mail, documento,
 * corpo, id externo) aponta, revisadas e fora do registro por não guardarem
 * dado de um contato. "Texto livre interno" pode citar um cliente digitado
 * pela equipe: fica fora do alcance por chave e vai para a E2.6.
 */
export const REVIEWED_WITHOUT_CONTACT_DATA: Readonly<Record<string, string>> = {
  activity_comment_revisions: "Texto livre interno (comentário de atividade).",
  activity_comments: "Texto livre interno (comentário de atividade).",
  ai_agent_configs: "Configuração do agente.",
  ai_agent_knowledge_chunks: "Base de conhecimento do agente.",
  ai_agent_knowledge_docs: "Base de conhecimento do agente.",
  audit_logs: "E-mail de usuário interno.",
  campaigns: "Configuração de campanha; texto do modelo.",
  channels: "Telefone do canal da organização.",
  companies: "Cliente B2B (pessoa jurídica): só telefone da empresa no catálogo. Se passar a guardar pessoa de contato, sai daqui (revisão pedida em 30/11).",
  data_requests: "Exportação de dados do usuário interno.",
  demand_comments: "Texto livre interno.",
  demand_events: "Texto livre interno.",
  email_accounts: "Conta de e-mail da organização.",
  favorite_messages: "messageId com FK em cascata para messages: cai com a mensagem; sem texto (confirmado no teste sintético).",
  email_rules: "Regra de e-mail da organização.",
  field_layout_configs: "Configuração de layout.",
  keep_notes: "Notas pessoais do usuário interno (texto livre).",
  login_attempts: "E-mail de usuário interno.",
  message_templates: "Modelo de mensagem.",
  meta_pricing_daily_metrics: "Telefone do canal da organização.",
  organization_invites: "E-mail de usuário convidado.",
  organizations: "Dados da organização.",
  partner_accounts: "Conta de parceiro.",
  product_message_templates: "Modelo de mensagem de produto.",
  quick_replies: "Resposta rápida.",
  support_ticket_messages: "Suporte da organização à plataforma.",
  team_chat_messages: "Texto livre interno (chat da equipe).",
  team_chat_notes: "Texto livre interno (chat da equipe).",
  team_chat_work_item_entries: "Texto livre interno (chat da equipe).",
  users: "Usuários internos.",
  whatsapp_template_configs: "Configuração de modelo.",
  widgets: "Configuração de widget.",
};

/** Colunas de contato ou conversa reconhecidas no catálogo. */
export const KEY_COLUMNS = ["contactId", "conversationId", "contact_id", "conversation_id"] as const;

/**
 * Busca por nome de coluna que aponta dado pessoal ou conteúdo. Mesmo
 * critério no teste do schema, no teste de catálogo e no script de produção.
 * Limite: texto pessoal dentro de JSON com nome neutro não aparece.
 */
export const SENSITIVE_COLUMN_RE =
  /(phone|telefone|msisdn|e_?mail|cpf|cnpj|document|birth|nascimento|external_?id|wamid|provider_?message|raw_?body|raw_?payload|^payload$|^body$|^content$|^text$|transcript|excerpt|headers)/i;

export function registryByTable(): Map<string, RegistryEntry> {
  return new Map(CONTACT_DATA_REGISTRY.map((e) => [e.table, e]));
}
