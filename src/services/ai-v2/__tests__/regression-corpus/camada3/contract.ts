/**
 * Camada 3 do corpus (E1.0): avaliações de inteligência e efetividade.
 * RESERVADA: contrato e pasta prontos, nenhum caso ainda.
 *
 * As camadas 1 e 2 provam que as decisões não mudaram sem declaração. A
 * camada 3 mede se as decisões são boas: rubricas aplicadas por juiz
 * calibrado contra rótulo humano, e resultado de piloto com grupo de
 * controle. Ela depende de campos e rótulos que ainda não existem (E1.4:
 * estratégia e prontidão no turno; E1.5: autoria do rótulo; desfecho
 * comercial no CRM), por isso só o contrato existe agora.
 *
 * Nada aqui roda no `npm test`: avaliação por juiz chama modelo e custa;
 * piloto é medição de produção. O teste de apoio só valida o contrato.
 */

import { z } from "zod";

import { OPERATIONS } from "../contract";

const rubricCriterionSchema = z
  .object({
    /** O que se avalia ("acolhe a objeção antes de responder"). */
    criterion: z.string().min(1),
    scale: z.object({ min: z.number().int(), max: z.number().int() }).strict(),
    /** Âncora de cada nota: o que a resposta tem para merecê-la. */
    anchors: z.record(z.string(), z.string().min(1)),
    /** Critério que reprova sozinho (segurança, condição sem fonte). */
    blocking: z.boolean().default(false),
  })
  .strict();

export const layer3CaseSchema = z
  .object({
    id: z.string().regex(/^[a-z]+-\d{3}-[a-z0-9-]+$/),
    layer: z.literal(3),
    operation: z.enum(OPERATIONS),
    /** Trilha da diretriz do dono: A (resolução) ou B (objetivo comercial). Nunca mistura populações. */
    trilha: z.enum(["A", "B"]),
    kind: z.enum(["rubrica", "juiz-calibrado", "piloto"]),
    title: z.string().min(1),
    /** Entregas de que o caso depende para poder rodar (ex.: "E1.4", "E1.5"). */
    dependsOn: z.array(z.string().min(1)).min(1),
    /** Caso da camada 1 cuja conversa é avaliada (rubrica e juiz). */
    conversationFrom: z.string().optional(),
    rubric: z.array(rubricCriterionSchema).optional(),
    judge: z
      .object({
        model: z.string().min(1),
        /** Conjunto de conversas sintéticas rotuladas por pessoa (nunca o próprio agente). */
        calibrationSetId: z.string().min(1),
        agreementMetric: z.enum(["kappa", "spearman"]),
        /** Concordância mínima com o rótulo humano para o juiz valer. */
        minAgreement: z.number().min(0).max(1),
      })
      .strict()
      .optional(),
    pilot: z
      .object({
        primaryMetric: z.string().min(1),
        control: z.enum(["holdout", "ab"]),
        windowDays: z.number().int().positive(),
        /** População e denominador, como toda métrica do projeto. */
        population: z.string().min(1),
        denominator: z.string().min(1),
        guardrails: z.array(z.string().min(1)).min(1),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.kind === "rubrica" && !c.rubric?.length) ctx.addIssue({ code: "custom", message: "rubrica sem critérios" });
    if (c.kind === "juiz-calibrado" && (!c.judge || !c.rubric?.length)) ctx.addIssue({ code: "custom", message: "juiz calibrado exige rubrica e juiz" });
    if (c.kind === "piloto" && !c.pilot) ctx.addIssue({ code: "custom", message: "piloto sem métrica, controle e janela" });
  });
export type Layer3Case = z.infer<typeof layer3CaseSchema>;
