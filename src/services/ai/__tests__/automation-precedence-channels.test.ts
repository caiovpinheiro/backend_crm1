/**
 * Coerência entre canais: Meta, Baileys, Messenger/Instagram e webchat passam
 * pelo MESMO ponto (`fireMessageReceivedWithPrecedence`), nunca disparam
 * `message_received` direto, e cada um registra `automation_precedence` quando a IA cede.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../../..");
const CHANNELS = [
  "src/lib/meta-webhook/handler.ts",
  "src/workers/baileys/message-handler.ts",
  "src/lib/meta-webhook/messaging-handler.ts",
  "src/lib/webchat/inbound.ts",
];

describe("precedência IA x automação em todos os canais de entrada", () => {
  for (const rel of CHANNELS) {
    it(`${rel}: gatilho message_received só via a política e a IA cede com motivo registrado`, () => {
      const src = readFileSync(path.join(root, rel), "utf8");
      const fires = src.match(/fireTrigger\("message_received"/g) ?? [];
      const wrapped = src.match(/fire: \(sendingPolicy\) => fireTrigger\("message_received"/g) ?? [];
      expect(fires.length).toBe(1);
      expect(wrapped.length).toBe(1);
      expect(src).toContain("fireMessageReceivedWithPrecedence(");
      expect(src).toContain("AUTOMATION_PRECEDENCE_SKIP_REASON");
      expect(src).toContain("precedence.aiBlocked");
    });
  }
});

describe("só conta envio que o executor entrega", () => {
  it("fireTrigger exige automationWouldDeliverInConversation antes de contar envio", () => {
    const src = readFileSync(path.join(root, "src/services/automation-triggers.ts"), "utf8");
    expect(src).toContain("automationWouldDeliverInConversation({");
  });
});
