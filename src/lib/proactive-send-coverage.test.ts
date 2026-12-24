/**
 * Teste estático de cobertura do kill switch de envio proativo (E0.1).
 *
 * Lista TODA chamada aos pontos de estrangulamento (Meta, Baileys,
 * Instagram/Messenger, e-mail, webchat), a todo enfileiramento de envio e
 * às camadas de envio, e exige que cada arquivo esteja classificado na
 * matriz abaixo, com o número exato de chamadas. Chamada nova, arquivo novo
 * ou classificação "protegida"/"ponto" sem a guarda falham o CI: quem
 * acrescenta um envio precisa decidir se ele é reativo, humano ou proativo.
 *
 * Classes (matriz da seção 12 do plano E0/E1/E2):
 * - reativa  → responde agora ao cliente (isenta).
 * - humana   → atendente na tela (isenta; risco registrado no PR).
 * - sistema  → e-mail transacional da conta (não é contato).
 * - protegida→ origem proativa; o arquivo tem a guarda.
 * - ponto    → ponto de estrangulamento; relê a chave dentro de escopo.
 * - camada   → biblioteca de passagem; protegida pelo escopo da origem
 *              e pelo ponto de estrangulamento.
 * - delega   → chama uma origem protegida em outro arquivo.
 * - aberta   → caminho proativo AINDA SEM proteção (listado no PR).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

type Klass = "reativa" | "humana" | "sistema" | "protegida" | "ponto" | "camada" | "delega" | "aberta";
type Entry = { klass: Klass; calls: number; origem: string };

const MATRIX: Record<string, Entry> = {
  // ── Origens proativas protegidas ──
  "src/services/ai-v2/actions.ts": { klass: "protegida", calls: 12, origem: "A2 fluxo e A3 modelo do agente (guardados); A1 texto e A4 anexo/produto reativos (cartão com botões incluso)" },
  "src/services/ai-v2/agenda-worker.ts": { klass: "protegida", calls: 2, origem: "A5 (no despacho) e A7 régua/retomada" },
  "src/services/ai-v2/inactivity.ts": { klass: "protegida", calls: 1, origem: "A6 lembrete/encerramento por inatividade" },
  "src/services/automation-executor.ts": { klass: "protegida", calls: 17, origem: "B1 fora de mensagem recebida, manual, retomada por tempo; B2; B3; G1a (por passo)" },
  "src/workers/campaigns-worker.ts": { klass: "protegida", calls: 2, origem: "C1 campanha" },
  "src/services/scheduled-messages-worker.ts": { klass: "protegida", calls: 2, origem: "D1 mensagem agendada por pessoa" },
  "src/services/csat/worker.ts": { klass: "protegida", calls: 1, origem: "H1 pesquisa de satisfação no encerramento (checkProactiveSend + escopo csat; desligada por padrão)" },
  "src/services/missed-call-schedule-offer.ts": { klass: "protegida", calls: 1, origem: "D2 oferta após chamada perdida" },
  "src/app/api/deals/[id]/messages/route.ts": { klass: "protegida", calls: 4, origem: "F3 envio por API externa (token Bearer)" },
  "src/services/meta-whatsapp-calls-webhook.ts": { klass: "delega", calls: 1, origem: "D2 → missed-call-schedule-offer.ts" },

  // ── Pontos de estrangulamento ──
  "src/lib/meta-whatsapp/client.ts": { klass: "ponto", calls: 1, origem: "M: graphFetch relê a chave a cada tentativa de POST /messages" },
  "src/workers/baileys/outbound-consumer.ts": { klass: "ponto", calls: 2, origem: "B: consumidor relê a chave do job carimbado" },
  "src/jobs/whatsapp/meta-outbound.job.ts": { klass: "ponto", calls: 2, origem: "M (fila): retenção repassada ao consumidor" },
  "src/jobs/whatsapp/meta-attach.job.ts": { klass: "ponto", calls: 1, origem: "M (fila): retenção repassada ao consumidor" },
  "src/services/email-smtp.ts": { klass: "ponto", calls: 2, origem: "E: SMTP da conta conectada" },
  "src/workers/baileys/baileys-session.ts": { klass: "ponto", calls: 1, origem: "B: socket relê a chave dentro do escopo do consumidor" },

  // ── Camadas de passagem ──
  "src/lib/send-whatsapp.ts": { klass: "camada", calls: 3, origem: "texto/mídia Meta ou Baileys; fila carimbada" },
  "src/services/ai/send-agent-message.ts": { klass: "camada", calls: 7, origem: "texto do agente (Meta, Baileys, webchat; botões do cartão de produto com nova tentativa sem imagem)" },
  "src/services/ai/send-agent-media.ts": { klass: "camada", calls: 2, origem: "anexo do agente (fila meta-attach)" },
  "src/services/outbound-messaging.ts": { klass: "camada", calls: 5, origem: "envio de rota (humano ou API)" },
  "src/services/conversation-products.ts": { klass: "camada", calls: 2, origem: "catálogo (rota humana ou API)" },
  "src/services/emails.ts": { klass: "camada", calls: 1, origem: "e-mail (rota humana e passo de automação)" },
  "src/services/company-group-send.ts": { klass: "camada", calls: 1, origem: "G1a: só pelo passo de automação" },
  "src/services/stakeholder-notify.ts": { klass: "camada", calls: 1, origem: "B3: só pelo passo de automação" },
  "src/lib/send-meta-messaging.ts": { klass: "camada", calls: 1, origem: "Instagram/Messenger (cliente relê com escopo)" },
  "src/services/manager-whatsapp-notify.ts": { klass: "camada", calls: 1, origem: "F3: aviso a gestores só pela rota de integração (Bearer → escopo api_external); retido = failed PROACTIVE_SENDS_STOPPED" },


  // ── Reativas (isentas) ──
  "src/services/ai-gateway/turn.ts": { klass: "reativa", calls: 2, origem: "A1 resposta do turno pelo gateway (1) e mensagem reserva do mesmo turno (1); só depois de mensagem do cliente" },
  "src/services/ai-v2/engine.ts": { klass: "reativa", calls: 9, origem: "A1 resposta do turno (inclui a confirmação do clique na previsão de espera)" },
  "src/services/ai-v2/reset.ts": { klass: "reativa", calls: 1, origem: "confirmação do comando #reset" },
  "src/services/ai-v2/voice.ts": { klass: "reativa", calls: 1, origem: "A4 nota de voz da resposta" },
  "src/services/whatsapp-inbound-call-routing.ts": { klass: "reativa", calls: 1, origem: "D3 resposta a chamada recebida" },
  "src/services/product-button-click.ts": { klass: "reativa", calls: 3, origem: "resposta ao clique do cliente no botão do produto (webhook)" },

  // ── Humanas (isentas; com token Bearer entram no escopo api_external) ──
  "src/app/api/conversations/[id]/messages/route.ts": { klass: "humana", calls: 3, origem: "F1 atendente (Bearer: escopo api_external)" },
  "src/app/api/conversations/[id]/attachments/route.ts": { klass: "humana", calls: 2, origem: "F2 anexo" },
  "src/app/api/conversations/[id]/call-permission/route.ts": { klass: "humana", calls: 1, origem: "F2 pedido de permissão de ligação" },
  "src/app/api/conversations/[id]/flow/route.ts": { klass: "humana", calls: 1, origem: "F2 fluxo pelo atendente" },
  "src/app/api/conversations/[id]/forward/route.ts": { klass: "humana", calls: 1, origem: "F2 encaminhar" },
  "src/app/api/conversations/[id]/products/route.ts": { klass: "humana", calls: 1, origem: "F2 produto (Bearer: escopo api_external)" },
  "src/app/api/deals/[id]/product-message/route.ts": { klass: "humana", calls: 1, origem: "F2 mensagem do produto com botões (Bearer: escopo api_external)" },
  "src/app/api/conversations/[id]/template/route.ts": { klass: "humana", calls: 1, origem: "F2 modelo pelo atendente" },
  "src/app/api/conversations/create/route.ts": { klass: "humana", calls: 2, origem: "F2 nova conversa" },
  "src/app/api/ai-agents/drafts/[messageId]/approve/route.ts": { klass: "humana", calls: 1, origem: "F2 aprovação de rascunho" },
  "src/app/api/messages/[id]/reactions/route.ts": { klass: "humana", calls: 1, origem: "F2 reação" },
  "src/app/api/emails/send/route.ts": { klass: "humana", calls: 1, origem: "e-mail do atendente" },
  "src/app/api/whatsapp-groups/[id]/messages/route.ts": { klass: "humana", calls: 1, origem: "G1b envio humano a grupo (risco registrado)" },
  "src/app/api/whatsapp-groups/[id]/attachments/route.ts": { klass: "humana", calls: 1, origem: "G1b" },
  "src/app/api/whatsapp-groups/[id]/messages/[messageId]/reaction/route.ts": { klass: "humana", calls: 1, origem: "G1b" },

  // ── Sistema ──
  "src/lib/mail/send.ts": { klass: "sistema", calls: 1, origem: "e-mail transacional (verificação, convite)" },

  // ── Fora da matriz das 21 ──
  "src/services/email-rules.ts": { klass: "protegida", calls: 1, origem: "regra de caixa de e-mail: encaminhar a terceiro (guardado); responder/ausência ao remetente reativos" },
};

const CALL_RE =
  /\.(sendText|sendTemplate|sendImage|sendDocument|sendVideo|sendAudio|sendMediaById|sendInteractive[A-Za-z]*|sendCatalog[A-Za-z]*|sendReaction|sendAttachment|sendMessage)\(|\b(enqueueMetaOutbound|enqueueMetaAttach|enqueueBaileysOutbound|sendWhatsAppText|sendWhatsAppMedia|sendSmtpMail|sendMail|deliverAgentWebchatMessage|sendMessengerOrInstagramText|sendAgentMessage|sendV2TextMessage|sendV2WhatsappTemplate|sendAgentFollowUpMedia|sendEmail|sendTextToConversation|sendInteractiveButtonsToConversation|sendInteractiveListToConversation|sendFlowToConversation|sendTemplateToConversation|sendProductsToConversation|sendToCompanyGroups|evaluateStakeholderRules|maybeSendMissedCallScheduleTemplate)\(/g;

const GUARD_MARKERS = ["checkProactiveSend(", "withProactiveSendScope(", "runStepWithProactiveGuard(", "enterProactiveSendScope("];
const POINT_MARKERS = ["assertProactiveScopeAllowed(", "guardQueueJob(", "runProactiveAwareJob(", "isProactiveSendHeldError("];

const ROOT = join(__dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(p, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !/\.d\.ts$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

function countCalls(src: string): number {
  let n = 0;
  for (const line of src.split("\n")) {
    const t = line.trim();
    if (t.startsWith("//") || t.startsWith("*")) continue;
    if (/^\s*(export\s+)?(async\s+)?function\s/.test(line)) continue; // definição
    if (/^\s+(public\s+|private\s+)?async\s+\w+\s*\(/.test(line)) continue; // método
    n += line.match(CALL_RE)?.length ?? 0;
  }
  return n;
}

function inventory(): Record<string, { calls: number; src: string }> {
  const out: Record<string, { calls: number; src: string }> = {};
  for (const file of walk(join(ROOT, "src"))) {
    const src = readFileSync(file, "utf8");
    const calls = countCalls(src);
    if (calls > 0) out[relative(ROOT, file).split(sep).join("/")] = { calls, src };
  }
  return out;
}

describe("cobertura estática do kill switch de envio proativo (E0.1)", () => {
  const inv = inventory();

  it("toda chamada de envio está num arquivo classificado, com a contagem exata", () => {
    const problems: string[] = [];
    for (const [file, { calls }] of Object.entries(inv)) {
      const entry = MATRIX[file];
      if (!entry) problems.push(`${file}: ${calls} chamada(s) de envio sem classificação`);
      else if (entry.calls !== calls) problems.push(`${file}: ${calls} chamada(s), matriz diz ${entry.calls} — reclassifique`);
    }
    for (const file of Object.keys(MATRIX)) {
      if (!inv[file]) problems.push(`${file}: está na matriz mas não tem mais chamada de envio — atualize`);
    }
    expect(problems).toEqual([]);
  });

  it("origem \"protegida\" tem a guarda no próprio arquivo", () => {
    const missing = Object.entries(MATRIX)
      .filter(([, e]) => e.klass === "protegida")
      .filter(([file]) => inv[file] && !GUARD_MARKERS.some((m) => inv[file].src.includes(m)))
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });

  it("\"ponto\" de estrangulamento relê a chave (ou repassa a retenção)", () => {
    const missing = Object.entries(MATRIX)
      .filter(([, e]) => e.klass === "ponto")
      .filter(([file]) => inv[file] && !POINT_MARKERS.some((m) => inv[file].src.includes(m)))
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });

  it("os demais pontos de estrangulamento também releem a chave", () => {
    for (const file of [
      "src/lib/mail/transport.ts",
      "src/services/ai/send-agent-webchat.ts",
      "src/lib/meta-messaging/client.ts",
      "src/workers/campaign-worker.ts",
      "src/lib/queue.ts",
    ]) {
      const src = readFileSync(join(ROOT, file), "utf8");
      expect(
        [...POINT_MARKERS, "proactivePayloadMark("].some((m) => src.includes(m)),
        file,
      ).toBe(true);
    }
  });

  it("regra 2.1: nenhuma variável de ambiente nem chave liga/desliga a guarda", () => {
    for (const file of ["src/lib/proactive-send-guard.ts", "src/lib/proactive-send-queue.ts", "src/lib/proactive-send-classify.ts"]) {
      const src = readFileSync(join(ROOT, file), "utf8");
      expect(src.includes("process.env"), file).toBe(false);
    }
  });

  it("nenhum arquivo de envio ficou como \"aberta\" (as lacunas restantes estão no PR, fora do código de envio)", () => {
    const open = Object.entries(MATRIX).filter(([, e]) => e.klass === "aberta").map(([f]) => f);
    expect(open).toEqual([]);
  });
});
