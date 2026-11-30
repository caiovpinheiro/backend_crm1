import { describe, expect, it } from "vitest";

import { automationStepProactiveOrigin } from "./proactive-send-classify";

/** Matriz E0.1 (seção 12), linhas B1, B2, B3 e G1a. */
describe("automationStepProactiveOrigin", () => {
  const c = (event: string | null, stepType: string, inProactiveScope = false) =>
    automationStepProactiveOrigin({ event, stepType, inProactiveScope });

  it("B1 por mensagem recebida (e conversa aberta / ligação recebida pelo cliente): reativa, isenta", () => {
    expect(c("message_received", "send_whatsapp_message")).toBeNull();
    expect(c("conversation_created", "send_whatsapp_template")).toBeNull();
    expect(c("call_received", "question")).toBeNull();
  });

  it("B1 por negócio, etapa, etiqueta, tabulação, mensagem enviada, manual, campanha, tempo: proativa", () => {
    for (const ev of ["stage_changed", "deal_created", "tag_added", "conversation_tabulated", "message_sent", "manual", "campaign_trigger", "whatsapp_session_expiring", "activity_scheduled", "lead_distributed", "attendance_closing"]) {
      expect(c(ev, "send_whatsapp_message")).toBe("automation");
    }
    for (const step of ["send_whatsapp_template", "send_whatsapp_media", "send_whatsapp_interactive", "send_whatsapp_list", "send_whatsapp_flow", "send_product", "question", "closing_protocol", "ask_ai_agent"]) {
      expect(c("stage_changed", step)).toBe("automation");
    }
  });

  it("evento ausente conta como proativo (falha fechada)", () => {
    expect(c(null, "send_whatsapp_message")).toBe("automation");
  });

  it("retomada por tempo (escopo proativo aberto) é proativa mesmo em automação de mensagem recebida", () => {
    expect(c("message_received", "send_whatsapp_message", true)).toBe("automation");
  });

  it("B2 e-mail, B3 aviso a terceiro e G1a grupo: sempre proativos", () => {
    expect(c("message_received", "send_email")).toBe("automation_email");
    expect(c("message_received", "stakeholder_notify")).toBe("stakeholder_notify");
    expect(c("message_received", "stakeholder.notify")).toBe("stakeholder_notify");
    expect(c("message_received", "send_company_group")).toBe("group_send");
  });

  it("passos que não falam com ninguém não passam pela guarda", () => {
    for (const step of ["move_stage", "add_tag", "update_field", "webhook", "delay", "condition", "wait_for_reply", "wait_for_document", "create_deal"]) {
      expect(c("stage_changed", step)).toBeNull();
    }
  });
});
