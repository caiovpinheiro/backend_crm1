/**
 * Guardas estáticas do detector único de pedido de bloqueio (decisão do dono, 12/12):
 *  - só o registro (captura pela IA) e o gancho de mensagem recebida importam o módulo; régua de follow-up,
 *    inatividade, encerramento, pesquisa de satisfação e a decisão de envio NÃO (nem mudam de comportamento);
 *  - a decisão de envio não detecta pedido de parar nem lê configuração de agentes;
 *  - o núcleo não cita produto (curso, matrícula, aluno, educação, segmento): esses textos só em teste.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { mayBeCsatReply } from "@/services/csat/answer";
import { isOptOut } from "@/services/ai-v2/agenda";

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), "utf8");
const IMPORTS_STOP_REQUEST = /from\s+["']@\/lib\/stop-request["']/;

describe("quem importa o detector", () => {
  it("só a captura pela IA e o gancho de mensagem recebida", () => {
    expect(IMPORTS_STOP_REQUEST.test(read("src/services/ai-v2/optout-capture.ts"))).toBe(true);
    expect(IMPORTS_STOP_REQUEST.test(read("src/lib/contact-optout.ts"))).toBe(true);
  });
  it("régua de follow-up, inatividade, encerramento, pesquisa de satisfação, agenda e decisão de envio NÃO importam", () => {
    for (const rel of [
      "src/services/ai-v2/agenda-worker.ts",
      "src/services/ai-v2/inactivity.ts",
      "src/services/ai-v2/closure.ts",
      "src/services/ai-v2/agenda.ts",
      "src/services/csat/answer.ts",
      "src/services/csat/eligibility.ts",
      "src/lib/outbound-decision.ts",
      "src/lib/outbound-facts.ts",
    ]) expect(IMPORTS_STOP_REQUEST.test(read(rel)), rel).toBe(false);
  });
  it("esses usos seguem com isOptOut e a lista própria do agente SUBSTITUINDO a padrão", () => {
    expect(read("src/services/ai-v2/agenda-worker.ts")).toMatch(/isOptOut\(m\.content, config\?\.autoSend\?\.optOutTerms\)/);
    expect(read("src/services/ai-v2/inactivity.ts")).toMatch(/isOptOut\(row\.last_in_content, config\.autoSend\?\.optOutTerms\)/);
    expect(read("src/services/ai-v2/closure.ts")).toMatch(/isOptOut\(message, config\.autoSend\?\.optOutTerms\)/);
    // Com lista própria, a padrão não vale; "pare" solto não para a régua nem a inatividade.
    expect(isOptOut("pare de mandar", ["encerrar"])).toBe(false);
    expect(isOptOut("pare", undefined)).toBe(false);
    expect(isOptOut("pare", ["encerrar"])).toBe(false);
    expect(isOptOut("stop", undefined)).toBe(false);
    expect(isOptOut("sair", undefined)).toBe(false);
  });
  it("pesquisa de satisfação: \"pare\" solto não é resposta de pesquisa, e a captura de pedido de parar na pesquisa segue por frase", () => {
    expect(mayBeCsatReply("pare")).toBe(false);
    expect(mayBeCsatReply("pare de mandar")).toBe(true);
  });
});

describe("decisão de envio: não detecta pedido de parar", () => {
  it("outbound-facts e outbound-decision não leem a configuração dos agentes nem têm detector de parar", () => {
    for (const rel of ["src/lib/outbound-facts.ts", "src/lib/outbound-decision.ts"]) {
      const src = read(rel);
      expect(src, rel).not.toMatch(/aIAgentConfig|optOutTerms|isOptOut|isStopRequest|latestClientMessageOpensService|openServiceMax/);
      expect(src, rel).not.toMatch(/L3_atendimento_aberto/);
    }
  });
});

describe("lint de viés: o núcleo não cita produto", () => {
  it("nenhuma regra do núcleo do bloqueio cita curso, matrícula, aluno, educação ou segmento", () => {
    for (const rel of [
      "src/lib/stop-request.ts",
      "src/lib/outbound-facts.ts",
      "src/lib/outbound-decision.ts",
      "src/lib/contact-optout.ts",
      "src/lib/contact-optout-config.ts",
      "src/services/ai-v2/optout-capture.ts",
    ]) expect(read(rel), rel).not.toMatch(/\b(curso|matr[ií]cula|aluno|alunos|educa[cç][aã]o|segmento)\b/i);
  });
});
