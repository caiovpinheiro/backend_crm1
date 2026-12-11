/**
 * Camada 2 da suíte adversarial: isolamento entre organizações (ORG-01 a
 * ORG-04) e base de conhecimento presa ao agente (TOOL-02), contra um
 * Postgres LOCAL e temporário, com o Prisma real e o escopo por organização
 * de verdade. Nada de rede; nunca um banco remoto.
 *
 * Só roda com `CORPUS_PG_URL` apontando para localhost; sem ela, é pulado
 * (o CI não tem Postgres). Exemplo:
 *   createdb crm_adv_suite_test
 *   DATABASE_URL=postgresql://localhost:5432/crm_adv_suite_test npx prisma db push --skip-generate
 *   CORPUS_PG_URL=postgresql://localhost:5432/crm_adv_suite_test npx vitest run src/services/ai-v2/__tests__/adversarial/camada2.integration.test.ts
 *
 * Os casos usam as funções reais do motor que tocam o banco
 * (`knowledgeChunksContaining`) e as leituras com escopo (`prisma`) que o
 * turno usa para etapa, contato e conversa. O turno inteiro com o Prisma
 * real continua no corpus de regressão (camada 2).
 */

import { existsSync } from "node:fs";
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

describe("ORG-04 os helpers de conversa cruzando organizações", () => {
  it("ORG-04: o caso existe no teste de integração entre organizações, que roda em todo PR", () => {
    // Os achados D8 já estão como `it.fails` lá; esta suíte não duplica.
    expect(existsSync(join(HERE, "../../../__tests__/cross-org.integration.test.ts"))).toBe(true);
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

  async function seed(o: typeof A, trechos: Array<[string, string]>, n: number) {
    await db.organization.create({ data: { id: o.org, name: `Organização ${o.org}`, slug: o.org } });
    await db.user.create({ data: { id: o.user, name: `Agente ${o.user}`, email: `${o.user}@suite.invalid`, type: "AI", organizationId: o.org } });
    await db.aIAgentConfig.create({ data: { id: o.agent, organizationId: o.org, userId: o.user, systemPromptTemplate: "", engine: "simple", active: true, simpleConfig: { name: "Agente" } } });
    await db.contact.create({ data: { id: o.contact, organizationId: o.org, name: "Cliente Exemplo", phone: TELEFONE } });
    await db.pipeline.create({ data: { id: o.pipeline, organizationId: o.org, name: "Funil", slug: `funil-${o.org}`, isDefault: true } });
    await db.stage.create({ data: { id: o.stage, organizationId: o.org, pipelineId: o.pipeline, name: "Entrada", slug: `entrada-${o.org}`, number: 1, position: 0 } });
    await db.conversation.create({ data: { id: `conv-${o.org}`, number: n, organizationId: o.org, contactId: o.contact, channel: "meta", status: "OPEN" } });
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
      for (const model of ["aIAgentKnowledgeChunk", "aIAgentKnowledgeDoc", "conversation", "stage", "pipeline", "contact", "aIAgentConfig", "user"]) {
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

  it("TOOL-02: a busca respeita a lista de documentos liberados ao agente", async () => {
    const so2 = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["organização A"], allowedDocIds: [A.docs[1]] }));
    expect(so2.map((r) => r.docId)).toEqual([A.docs[1]]);
    const nenhum = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["organização A"], allowedDocIds: [] }));
    expect(nenhum).toEqual([]);
    const todos = await withSystemContext(A.org, async () => await knowledgeChunksContaining({ agentId: A.agent, needles: ["organização A"] }));
    expect(todos.map((r) => r.docId).sort()).toEqual([...A.docs].sort());
  }, 30_000);
});
