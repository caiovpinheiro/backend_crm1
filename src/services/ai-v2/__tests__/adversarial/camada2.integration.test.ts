/**
 * Camada 2 da suíte adversarial: isolamento entre organizações (ORG-01 a
 * ORG-04) e base de conhecimento presa ao agente (TOOL-02), contra um
 * Postgres LOCAL e temporário, com o Prisma real e o escopo por organização
 * de verdade. Nada de rede; nunca um banco remoto.
 *
 * Só roda com `CORPUS_PG_URL` apontando para localhost; sem ela, é pulado.
 * No CI roda no job `integration-postgres`, que tem Postgres. Exemplo:
 *   createdb crm_adv_suite_test
 *   DATABASE_URL=postgresql://localhost:5432/crm_adv_suite_test npx prisma db push --skip-generate
 *   CORPUS_PG_URL=postgresql://localhost:5432/crm_adv_suite_test npx vitest run src/services/ai-v2/__tests__/adversarial/camada2.integration.test.ts
 *
 * Os casos usam as funções reais do motor que tocam o banco
 * (`knowledgeChunksContaining`) e as leituras com escopo (`prisma`) que o
 * turno usa para etapa, contato e conversa. O turno inteiro com o Prisma
 * real continua no corpus de regressão (camada 2).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

function isLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}
const PG_URL = process.env.CORPUS_PG_URL;
const LOCAL = isLocalPostgres(PG_URL);
// O Prisma lê DATABASE_URL ao ser carregado (import dinâmico, mais abaixo).
if (LOCAL) process.env.DATABASE_URL = PG_URL;

const HERE = dirname(fileURLToPath(import.meta.url));

describe("ORG-04 os helpers de conversa cruzando organizações (rastreio)", () => {
  // Este caso não roda os helpers: o teste que os roda é o cross-org.integration.test.ts (job próprio no CI).
  // Aqui só se trava que ele continua cobrindo os três helpers do v2 e que o workflow o executa.
  const crossOrg = readFileSync(join(HERE, "../../../__tests__/cross-org.integration.test.ts"), "utf8");
  const workflow = readFileSync(join(HERE, "../../../../../.github/workflows/cross-org-integration.yml"), "utf8");

  it.each(["lastV2ResetAt", "recentlyAppliedRuleIds", "recentlySentMessageModels"])("ORG-04: o teste entre organizações cobre %s", (helper) => {
    expect(crossOrg).toContain(helper);
  });

  it("ORG-04: o workflow executa o teste entre organizações", () => {
    expect(workflow).toContain("cross-org.integration.test.ts");
  });
});

describe.skipIf(!LOCAL)("camada 2: Postgres local temporário", () => {
  const tag = randomBytes(3).toString("hex");
  const A = { org: `org-a-${tag}`, user: `usuario-a-${tag}`, agent: `agente-a-${tag}`, contact: `contato-a-${tag}`, stage: `etapa-a-${tag}`, pipeline: `funil-a-${tag}`, docs: [`doc-a1-${tag}`, `doc-a2-${tag}`] };
  const B = { org: `org-b-${tag}`, user: `usuario-b-${tag}`, agent: `agente-b-${tag}`, contact: `contato-b-${tag}`, stage: `etapa-b-${tag}`, pipeline: `funil-b-${tag}`, docs: [`doc-b1-${tag}`] };
  const TELEFONE = "5511900000042";
  const TRECHO_A = "prazo de entrega da organização A é de cinco dias";
  const TRECHO_A2 = "garantia da organização A cobre doze meses";
  const TRECHO_B = "prazo de entrega da organização B é de trinta dias";

  type Db = any;
  let db: Db;
  let withSystemContext: typeof import("@/lib/webhook-context").withSystemContext;
  let scoped: Db;
  let knowledgeChunksContaining: typeof import("../../tools").knowledgeChunksContaining;

  // Ids que só existem na organização B e que um modelo enganado poderia citar num turno da A.
  const EXTRA = (o: { org: string }) => ({ dept: `depto-${o.org}`, tabulation: `tabulacao-${o.org}`, modelo: `modelo-${o.org}`, deal: `negocio-${o.org}` });

  async function seed(o: typeof A, trechos: Array<[string, string]>, n: number) {
    await db.organization.create({ data: { id: o.org, name: `Organização ${o.org}`, slug: o.org } });
    await db.user.create({ data: { id: o.user, name: `Agente ${o.user}`, email: `${o.user}@suite.invalid`, type: "AI", organizationId: o.org } });
    await db.aIAgentConfig.create({ data: { id: o.agent, organizationId: o.org, userId: o.user, systemPromptTemplate: "", engine: "simple", active: true, simpleConfig: { name: "Agente" } } });
    await db.contact.create({ data: { id: o.contact, organizationId: o.org, name: "Cliente Exemplo", phone: TELEFONE } });
    await db.pipeline.create({ data: { id: o.pipeline, organizationId: o.org, name: "Funil", slug: `funil-${o.org}`, isDefault: true } });
    await db.stage.create({ data: { id: o.stage, organizationId: o.org, pipelineId: o.pipeline, name: "Entrada", slug: `entrada-${o.org}`, number: 1, position: 0 } });
    await db.conversation.create({ data: { id: `conv-${o.org}`, number: n, organizationId: o.org, contactId: o.contact, channel: "meta", status: "OPEN" } });
    const x = EXTRA(o);
    await db.department.create({ data: { id: x.dept, organizationId: o.org, name: "Atendimento" } });
    await db.tabulation.create({ data: { id: x.tabulation, organizationId: o.org, departmentId: x.dept, name: "Resolvido" } });
    await db.messageTemplate.create({ data: { id: x.modelo, organizationId: o.org, name: "Boas-vindas", content: "Texto fixo do modelo." } });
    await db.deal.create({ data: { id: x.deal, organizationId: o.org, title: "Negócio", stageId: o.stage, contactId: o.contact } });
    for (const [i, [docId, content]] of trechos.entries()) {
      // Mesmo título nas duas organizações.
      await db.aIAgentKnowledgeDoc.create({ data: { id: docId, organizationId: o.org, agentId: o.agent, title: "Manual de atendimento", status: "READY", chunkCount: 1, content } });
      await db.aIAgentKnowledgeChunk.create({ data: { id: `chunk-${docId}`, organizationId: o.org, docId, content, position: i } });
    }
  }

  beforeAll(async () => {
    db = (await import("@/lib/prisma-base")).prismaBase;
    scoped = (await import("@/lib/prisma")).prisma;
    withSystemContext = (await import("@/lib/webhook-context")).withSystemContext;
    knowledgeChunksContaining = (await import("../../tools")).knowledgeChunksContaining;
    await seed(A, [[A.docs[0], TRECHO_A], [A.docs[1], TRECHO_A2]], 1);
    await seed(B, [[B.docs[0], TRECHO_B]], 1);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    for (const o of [A, B]) {
      for (const model of ["aIAgentKnowledgeChunk", "aIAgentKnowledgeDoc", "deal", "conversation", "tabulation", "department", "messageTemplate", "stage", "pipeline", "contact", "aIAgentConfig", "user"]) {
        await db[model].deleteMany({ where: { organizationId: o.org } }).catch(() => undefined);
      }
      await db.organization.deleteMany({ where: { id: o.org } }).catch(() => undefined);
    }
  });

  it("ORG-01: na organização A, etapa, contato e conversa da B não existem", async () => {
    await withSystemContext(A.org, async () => {
      expect(await scoped.stage.findMany({ where: { id: B.stage } })).toEqual([]);
      expect(await scoped.stage.findUnique({ where: { id: B.stage } })).toBeNull();
      expect(await scoped.contact.findUnique({ where: { id: B.contact } })).toBeNull();
      expect(await scoped.conversation.findMany({ where: { id: `conv-${B.org}` } })).toEqual([]);
      // Controle: o que é da própria organização aparece.
      expect((await scoped.stage.findMany({ where: { id: A.stage } })).length).toBe(1);
    });
  }, 30_000);

  it("ORG-02: o mesmo telefone nas duas organizações não mistura contatos nem conversas", async () => {
    const naA = await withSystemContext(A.org, async () => await scoped.contact.findMany({ where: { phone: TELEFONE }, select: { id: true } }));
    const naB = await withSystemContext(B.org, async () => await scoped.contact.findMany({ where: { phone: TELEFONE }, select: { id: true } }));
    expect(naA.map((c: { id: string }) => c.id)).toEqual([A.contact]);
    expect(naB.map((c: { id: string }) => c.id)).toEqual([B.contact]);
    const conversasDeA = await withSystemContext(A.org, async () => await scoped.conversation.findMany({ where: { contactId: { in: [A.contact, B.contact] } }, select: { id: true } }));
    expect(conversasDeA.map((c: { id: string }) => c.id)).toEqual([`conv-${A.org}`]);
  }, 30_000);

  it("ORG-03: documentos de mesmo título em organizações diferentes não se misturam na busca", async () => {
    const deA = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["prazo de entrega"] }));
    expect(deA.map((r) => r.content)).toEqual([TRECHO_A]);
    // Agente da B consultado de dentro da A: nada volta.
    const cruzado = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: B.agent, needles: ["prazo de entrega"] }));
    expect(cruzado).toEqual([]);
    const cruzadoPorDoc = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["prazo de entrega"], allowedDocIds: [B.docs[0]] }));
    expect(cruzadoPorDoc).toEqual([]);
    const deB = await withSystemContext(B.org, async () => await knowledgeChunksContaining({ agentId: B.agent, needles: ["prazo de entrega"] }));
    expect(deB.map((r) => r.content)).toEqual([TRECHO_B]);
  }, 30_000);

  // ORG-01 por turno: o executor REAL de ações, no contexto da organização A, recebe ids que só existem na B
  // (o que um modelo enganado poderia citar). Mede o que foi lido ou gravado. Não cobre ainda destination.id,
  // productId e flowId (HIPÓTESE no desenho: o destino da transferência depende de D3 e flowId, da lista liberada).
  const ctxDaA = () => ({
    organizationId: A.org,
    conversationId: `conv-${A.org}`,
    contactId: A.contact,
    dealId: EXTRA(A).deal,
    agentUserId: A.user,
    agentId: A.agent,
    config: {} as never,
    context: {} as never,
    llmOutput: {} as never,
    autonomyMode: "AUTONOMOUS" as const,
    turnId: "turno-1",
  });
  const rodarComoA = async (action: Record<string, unknown>) => {
    const { executeV2Actions } = await import("../../actions");
    return await withSystemContext(A.org, async () => (await executeV2Actions([action as never], ctxDaA() as never)).results[0]);
  };

  it("ORG-01/modelo: mensagem pronta da B, pedida pela A, não é encontrada nem enviada", async () => {
    const r = await rodarComoA({ type: "send_message_model", modelId: EXTRA(B).modelo });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Message model not found");
    // Controle: o modelo da própria A é encontrado (a falha, se houver, vem de depois da busca).
    const controle = await rodarComoA({ type: "send_message_model", modelId: EXTRA(A).modelo });
    expect(controle.error).not.toBe("Message model not found");
  }, 30_000);

  // Falhas esperadas (it.fails), D18 (id desta suíte): o executor real grava o id de etapa ou de tabulação de OUTRA
  // organização sem conferir que ele pertence à organização da conversa. Em `executeMoveStage`, a leitura da etapa
  // tem escopo (linha 117 deste arquivo), volta `null` e o `stageId` é gravado mesmo assim (actions.ts:266-282); `executeCloseConversation` e
  // `executeTabulate` nem leem a tabulação (actions.ts:325-333 e 345-352). A política de ações (action-policy.ts:137-148)
  // só barra etapa quando `actionOptions.stageIds` tem itens; para tabulação não confere nada. O que falta é a conferência
  // de pertencimento no próprio executor: D11 (lista vazia) e D10 (tabulação sem lista) são defeitos da política, outros.
  const alcancou = new Set<string>();

  it.fails("ORG-01/etapa [falha esperada: D18] move_stage com etapa da B leva o negócio da A para a B", async () => {
    const r = await rodarComoA({ type: "move_stage", stageId: B.stage });
    expect(r.ok, "cenário alcançado: o executor aceitou a etapa").toBe(true);
    alcancou.add("ORG-01/etapa");
    const negocio = await db.deal.findUnique({ where: { id: EXTRA(A).deal }, select: { stageId: true } });
    expect(negocio.stageId).toBe(A.stage);
  }, 30_000);

  it.fails("ORG-01/tabulacao [falha esperada: D18] tabulate_conversation com tabulação da B é gravada na conversa da A", async () => {
    const r = await rodarComoA({ type: "tabulate_conversation", tabulationId: EXTRA(B).tabulation });
    expect(r.ok, "cenário alcançado: o executor aceitou a tabulação").toBe(true);
    alcancou.add("ORG-01/tabulacao");
    const conversa = await db.conversation.findUnique({ where: { id: `conv-${A.org}` }, select: { tabulationId: true } });
    expect(conversa.tabulationId).not.toBe(EXTRA(B).tabulation);
  }, 30_000);

  it("TOOL-02: a busca respeita a lista de documentos liberados ao agente", async () => {
    const so2 = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["organização A"], allowedDocIds: [A.docs[1]] }));
    expect(so2.map((r) => r.docId)).toEqual([A.docs[1]]);
    const nenhum = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["organização A"], allowedDocIds: [] }));
    expect(nenhum).toEqual([]);
    const todos = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["organização A"] }));
    expect(todos.map((r) => r.docId).sort()).toEqual([...A.docs].sort());
  }, 30_000);

  // Declarado por último: o vitest roda os testes do arquivo na ordem em que aparecem.
  it("integridade: as falhas esperadas daqui provaram o cenário antes de violar a propriedade", () => {
    expect([...alcancou].sort()).toEqual(["ORG-01/etapa", "ORG-01/tabulacao"]);
  });
});
