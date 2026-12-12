import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Áudio com entrega incerta (parte 2, T-UNC / T-UNC-guard / T-V6 / T-OPT).
 * Banco e envio simulados. O estado do áudio é lido de `counters.voiceDelivery`;
 * a troca de estado é por CAS (o simulado só deixa a 1ª troca valer).
 */

const NOW = new Date("2026-12-11T15:00:00.000Z");
const MIN = 60_000;

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  inbound: [] as Array<{ content: string | null; messageType: string | null }>,
  owns: true,
  exec: [] as Array<{ sql: string; params: unknown[] }>,
  casOk: true,
  claim: vi.fn(async (_k: string, _t: number) => true),
  sendText: vi.fn(async (_a: Record<string, unknown>) => ({ sent: true })),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    $queryRawUnsafe: vi.fn(async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ ok: true }];
      if (sql.includes(`'voiceDelivery'->>'state' = 'delivery_uncertain'`)) return mocks.rows;
      if (sql.includes(`m."direction" = 'in' AND m."createdAt" > $2`)) return mocks.inbound;
      if (sql.includes(`c."assignedToId" AS assigned`)) return [{ assigned: mocks.owns ? "ai-1" : "user-9", status: "OPEN", owner: "agente" }];
      return [];
    }),
    $executeRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => {
      mocks.exec.push({ sql, params });
      if (sql.includes(`jsonb_set`)) {
        const ok = mocks.casOk;
        mocks.casOk = false; // só a 1ª troca vence (a segunda réplica perde)
        return ok ? 1 : 0;
      }
      return 1;
    }),
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/outbound-guard", () => ({ claimOnce: mocks.claim }));
vi.mock("../actions", () => ({ sendV2TextMessage: mocks.sendText, v2HumanBehavior: () => ({ simulateTyping: false }) }));
vi.mock("@/services/post-close-return", () => ({ isCourtesyOnlyInbound: (c: string | null) => /^(ok|obrigado)$/i.test((c ?? "").trim()) }));

import { reconcileVoiceDeliveries } from "../voice-delivery-reconcile";
import { resetObjectiveDecisionsTableCheckForTest } from "../objective-decisions";

const row = (over: Record<string, unknown> = {}, vd: Record<string, unknown> = {}) => ({
  conversation_id: "conv-1", organization_id: "org-1", agent_config_id: "agent-1", agent_user_id: "ai-1", contact_id: "ct-1",
  assigned_to_id: "ai-1", conv_status: "OPEN", owner: "agente", theme_id: null, selected_deal_id: null, channel_kind: "meta",
  simple_config: { name: "A", tone: "x", autonomyMode: "auto" },
  voice_delivery: { messageId: "audio-1", state: "delivery_uncertain", since: new Date(NOW.getTime() - 6 * MIN).toISOString(), companion: false, ...vd },
  send_status: "pending", send_error: null, external_id: null, audio_content: "Texto da resposta escrita.", audio_at: new Date(NOW.getTime() - 6 * MIN),
  ...over,
});

describe("entrega de voz incerta", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = []; mocks.inbound = []; mocks.owns = true; mocks.exec.length = 0; mocks.casOk = true;
    mocks.claim.mockResolvedValue(true);
    resetObjectiveDecisionsTableCheckForTest();
  });

  it("falha confirmada: o texto de contingência sai UMA vez, sem contar o áudio como duplicata (T-V6)", async () => {
    mocks.rows = [row({ send_status: "failed", send_error: "Não entregue (Meta: x) (code 131026, fbtrace=abc)" })];
    const s = await reconcileVoiceDeliveries(NOW);
    expect(s.fallbacks).toBe(1);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(mocks.sendText.mock.calls[0][0]).toMatchObject({ text: "Texto da resposta escrita.", dedupeExcludeMessageIds: ["audio-1"] });
    // segunda passada (outra réplica): perde o CAS, não envia de novo
    mocks.rows = [row({ send_status: "failed", send_error: "Não entregue (Meta: x) (code 131026, fbtrace=abc)" })];
    await reconcileVoiceDeliveries(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });

  it("reserva entre réplicas negada: nada sai", async () => {
    mocks.claim.mockResolvedValue(false);
    mocks.rows = [row({ send_status: "failed", send_error: "Não entregue (Meta: x) (code 131026, fbtrace=abc)" })];
    await reconcileVoiceDeliveries(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it("áudio entregue tarde: nenhum texto de contingência (só a linha escrita, se houver)", async () => {
    mocks.rows = [row({ send_status: "sent", external_id: "wamid.1" })];
    const s = await reconcileVoiceDeliveries(NOW);
    expect(s.fallbacks).toBe(0);
    expect(mocks.sendText.mock.calls.every((c) => (c[0] as { text: string }).text !== "Texto da resposta escrita.")).toBe(true);
  });

  it("segue pendente depois de 5 min: pede o cancelamento (não manda texto); depois de 15 min: nada sai", async () => {
    mocks.rows = [row()];
    const s = await reconcileVoiceDeliveries(NOW);
    expect(s.cancelRequests).toBe(1);
    expect(mocks.exec.some((e) => e.sql.includes(`'cancelled:request'`))).toBe(true);
    expect(mocks.sendText).not.toHaveBeenCalled();
    mocks.casOk = true;
    mocks.rows = [row({}, { since: new Date(NOW.getTime() - 16 * MIN).toISOString() })];
    const f = await reconcileVoiceDeliveries(NOW);
    expect(f.finals).toBe(1);
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it("cliente escreveu depois: nada sai; pedido de parar também não (T-OPT)", async () => {
    mocks.rows = [row({ send_status: "failed", send_error: "Não entregue (Meta: x) (code 131026, fbtrace=abc)" })];
    mocks.inbound = [{ content: "e o valor?", messageType: "text" }];
    await reconcileVoiceDeliveries(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    mocks.casOk = true;
    mocks.rows = [row({ send_status: "failed", send_error: "Não entregue (Meta: x) (code 131026, fbtrace=abc)" })];
    mocks.inbound = [{ content: "pare de me mandar mensagem", messageType: "text" }];
    await reconcileVoiceDeliveries(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it("cortesia ('obrigado') não impede o texto; atendente humano assumiu: nada sai", async () => {
    mocks.rows = [row({ send_status: "failed", send_error: "Não entregue (Meta: x) (code 131026, fbtrace=abc)" })];
    mocks.inbound = [{ content: "obrigado", messageType: "text" }];
    await reconcileVoiceDeliveries(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    vi.clearAllMocks(); mocks.casOk = true; mocks.claim.mockResolvedValue(true); mocks.owns = false; mocks.inbound = [];
    mocks.rows = [row({ send_status: "failed", send_error: "Não entregue (Meta: x) (code 131026, fbtrace=abc)" })];
    await reconcileVoiceDeliveries(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it("superado pelo job (cancelled:superseded): descarta, sem texto", async () => {
    mocks.rows = [row({ send_status: "failed", send_error: "cancelled:superseded" })];
    const s = await reconcileVoiceDeliveries(NOW);
    expect(s.dropped).toBe(1);
    expect(mocks.sendText).not.toHaveBeenCalled();
  });
  it("falha NÃO definitiva (retida pela trava, timeout, erro transitório): sem texto; termina em uncertain_final", async () => {
    const casos = [
      "Retida pela trava de envio: o envio anterior desta mesma mensagem não teve confirmação da Meta (timeout ou erro ambíguo) e pode já ter chegado ao contato.",
      "Retida pela trava de envio: mensagem idêntica já enviada a este contato há menos de 2 min.",
      "The operation was aborted due to timeout",
      "Algo deu errado (Meta: x) (code 131000, fbtrace=abc)",
      "",
    ];
    for (const e of casos) {
      mocks.casOk = true;
      mocks.rows = [row({ send_status: "failed", send_error: e })];
      const s = await reconcileVoiceDeliveries(NOW);
      expect(s.fallbacks).toBe(0);
    }
    expect(mocks.sendText).not.toHaveBeenCalled();
    // passado o limite, fecha como incerto, sem texto
    mocks.casOk = true;
    mocks.rows = [row({ send_status: "failed", send_error: casos[0] }, { since: new Date(NOW.getTime() - 16 * MIN).toISOString() })];
    const f = await reconcileVoiceDeliveries(NOW);
    expect(f.finals).toBe(1);
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it("cancelamento confirmado pelo job (cancelled:ack) segue sendo falha definitiva", async () => {
    mocks.rows = [row({ send_status: "failed", send_error: "cancelled:ack" })];
    const s = await reconcileVoiceDeliveries(NOW);
    expect(s.fallbacks).toBe(1);
  });
});
