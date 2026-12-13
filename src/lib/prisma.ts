import { Prisma } from "@prisma/client";

import { noteBoardCardWrite } from "@/lib/board-card-writes";
import { prismaBase } from "@/lib/prisma-base";
import {
  assertUniqueWhereOrg,
  deepInjectOrgId,
  mergeWhere,
} from "@/lib/prisma-tenant-helpers";
import {
  NUMBERED_ORG_MODELS,
  rewriteNumericIdWhere,
} from "@/lib/public-id";
import {
  enterRequestContext,
  getRequestContext,
  type RequestContext,
} from "@/lib/request-context";

/**
 * Cliente Prisma com extension de organization-scope aplicada.
 *
 * Isolamento multi-tenant — camada 1 (aplicacao):
 *   - READ/UPDATE/DELETE: mergeWhere preserva o where original e AND com
 *     organizationId da sessão (divergente → vazio, nunca substitui).
 *   - CREATE: injeta data.organizationId; divergente lança TenantIsolationError
 *   - UPDATE/updateMany: recusa organizationId divergente (não transfere org)
 *   - UPSERT: mergeWhere no where + inject/assert nos ramos create/update
 *
 * Comportamento conforme o RequestContext atual:
 *   a) Contexto com super-admin=true  -> bypass total (sem injection)
 *   b) Contexto com organizationId    -> injecao normal
 *   c) Sem contexto                   -> THROW — protege contra leak.
 *
 * Models que NAO recebem injection (listados como "global"):
 *   - Organization, User, SystemSetting, MetaPricingDailyMetric
 *   (User fica de fora pra nao quebrar login/jwt — paginas de /settings/team
 *    filtram por organizationId manualmente no where.)
 *
 * Se alguma rota precisa cruzar orgs (ex.: webhook que ainda nao resolveu
 * canal, script de manutencao, seed), importe `prismaBase` de
 * @/lib/prisma-base.
 */

const SCOPED_MODELS = new Set<Prisma.ModelName>([
  "Contact",
  "Company",
  "ContactPhoneChange",
  "Tag",
  "CustomField",
  "ContactCustomFieldValue",
  "DealCustomFieldValue",
  "DealCardExtensionValue",
  "ProductCustomFieldValue",
  "Pipeline",
  "Stage",
  "Deal",
  "DealProduct",
  "DealEvent",
  "DealStageDailySnapshot",
  "ActivityEvent",
  "Product",
  "ProductMetaLink",
  // Produtos multi-tipo (ledger + ofertas + unidades). Todos tenant-scoped.
  "OrgUnit",
  "ProductOffer",
  "InventoryPool",
  "InventoryMovement",
  "ProductShipping",
  "ProductPlan",
  "CourseConfig",
  "CourseClass",
  "JobOpening",
  "ProductStakeholder",
  "ProductCoupon",
  "ProductPriceChange",
  // Catálogo por capacidades (PRD catalogo-capacidades). Todos tenant-scoped.
  "Catalog",
  "CatalogCapability",
  "ProductCapability",
  "CapacitySlot",
  "ShippingRange",
  "StakeholderRule",
  "DealLink",
  // AgentPermission tem organizationId; findMany/raw SQL só por userId vazava
  // a flag canConfigureFieldVisibility entre tenants (Fase 1).
  "AgentPermission",
  // Cotas de desconto (PRD Cotas — Fase 1). Todos tenant-scoped.
  "DiscountCategory",
  "DiscountQuota",
  "ProductMessageTemplate",
  "QuotaConsumptionPolicy",
  // Agenda de envios automáticos do agente v2 (o worker usa prismaBase).
  "AIV2ScheduledSend",
  "DealQuota",
  // Empresas vinculadas ao negócio.
  "DealCompany",
  "QuotaMovement",
  "Activity",
  "ActivityComment",
  "ActivityCommentRevision",
  "ActivityAlertState",
  "Note",
  "KeepNote",
  "KeepCategory",
  "KeepAttachment",
  "KeepImport",
  "Conversation",
  "Message",
  "SupportTicket",
  "SupportTicketMessage",
  "TeamChatRoom",
  "TeamChatMember",
  "TeamChatMessage",
  "TeamChatNote",
  "DemandBoard",
  "DemandStage",
  "DemandItem",
  "DemandItemAssignee",
  "DemandComment",
  "DemandVote",
  "DemandEvent",
  "WhatsappCallEvent",
  // Telefonia SIP / CDR / webhook de provedor — organizationId NOT NULL.
  // Sem o set, findMany/get-by-id vazava Call/SipExtension/CallProviderConfig
  // entre tenants (auditoria Fase 1).
  "Call",
  "CallEvent",
  "SipExtension",
  "CallProviderConfig",
  "ScheduledWhatsappCall",
  "ScheduledMessage",
  "Automation",
  "AutomationStep",
  "AutomationLog",
  "AutomationContext",
  "Channel",
  "BaileysAuthKey",
  "WhatsAppGroup",
  "WhatsAppGroupMember",
  "WhatsAppGroupMessage",
  // Sessão do visitante do widget de webchat (docs/decisoes/webchat-widget.md).
  "WebchatSession",
  // Webchat v2 (contexto vivo, timeline, idempotência S2S, ref da conversa).
  "WebchatLiveContext",
  "WebchatEvent",
  "WebchatIngressKey",
  "WebchatConversationRef",
  "QuickReply",
  "MessageTemplate",
  "WhatsAppTemplateConfig",
  // Flow: só a definição tem organizationId; screens/campos/mappings
  // ligam-se por flowId — não entram em SCOPED_MODELS (evita inject inválido).
  "WhatsappFlowDefinition",
  "DistributionRule",
  "DistributionMember",
  "DistributionResponsible",
  "DistributionLog",
  "DistributionPending",
  "DistributionLeadsPending",
  "DistributionLeadsDepartmentRule",
  "DistributionLeadsEligibilityOverride",
  // Department / DepartmentMember — SEM isso, findMany() vazava depts de
  // outras orgs (ex.: handoff IA resolvia "Atendimento" da EduIT dentro
  // da Cruzeiro EaD e gravava departmentId cross-tenant).
  "Department",
  "DepartmentMember",
  "Segment",
  "Campaign",
  "CampaignRecipient",
  "LossReason",
  "PipelineLossReason",
  "Tabulation",
  "ApiToken",
  "IntegrationWebhook",
  "MobileLayoutConfig",
  "UserDashboardLayout",
  "WebPushSubscription",
  "AgentSchedule",
  "AgentStatus",
  "AgentPresenceLog",
  "SystemUsageSession",
  "SystemActivitySession",
  "AIAgentConfig",
  "AIAgentConfigAudit",
  "AIAgentKnowledgeDoc",
  "AIAgentKnowledgeChunk",
  "AIAgentRun",
  "AIAgentMessage",
  // Turn Manager (Fase 1). Entra aqui pelo mesmo motivo de BulkOperation:
  // `organizationId` eh NOT NULL e os callsites de ingest (turn-manager)
  // confiam na extension pra injetar no create; sem isso o create falha.
  // E findFirst do turno aberto sem filtro de org acharia turno de OUTRO
  // tenant (o `conversationId` eh cuid, mas o where do sweeper por status
  // eh cross-conversa — leak real). O sweeper roda cross-org e por isso
  // usa `prismaBase` com organizationId explicito, igual aos workers.
  "ConversationTurn",
  "OrganizationInvite",
  "EmailAccount",
  "Email",
  "EmailCustomFolder",
  "EmailRule",
  // Relay SMTP por org (smarthost de saída) — 1:1 com Organization.
  "SmtpRelayConfig",
  // Authz Foundation (Fase 1) — esses 3 modelos sao tenant-scoped.
  // Sem isso, prisma.role.findMany() leakaria roles de OUTROS tenants
  // pra um Admin tentando listar permissoes da propria org.
  "Role",
  "UserRoleAssignment",
  "OrganizationSetting",
  "OrganizationWidget",
  "SavedFilter",
  // BulkOperation tem organizationId NOT NULL no schema. Sem entrar
  // aqui:
  //   - prisma.bulkOperation.create() falha porque organizationId
  //     nao eh injetado e o Prisma rejeita o data (callsites em
  //     /api/deals/bulk e /api/deals/bulk/custom-fields confiam na
  //     extension pra inject — nao passam organizationId no payload).
  //   - prisma.bulkOperation.findUnique({ where: { id } }) em
  //     /api/bulk-operations/[id] retornaria operations de QUALQUER
  //     org (data leak cross-tenant) porque o where nao receberia
  //     o filtro automatico de organizationId.
  // Worker (leads-worker + jobs/leads/*) usa prismaBase e ja escopa
  // manualmente — esses callsites nao mudam.
  "BulkOperation",
  // Favoritos de mensagem por agente (marcador pessoal, tipo "salvos" do
  // WhatsApp). organizationId NOT NULL — mesma razao do BulkOperation
  // acima: sem entrar aqui, create() falha (nao injeta) e findMany()
  // leakaria favoritos de outra org.
  "FavoriteMessage",
  // Favoritos + contador de uso dos atalhos "/" por agente. organizationId
  // NOT NULL — mesma razao do FavoriteMessage: sem entrar aqui create() nao
  // injeta org e findMany() leakaria preferencias de outra org.
  "AgentMessageShortcut",
  "KeepCategory",
  "KeepNote",
  "KeepAttachment",
  "KeepImport",
  // Etapa 1 / B5: itens de trabalho do chat de equipe (checklist, reunião).
  // Antes fora do set: `getWorkItem` buscava só por `id`, e item sem sala
  // de outra org era lido por quem soubesse o id.
  "TeamChatWorkItem",
  "TeamChatWorkItemEntry",
  "TeamChatWorkItemEntryRevision",
  // Etapa 1.1: histórico e estatística da distribuição de leads listavam as
  // atribuições de TODAS as orgs (where só por data/usuário). Todos os
  // chamadores já rodam com org no contexto (rotas e engine).
  "DistributionLeadsParticipant",
  "DistributionLeadsSlot",
  "DistributionLeadsAssignment",
  "DistributionLeadsExecution",
]);

type AnyArgs = Record<string, unknown>;

/**
 * Implementacao das helpers (mergeWhere, mergeData, deepInjectOrgId)
 * vive em @/lib/prisma-tenant-helpers — ficou separado pra ser
 * testavel sem precisar de DB rodando. Importadas no topo do arquivo.
 *
 * Doc do deepInjectOrgId: injeta `organizationId` recursivamente em
 * nested writes (`create`, `createMany.data`, `connectOrCreate.create`,
 * `upsert.create/update`, `update.data`). `connectOrCreate.where` passa
 * por mergeWhere. NAO reescreve `connect`/`disconnect`/`set`/`delete` by id
 * (risco residual: FK cross-org; validar IDs nos fluxos da Fase 1).
 * Se alguma relation apontar pra um model nao-scoped (ex.: User), o Prisma
 * rejeita com "Unknown arg organizationId" — nesse caso o caller deve
 * usar `prismaBase`.
 *
 * Bug-history: a versao "checked input" (`organization: { connect }`)
 * quebrava callsites com FKs escalares (`conversationId`, `contactId`,
 * etc) misturadas. Resolvido voltando pra `organizationId` escalar
 * (unchecked input) — convencao do projeto.
 */

const globalForPrisma = globalThis as unknown as {
  prismaScoped: ReturnType<typeof extend> | undefined;
};

/**
 * Fallback: resolve o ctx diretamente do cookie da request atual quando
 * o handler nao envolveu explicitamente em withOrgContext. Necessario
 * porque `AsyncLocalStorage.enterWith` chamado em `auth()` / helpers so
 * propaga pra DESCENDENTES do frame do wrapper, nao pro caller — e
 * refatorar ~130 route handlers pra usar runWithContext explicito nao eh
 * viavel no escopo atual.
 *
 * Funciona so em request scope do Next.js (next/headers so responde la).
 * Em worker/webhook/cron, retorna null — esses fluxos ja usam
 * `withSystemContext` / `withWebhookContext` / prismaBase.
 *
 * Decode usa a mesma chave que o NextAuth (AUTH_SECRET / NEXTAUTH_SECRET)
 * e o nome-padrao dos cookies do next-auth v5 (authjs.session-token,
 * com prefixo __Secure- quando o cookie foi emitido via HTTPS).
 */
async function resolveCtxFromNextCookie(): Promise<RequestContext | null> {
  try {
    const headersMod = (await import("next/headers")) as {
      cookies: () => Promise<{ get: (n: string) => { value: string } | undefined }>;
    };
    const cookieStore = await headersMod.cookies();

    // Guard: fora de request scope o cookieStore pode ser um objeto
    // inválido sem o método .get (causa "e.get is not a function").
    if (!cookieStore || typeof cookieStore.get !== "function") {
      return null;
    }

    const secureName = "__Secure-authjs.session-token";
    const insecureName = "authjs.session-token";
    const raw =
      cookieStore.get(secureName)?.value ??
      cookieStore.get(insecureName)?.value;
    if (!raw) return null;

    const secret =
      process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET ?? "";
    if (!secret) return null;

    const jwtMod = (await import("@auth/core/jwt")) as {
      decode: (p: {
        token: string;
        secret: string;
        salt: string;
      }) => Promise<Record<string, unknown> | null>;
    };
    // o NextAuth v5 usa o nome do cookie como salt pra derivar a chave
    const cookieName =
      cookieStore.get(secureName)?.value ? secureName : insecureName;
    const decoded = await jwtMod.decode({
      token: raw,
      secret,
      salt: cookieName,
    });
    if (!decoded || typeof decoded.id !== "string") return null;

    return {
      organizationId:
        (decoded.organizationId as string | null | undefined) ?? null,
      userId: decoded.id,
      isSuperAdmin: Boolean(decoded.isSuperAdmin),
    };
  } catch {
    // fora de request scope (worker, cron, etc) ou cookie invalido
    return null;
  }
}

/** Tabela do contador — ver model `OrgNumberCounter` no schema. */
const NUMBER_COUNTER_TABLE = "org_number_counters";

type NumberedTableMeta = {
  table: string;
  orgColumn: string;
  numberColumn: string;
};

const numberedTableMetaCache = new Map<Prisma.ModelName, NumberedTableMeta>();

/**
 * Identificador para interpolação via `Prisma.raw`. Os nomes só vêm do DMMF
 * (nunca de input), mas validamos de todo jeito: `Prisma.raw` não escapa
 * nada, então um nome inesperado aqui viraria injeção de SQL.
 */
function quoteIdentifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(
      `[prisma] identificador rejeitado para SQL cru: ${JSON.stringify(name)}`,
    );
  }
  return `"${name}"`;
}

/**
 * Resolve nome real de tabela/colunas no banco a partir dos metadados do
 * client. Model name != table name: quase todo model usa `@@map`
 * (`Conversation` -> `conversations`, `CustomField` -> `custom_fields`).
 * Lança se o model não existir ou não tiver as colunas esperadas — melhor
 * estourar no primeiro create do que montar SQL contra tabela errada.
 */
function numberedTableMeta(model: Prisma.ModelName): NumberedTableMeta {
  const cached = numberedTableMetaCache.get(model);
  if (cached) return cached;

  const dm = Prisma.dmmf.datamodel.models.find((m) => m.name === model);
  if (!dm) {
    throw new Error(`[prisma] model ${model} nao encontrado no DMMF.`);
  }
  const org = dm.fields.find((f) => f.name === "organizationId");
  const num = dm.fields.find((f) => f.name === "number");
  if (!org || !num) {
    throw new Error(
      `[prisma] model ${model} esta em NUMBERED_ORG_MODELS mas nao tem ` +
        `os campos organizationId + number.`,
    );
  }

  const meta: NumberedTableMeta = {
    table: dm.dbName ?? dm.name,
    orgColumn: org.dbName ?? org.name,
    numberColumn: num.dbName ?? num.name,
  };
  numberedTableMetaCache.set(model, meta);
  return meta;
}

/**
 * Reserva `count` números sequenciais para (model, org) e devolve o
 * primeiro da faixa.
 *
 * Por que não é mais `MAX(number) + 1` (stress test staging, 23/08):
 *   - custo: a extension de scope traduz `aggregate({_max})` para
 *     `SELECT MAX(number) FROM (SELECT number FROM t WHERE org=$1 OFFSET $2)`.
 *     O `OFFSET` mata o Index Only Scan Backward — 344ms lendo 78k linhas
 *     contra 0,3ms na forma direta. Eram 27k chamadas/180s.
 *   - corrida: ler o MAX e inserir são statements distintos, então N workers
 *     concorrentes leem o mesmo número. Deu 27k P2002 em
 *     `(organizationId, number)` numa janela de 180s.
 *
 * A alocação virou UM statement. `ON CONFLICT DO UPDATE` serializa no row
 * lock do contador (granularidade org+model: orgs e models distintos não se
 * bloqueiam), então duas chamadas concorrentes nunca recebem a mesma faixa.
 *
 * Advisory lock foi descartado de propósito: `pg_advisory_xact_lock` só
 * solta no fim da transaction, e aqui a leitura roda em `prismaBase` (fora
 * da transaction do caller, que a extension nem consegue alcançar — o
 * callback `query()` do `$allOperations` já está preso ao client de origem).
 * O lock seria liberado antes do INSERT e não protegeria nada. Com o
 * contador a atomicidade é do statement, então não depende de transaction.
 *
 * `GREATEST(lastNumber, MAX(number))` é rede de segurança: se alguém inserir
 * `number` por fora do contador (seed, SQL manual, backfill), o contador se
 * realinha em vez de reemitir número já usado. O `MAX` aqui é a forma rápida
 * (sem OFFSET), então custa ~0,3ms.
 *
 * Efeito colateral aceito: a faixa é consumida mesmo se o INSERT do caller
 * falhar depois (o contador não participa da transaction dele). Isso abre
 * buracos na numeração, o que já acontecia antes via retry. Numeração é
 * identificador público, não contagem.
 *
 * `floor`: número mínimo já "ocupado" que a faixa precisa pular. Usado pelo
 * `createMany` que mistura linhas com número manual e linhas automáticas —
 * as manuais ainda não estão na tabela, então o `MAX(number)` não as vê e a
 * faixa automática poderia cair em cima delas.
 */
export async function allocateOrgNumber(
  model: Prisma.ModelName,
  orgId: string,
  count = 1,
  floor = 0,
): Promise<number> {
  const { table, orgColumn, numberColumn } = numberedTableMeta(model);
  const n = Math.max(1, Math.trunc(count));
  const minFloor = Number.isFinite(floor) ? Math.max(0, Math.trunc(floor)) : 0;

  const counter = Prisma.raw(quoteIdentifier(NUMBER_COUNTER_TABLE));
  const rows = await prismaBase.$queryRaw<
    Array<{ next_number: bigint | number | string }>
  >`
    WITH atual AS (
      SELECT GREATEST(
               COALESCE(MAX(${Prisma.raw(quoteIdentifier(numberColumn))}), 0),
               ${minFloor}::int
             ) AS max_num
        FROM ${Prisma.raw(quoteIdentifier(table))}
       WHERE ${Prisma.raw(quoteIdentifier(orgColumn))} = ${orgId}
    )
    INSERT INTO ${counter} ("organizationId", "model", "lastNumber", "updatedAt")
    SELECT ${orgId}, ${model}, atual.max_num + ${n}::int, now() FROM atual
    ON CONFLICT ("organizationId", "model") DO UPDATE
       SET "lastNumber" =
             GREATEST(${counter}."lastNumber", excluded."lastNumber" - ${n}::int)
             + ${n}::int,
           "updatedAt" = now()
    RETURNING "lastNumber" - ${n}::int + 1 AS next_number
  `;

  const first = Number(rows[0]?.next_number ?? 0);
  if (!Number.isFinite(first) || first < 1) {
    throw new Error(
      `[prisma] allocateOrgNumber(${model}) nao retornou numero valido.`,
    );
  }
  return first;
}

function isNumberUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; meta?: { target?: string[] | string } };
  if (e.code !== "P2002") return false;
  const t = e.meta?.target;
  if (Array.isArray(t)) return t.some((x) => String(x).includes("number"));
  return typeof t === "string" && t.includes("number");
}

function extend(base: typeof prismaBase = prismaBase) {
  return base.$extends({
    name: "organization-scope",
    query: {
      $allModels: {
        async $allOperations({ args, query, operation, model }) {
          // Escrita que muda card do board: troca (adiada) o ETag dele.
          noteBoardCardWrite(model, operation, args);
          if (!SCOPED_MODELS.has(model as Prisma.ModelName)) {
            return query(args);
          }
          let ctx: RequestContext | undefined = getRequestContext();
          if (!ctx) {
            const resolved = await resolveCtxFromNextCookie();
            if (resolved) {
              enterRequestContext(resolved);
              ctx = resolved;
            }
          }
          if (!ctx) {
            throw new Error(
              `[prisma] ${model}.${operation} chamado fora de RequestContext. ` +
                `Envolva o handler em withOrgContext/withApiAuthContext/withWebhookContext, ` +
                `ou use prismaBase (@/lib/prisma-base) para cross-org.`,
            );
          }
          // super-admin:
          //   - sem organizationId no ctx → bypass total (ex.: painel
          //     /admin/organizations operando cross-org)
          //   - COM organizationId → continua injetando. Motivo: o
          //     admin@eduit.com eh super-admin mas tambem membro da
          //     org EduIT, e ao acessar a UI padrao do CRM (dashboard,
          //     pipelines, etc.) todas as writes precisam sair
          //     escopadas. Bypass nesse caso quebraria `pipeline.create`
          //     (org obrigatoria no schema).
          if (ctx.isSuperAdmin && !ctx.organizationId) {
            return query(args);
          }
          if (!ctx.organizationId) {
            throw new Error(
              `[prisma] ${model}.${operation} exige organizationId mas o contexto esta vazio.`,
            );
          }
          const orgId = ctx.organizationId;
          const a = (args ?? {}) as AnyArgs;

          const numbered = NUMBERED_ORG_MODELS.has(model as Prisma.ModelName);
          // true só quando o número foi gerado aqui. Número informado pelo
          // caller (manual) nunca é trocado no retry: a colisão sobe como
          // P2002 para o caller decidir (ex.: 409 em /api/companies).
          let autoNumbered = false;

          switch (operation) {
            case "findUnique":
            case "findUniqueOrThrow":
            case "findFirst":
            case "findFirstOrThrow":
            case "findMany":
            case "count":
            case "aggregate":
            case "groupBy":
            case "updateMany":
            case "deleteMany":
            case "update":
            case "delete": {
              if (
                numbered &&
                (operation === "findUnique" ||
                  operation === "findUniqueOrThrow" ||
                  operation === "findFirst" ||
                  operation === "findFirstOrThrow" ||
                  operation === "update" ||
                  operation === "delete")
              ) {
                a.where = rewriteNumericIdWhere(
                  a.where as Record<string, unknown> | undefined,
                  orgId,
                );
              }
              a.where = mergeWhere(a.where, orgId);
              if (
                (operation === "update" || operation === "updateMany") &&
                a.data
              ) {
                a.data = deepInjectOrgId(a.data, orgId) as Record<
                  string,
                  unknown
                >;
              }
              break;
            }
            case "create": {
              a.data = deepInjectOrgId(a.data, orgId) as Record<
                string,
                unknown
              >;
              if (
                numbered &&
                a.data &&
                typeof a.data === "object" &&
                (a.data as { number?: unknown }).number == null
              ) {
                (a.data as { number: number }).number =
                  await allocateOrgNumber(model as Prisma.ModelName, orgId);
                autoNumbered = true;
              }
              break;
            }
            case "createMany":
            case "createManyAndReturn": {
              const raw = a.data;
              const inject = (d: unknown) =>
                deepInjectOrgId(d, orgId) as Record<string, unknown>;
              if (Array.isArray(raw)) {
                a.data = raw.map(inject);
              } else if (raw && typeof raw === "object") {
                a.data = inject(raw);
              }
              if (numbered) {
                const rows = Array.isArray(a.data) ? a.data : [a.data];
                const missing = rows.filter(
                  (d) => d && typeof d === "object" && d.number == null,
                );
                if (missing.length > 0) {
                  // Números manuais do próprio lote ainda não estão na tabela:
                  // a faixa automática começa acima do maior deles.
                  let manualMax = 0;
                  for (const d of rows) {
                    const v = (d as { number?: unknown } | null)?.number;
                    if (typeof v === "number" && v > manualMax) manualMax = v;
                  }
                  // Reserva a faixa inteira num statement: pedir 1 número e
                  // incrementar em memória devolvia números já emitidos para
                  // outro createMany concorrente.
                  let n = await allocateOrgNumber(
                    model as Prisma.ModelName,
                    orgId,
                    missing.length,
                    manualMax,
                  );
                  for (const d of missing) {
                    d.number = n++;
                  }
                }
              }
              break;
            }
            case "upsert": {
              if (numbered) {
                a.where = rewriteNumericIdWhere(
                  a.where as Record<string, unknown> | undefined,
                  orgId,
                );
              }
              assertUniqueWhereOrg(a.where, orgId);
              a.where = mergeWhere(a.where, orgId);
              if (a.create) {
                a.create = deepInjectOrgId(a.create, orgId) as Record<
                  string,
                  unknown
                >;
                if (
                  numbered &&
                  (a.create as { number?: unknown }).number == null
                ) {
                  (a.create as { number: number }).number =
                    await allocateOrgNumber(model as Prisma.ModelName, orgId);
                  autoNumbered = true;
                }
              }
              if (a.update) {
                a.update = deepInjectOrgId(a.update, orgId) as Record<
                  string,
                  unknown
                >;
              }
              break;
            }
            default:
              // Operação não mapeada em model scoped NUNCA pode passar
              // sem filtro de tenant — falha ruidosa em vez de leak silencioso.
              throw new Error(
                `[prisma] operação "${operation}" não mapeada na extension de ` +
                  `organization-scope (model ${model}). Mapeie explicitamente ` +
                  `ou use prismaBase (@/lib/prisma-base).`,
              );
          }

          // Retry mantido como rede de segurança: `allocateOrgNumber` já é
          // atômico, mas ainda existem call sites que atribuem `number` por
          // conta própria (ex.: `withConversationNumberRetry`, número manual
          // de empresa) e podem colidir com a faixa emitida pelo contador.
          // Só o número que ESTA extension gerou é realocado; o informado pelo
          // caller nunca é substituído em silêncio.
          if (
            numbered &&
            (operation === "create" ||
              operation === "createMany" ||
              operation === "createManyAndReturn" ||
              operation === "upsert")
          ) {
            let lastErr: unknown;
            for (let attempt = 0; attempt < 5; attempt++) {
              try {
                return await query(a);
              } catch (err) {
                lastErr = err;
                if (!isNumberUniqueViolation(err)) throw err;
                if (!autoNumbered) throw err;
                if (operation === "create" && a.data) {
                  (a.data as { number: number }).number =
                    await allocateOrgNumber(model as Prisma.ModelName, orgId);
                } else if (operation === "upsert" && a.create) {
                  (a.create as { number: number }).number =
                    await allocateOrgNumber(model as Prisma.ModelName, orgId);
                } else {
                  throw err;
                }
              }
            }
            throw lastErr;
          }

          return query(a);
        },
      },
    },
  });
}

/**
 * Aplica a extension de organization-scope a qualquer base client.
 * Exportado pra ser reaproveitado em `lib/prisma-replica.ts` (PR 5.2)
 * sem duplicar logica.
 */
export const applyOrgScope = extend;

export const prisma = globalForPrisma.prismaScoped ?? extend();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prismaScoped = prisma;
}

export type ScopedPrisma = typeof prisma;

// NOTA: `prismaReplica` (PR 5.2) NAO eh re-exportado aqui de proposito.
// Re-export criava ciclo `prisma.ts <-> prisma-replica.ts` que, depois
// que o PrismaClient passou a ser tratado como async module pelo
// webpack (chunk 2144 minificado), virava TDZ em "Collecting page
// data" do `next build`:
//   ReferenceError: Cannot access 'o' before initialization
//     at Object.zR (.next/server/chunks/2144.js:1:2302)
// Quem precisa do replica importa diretamente de `@/lib/prisma-replica`
// — o unico caller real eh `lib/analytics.ts::analyticsClient()`.

/**
 * Tipo do cliente dentro de prisma.$transaction((tx) => ...).
 * Por causa do extension, o `tx` nao e mais um Prisma.TransactionClient
 * puro, e sim a versao extendida sem os metodos terminadores. Quem
 * recebe um `tx` em assinatura de funcao deve usar `ScopedTx` em vez
 * de `Prisma.TransactionClient` para evitar TS2345 no callsite.
 */
export type ScopedTx = Omit<
  ScopedPrisma,
  "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;
