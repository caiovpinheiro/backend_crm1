import { beforeEach, describe, expect, it, vi } from "vitest";

const departmentFindFirst = vi.fn();
const tagFindFirst = vi.fn();
const automationFindFirst = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    department: { findFirst: (...a: unknown[]) => departmentFindFirst(...a) },
    tag: { findFirst: (...a: unknown[]) => tagFindFirst(...a) },
    automation: { findFirst: (...a: unknown[]) => automationFindFirst(...a) },
  },
}));

import {
  GRADE_BUTTON_LABEL,
  buildButtonReplyId,
  buttonsForProduct,
  defaultCourseButtons,
  parseButtonReplyId,
  parseStoredButtons,
  validateButtonsInput,
} from "@/services/product-message-buttons";

const custom = (label: string, actions: unknown[] = [{ type: "add_note", text: "x" }]) => ({
  kind: "custom",
  label,
  actions,
});

beforeEach(() => {
  departmentFindFirst.mockReset().mockResolvedValue({ id: "d1" });
  tagFindFirst.mockReset().mockResolvedValue({ id: "t1" });
  automationFindFirst.mockReset().mockResolvedValue({
    id: "a1",
    active: true,
    triggerType: "manual",
    allowManualRun: false,
  });
});

describe("validateButtonsInput", () => {
  it("mais de 3 botões", async () => {
    const r = await validateButtonsInput([custom("a"), custom("b"), custom("c"), custom("d")]);
    expect(r).toEqual({ ok: false, message: "Máximo de 3 botões." });
  });

  it("label com 21 caracteres", async () => {
    const r = await validateButtonsInput([custom("x".repeat(21))]);
    expect(r.ok).toBe(false);
  });

  it("label vazio", async () => {
    expect((await validateButtonsInput([custom("  ")])).ok).toBe(false);
  });

  it("labels repetidos ignorando maiúsculas", async () => {
    const r = await validateButtonsInput([custom("Quero"), custom("quero")]);
    expect(r.ok).toBe(false);
  });

  it("dois botões de grade", async () => {
    const r = await validateButtonsInput([
      { kind: "grade", label: "Grade 1" },
      { kind: "grade", label: "Grade 2" },
    ]);
    expect(r.ok).toBe(false);
  });

  it("custom sem ação", async () => {
    expect((await validateButtonsInput([custom("a", [])])).ok).toBe(false);
  });

  it("add_note com texto vazio", async () => {
    expect((await validateButtonsInput([custom("a", [{ type: "add_note", text: "  " }])])).ok).toBe(false);
  });

  it("automação com gatilho automático e sem execução manual", async () => {
    automationFindFirst.mockResolvedValue({
      id: "a1",
      active: true,
      triggerType: "message_received",
      allowManualRun: false,
    });
    const r = await validateButtonsInput([custom("a", [{ type: "start_automation", automationId: "a1" }])]);
    expect(r.ok).toBe(false);
  });

  it("automação inativa", async () => {
    automationFindFirst.mockResolvedValue({
      id: "a1",
      active: false,
      triggerType: "manual",
      allowManualRun: true,
    });
    const r = await validateButtonsInput([custom("a", [{ type: "start_automation", automationId: "a1" }])]);
    expect(r.ok).toBe(false);
  });

  it("automação com allowManualRun é aceita", async () => {
    automationFindFirst.mockResolvedValue({
      id: "a1",
      active: true,
      triggerType: "message_received",
      allowManualRun: true,
    });
    const r = await validateButtonsInput([custom("a", [{ type: "start_automation", automationId: "a1" }])]);
    expect(r.ok).toBe(true);
  });

  it("departamento de outra org (não encontrado)", async () => {
    departmentFindFirst.mockResolvedValue(null);
    const r = await validateButtonsInput([custom("a", [{ type: "move_queue", departmentId: "d9" }])]);
    expect(r.ok).toBe(false);
  });

  it("tag inexistente", async () => {
    tagFindFirst.mockResolvedValue(null);
    const r = await validateButtonsInput([custom("a", [{ type: "add_tag", tagId: "t9" }])]);
    expect(r.ok).toBe(false);
  });

  it("entrada válida gera ids e zera ações da grade", async () => {
    const r = await validateButtonsInput([
      { kind: "grade", label: "Grade", actions: [{ type: "add_note", text: "x" }] },
      custom("Quero", [
        { type: "move_queue", departmentId: "d1" },
        { type: "add_tag", tagId: "t1" },
        { type: "add_note", text: "  oi  " },
        { type: "start_automation", automationId: "a1" },
      ]),
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.buttons).toHaveLength(2);
    expect(r.buttons[0].kind).toBe("grade");
    expect(r.buttons[0].actions).toEqual([]);
    expect(r.buttons[0].id).toBeTruthy();
    expect(r.buttons[0].id).not.toContain(":");
    expect(r.buttons[1].id).not.toBe(r.buttons[0].id);
    expect(r.buttons[1].actions[2]).toEqual({ type: "add_note", text: "oi" });
  });

  it("mantém id informado", async () => {
    const r = await validateButtonsInput([{ ...custom("a"), id: "keep1" }]);
    expect(r.ok && r.buttons[0].id).toBe("keep1");
  });

  it("regenera id informado com mais de 64 caracteres", async () => {
    const long = "x".repeat(65);
    const r = await validateButtonsInput([{ ...custom("a"), id: long }, { ...custom("b"), id: "y".repeat(64) }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.buttons[0].id).not.toBe(long);
    expect(r.buttons[0].id.length).toBeLessThanOrEqual(64);
    expect(r.buttons[1].id).toBe("y".repeat(64));
  });

  it("lista vazia é válida; não-array é inválido", async () => {
    expect(await validateButtonsInput([])).toEqual({ ok: true, buttons: [] });
    expect((await validateButtonsInput("x")).ok).toBe(false);
  });
});

describe("reply id", () => {
  it("ida e volta", () => {
    const id = buildButtonReplyId("b1", "p1", "d1");
    expect(id).toBe("pm:b1:p1:d1");
    expect(parseButtonReplyId(id)).toEqual({ buttonId: "b1", productId: "p1", dealId: "d1" });
  });

  it("rejeita formatos inválidos", () => {
    expect(parseButtonReplyId("abc")).toBeNull();
    expect(parseButtonReplyId(null)).toBeNull();
    expect(parseButtonReplyId(undefined)).toBeNull();
    expect(parseButtonReplyId("pm:a:b")).toBeNull();
    expect(parseButtonReplyId("pm:a:b:c:d")).toBeNull();
    expect(parseButtonReplyId("xx:a:b:c")).toBeNull();
    expect(parseButtonReplyId("pm::b:c")).toBeNull();
  });
});

describe("buttonsForProduct / defaults / parseStored", () => {
  it("remove grade quando sem grade", () => {
    const btns = [...defaultCourseButtons(), { id: "c", label: "Quero", kind: "custom" as const, actions: [] }];
    expect(buttonsForProduct(btns, false).map((b) => b.id)).toEqual(["c"]);
    expect(buttonsForProduct(btns, true)).toHaveLength(2);
  });

  it("defaultCourseButtons", () => {
    const [b] = defaultCourseButtons();
    expect(b.kind).toBe("grade");
    expect(b.label).toBe(GRADE_BUTTON_LABEL);
    expect(b.actions).toEqual([]);
  });

  it("parseStoredButtons descarta inválidos", () => {
    const out = parseStoredButtons([
      { id: "a", label: "Ok", kind: "custom", actions: [{ type: "add_tag", tagId: "t" }, { type: "zzz" }] },
      { id: "", label: "Sem id", kind: "custom", actions: [] },
      { id: "b", label: "", kind: "custom", actions: [] },
      "lixo",
    ]);
    expect(out).toEqual([
      { id: "a", label: "Ok", kind: "custom", actions: [{ type: "add_tag", tagId: "t" }] },
    ]);
    expect(parseStoredButtons(null)).toEqual([]);
  });
});
