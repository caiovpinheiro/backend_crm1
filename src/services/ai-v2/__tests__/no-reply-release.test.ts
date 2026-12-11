import { describe, expect, it } from "vitest";

import { normalizeV2Config } from "@/lib/ai-v2/config";
import type { V2RuleAction } from "@/lib/ai-v2/types";
import { noReplyReleaseDestination, parseReleaseTo } from "../no-reply-release";

const base = (extra: Record<string, unknown> = {}, handoff: Record<string, unknown> = {}) =>
  normalizeV2Config({ name: "a", tone: "x", ...extra, handoff: { defaultDestination: { type: "department" }, message: "m", ...handoff } });
const cfg = (handoff: Record<string, unknown> = {}) => ({ handoff: base({}, handoff).handoff });

describe("noReplyReleaseDestination", () => {
  it("padrão: sem releaseTo ou 'none' não solta", () => {
    expect(noReplyReleaseDestination([{ type: "no_reply" }], cfg())).toBeNull();
    expect(noReplyReleaseDestination([{ type: "no_reply", releaseTo: "none" }], cfg())).toBeNull();
  });

  it("valor desconhecido volta ao padrão", () => {
    expect(parseReleaseTo("tudo")).toBe("none");
    expect(noReplyReleaseDestination([{ type: "no_reply", releaseTo: "tudo" as never }], cfg())).toBeNull();
  });

  it("releaseTo só vale em no_reply", () => {
    const a: V2RuleAction = { type: "send_message", releaseTo: "queue" };
    expect(noReplyReleaseDestination([a], cfg())).toBeNull();
  });

  it("queue: usa o destino padrão se for departamento ou regra; senão o departamento da conversa", () => {
    const a: V2RuleAction[] = [{ type: "no_reply", releaseTo: "queue" }];
    expect(noReplyReleaseDestination(a, cfg({ defaultDestination: { type: "department", id: "d1" } }))).toEqual({ type: "department", id: "d1" });
    expect(noReplyReleaseDestination(a, cfg({ defaultDestination: { type: "distribution_rule", id: "r1" } }))).toEqual({ type: "distribution_rule", id: "r1" });
    expect(noReplyReleaseDestination(a, cfg({ defaultDestination: { type: "user", id: "u1" } }))).toEqual({ type: "department" });
    expect(noReplyReleaseDestination(a, cfg({ defaultDestination: { type: "ai_agent", id: "x" } }))).toEqual({ type: "department" });
  });

  it("department: usa o departamento da ação; destino de outro tipo vira o departamento da conversa", () => {
    expect(noReplyReleaseDestination([{ type: "no_reply", releaseTo: "department", destination: { type: "department", id: "d9" } }], cfg())).toEqual({ type: "department", id: "d9" });
    expect(noReplyReleaseDestination([{ type: "no_reply", releaseTo: "department", destination: { type: "user", id: "u" } }], cfg())).toEqual({ type: "department" });
  });

  it("a config aceita e preserva releaseTo e a rede de segurança; sem eles, nada aparece", () => {
    const c = base(
      { rules: [{ id: "r", name: "n", actions: [{ type: "no_reply", releaseTo: "queue" }, { type: "no_reply", releaseTo: "lixo" }] }] },
      { silenceSafetyNet: { enabled: true, afterMinutes: 45 } },
    );
    expect(c.rules[0].actions[0].releaseTo).toBe("queue");
    expect(c.rules[0].actions[1].releaseTo).toBeUndefined();
    expect(c.handoff.silenceSafetyNet).toEqual({ enabled: true, afterMinutes: 45 });
    expect(base().handoff.silenceSafetyNet).toBeUndefined();
  });
});
