import { afterEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";

/**
 * Cache de prompt da Anthropic: a parte estável do prompt de sistema (antes
 * do marcador) vai num bloco com cache_control; outros modelos recebem o
 * prompt inteiro, sem o marcador.
 */

type Seen = { provider: string; prompt: Array<{ role: string; content: unknown; providerOptions?: unknown }> };
const seen: Seen[] = [];
const mockFor = (provider: string) =>
  new MockLanguageModelV3({
    doGenerate: async (options) => {
      seen.push({ provider, prompt: options.prompt as Seen["prompt"] });
      return {
        content: [{ type: "text", text: "{}" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1000, noCache: 100, cacheRead: 900, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      } as any;
    },
  });

const holder = vi.hoisted(() => ({ override: null as unknown, anthropic: null as unknown }));
vi.mock("@ai-sdk/openai", () => ({ createOpenAI: () => () => holder.override ?? mockFor("openai") }));
vi.mock("@ai-sdk/anthropic", () => ({ createAnthropic: () => () => holder.anthropic ?? mockFor("anthropic") }));

import { generateWithTools } from "../provider";
import { SYSTEM_CACHE_BREAK, stripSystemCacheBreak } from "../prompt-cache";

const system = `# Tom de voz\nAmigável\n\n# Regras globais\nRegra longa${SYSTEM_CACHE_BREAK}# Data de hoje\n25/11/2026`;
const call = (model: string) => generateWithTools({ model, apiKey: "k", system, messages: [{ role: "user", content: "oi" }] });

afterEach(() => {
  seen.length = 0;
  delete process.env.AI_ANTHROPIC_PROMPT_CACHE;
});

describe("cache de prompt", () => {
  it("Claude: parte estável num bloco com cache_control, o resto do turno em outro; tokens lidos do cache voltam no resultado", async () => {
    const r = await call("claude-sonnet-5");
    const systems = seen[0].prompt.filter((m) => m.role === "system");
    expect(systems).toHaveLength(2);
    expect(systems[0].content).toBe("# Tom de voz\nAmigável\n\n# Regras globais\nRegra longa");
    expect(systems[0].providerOptions).toMatchObject({ anthropic: { cacheControl: { type: "ephemeral" } } });
    expect(systems[1].content).toBe("# Data de hoje\n25/11/2026");
    expect(systems[1].providerOptions).toBeUndefined();
    expect(r.cacheReadTokens).toBe(900);
  });

  it("OpenAI, ou cache desligado: um prompt só, sem o marcador", async () => {
    await call("gpt-4.1-mini");
    process.env.AI_ANTHROPIC_PROMPT_CACHE = "0";
    await call("claude-sonnet-5");
    for (const s of seen) {
      const systems = s.prompt.filter((m) => m.role === "system");
      expect(systems).toHaveLength(1);
      expect(systems[0].content).toBe(stripSystemCacheBreak(system));
      expect(String(systems[0].content)).not.toContain("⁣");
    }
  });
});

describe("cache entre as idas do mesmo turno", () => {
  it("cacheSteps: cada ida marca só a última mensagem; sem ele, ou em modelo que não é Claude, nenhuma", async () => {
    const { tool } = await import("ai");
    const { z } = await import("zod");
    const run = async (model: string, cacheSteps: boolean) => {
      const prompts: Seen["prompt"][] = [];
      let step = 0;
      const mock = new MockLanguageModelV3({
        doGenerate: async (options) => {
          prompts.push(options.prompt as Seen["prompt"]);
          step++;
          return {
            content: step < 3 ? [{ type: "tool-call", toolCallId: `t${step}`, toolName: "busca", input: "{}" }] : [{ type: "text", text: "ok" }],
            finishReason: step < 3 ? { unified: "tool-calls", raw: "tool_use" } : { unified: "stop", raw: "stop" },
            usage: { inputTokens: { total: 10, noCache: 1, cacheRead: 5, cacheWrite: 4 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            warnings: [],
          } as any;
        },
      });
      holder.override = mock;
      holder.anthropic = mock;
      try {
        const r = await generateWithTools({ model, apiKey: `k-${step}-${model}-${cacheSteps}`, system, messages: [{ role: "user", content: "oi" }], tools: { busca: tool({ description: "b", inputSchema: z.object({}), execute: async () => ({ ok: true }) }) }, maxSteps: 5, cacheSteps });
        return { r, prompts };
      } finally {
        holder.override = null;
        holder.anthropic = null;
      }
    };
    const marked = (p: Seen["prompt"]) => p.flatMap((m, i) => (m.role !== "system" && (m.providerOptions as any)?.anthropic?.cacheControl ? [i] : []));
    const on = await run("claude-sonnet-5", true);
    expect(on.prompts).toHaveLength(3);
    for (const p of on.prompts) expect(marked(p)).toEqual([p.length - 1]);
    expect(on.r.cacheWriteTokens).toBe(12);
    for (const off of [await run("claude-sonnet-5", false), await run("gpt-4.1-mini", true)]) for (const p of off.prompts) expect(marked(p)).toEqual([]);
  });
});

describe("ferramentas cortadas no meio do turno", () => {
  it("stopToolsWhen verdadeiro: o passo seguinte vai com toolChoice none", async () => {
    const choices: unknown[] = [];
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        choices.push(options.toolChoice);
        step++;
        return {
          content: step === 1
            ? [{ type: "tool-call", toolCallId: "t1", toolName: "busca", input: "{}" }]
            : [{ type: "text", text: "{}" }],
          finishReason: step === 1 ? { unified: "tool-calls", raw: "tool_use" } : { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          warnings: [],
        } as any;
      },
    });
    const { tool } = await import("ai");
    const { z } = await import("zod");
    let denied = false;
    holder.override = model;
    try {
      await generateWithTools({
        model: "gpt-4.1-mini",
        apiKey: "k",
        system: "s",
        messages: [{ role: "user", content: "oi" }],
        tools: { busca: tool({ description: "b", inputSchema: z.object({}), execute: async () => { denied = true; return { ok: false }; } }) },
        maxSteps: 3,
        stopToolsWhen: () => denied,
      });
    } finally {
      holder.override = null;
    }
    expect(choices[0]).not.toEqual({ type: "none" });
    expect(choices[1]).toEqual({ type: "none" });
  });
});

describe("prefill do assistente", () => {
  it("Claude: conversa terminando em mensagem do assistente ganha uma mensagem do usuário no fim; OpenAI recebe igual", async () => {
    seen.length = 0;
    const msgs = [{ role: "user" as const, content: "oi" }, { role: "assistant" as const, content: "{\"reply\":\"rascunho\"}" }];
    await generateWithTools({ model: "claude-sonnet-5-5", apiKey: "k", system: "s", messages: msgs });
    await generateWithTools({ model: "gpt-4.1-mini", apiKey: "k", system: "s", messages: msgs });
    const roles = (p: Seen["prompt"]) => p.filter((m) => m.role !== "system").map((m) => m.role);
    expect(roles(seen[0].prompt)).toEqual(["user", "assistant", "user"]);
    expect(roles(seen[1].prompt)).toEqual(["user", "assistant"]);
  });
});
