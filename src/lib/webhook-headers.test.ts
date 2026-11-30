/**
 * Headers do step `webhook`: a tela grava lista [{key,value}], configs antigas usam objeto.
 * Antes o executor só lia o objeto e descartava os headers da tela.
 */
import { describe, expect, it } from "vitest";

import { webhookHeaderEntries } from "./webhook-headers";

describe("webhookHeaderEntries", () => {
  it("lista da tela vira pares (o caso que era descartado)", () => {
    expect(webhookHeaderEntries([{ key: "X-Inscricao-Token", value: "abc" }, { key: "Authorization", value: "Bearer {{contact.id}}" }])).toEqual([
      ["X-Inscricao-Token", "abc"],
      ["Authorization", "Bearer {{contact.id}}"],
    ]);
  });

  it("objeto legado continua valendo", () => {
    expect(webhookHeaderEntries({ "X-Api-Key": "k", "": "x", Num: 1 })).toEqual([["X-Api-Key", "k"]]);
  });

  it("ignora linha vazia da tela, chave em branco e valor que não é texto", () => {
    expect(webhookHeaderEntries([{ key: "", value: "" }, { key: "  ", value: "x" }, { key: "A", value: 2 }, null, "x", { key: " B ", value: "" }])).toEqual([["B", ""]]);
  });

  it("nada configurado: lista vazia", () => {
    expect(webhookHeaderEntries(undefined)).toEqual([]);
    expect(webhookHeaderEntries(null)).toEqual([]);
    expect(webhookHeaderEntries("X: y")).toEqual([]);
  });
});
