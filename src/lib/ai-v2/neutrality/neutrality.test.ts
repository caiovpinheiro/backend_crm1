/* eslint-disable no-console -- avisos de neutralidade (comentarios/folga) sao so console por desenho */
/**
 * Neutralidade de produto: o motor (IA, distribuicao, automacao, webhook) nao pode
 * carregar vocabulario de uma organizacao/segmento no codigo executavel. Termos de
 * dominio e textos ao cliente vem de configuracao com padrao neutro.
 *
 * Lista de termos e excecoes justificadas: config/neutrality-terms.json.
 * - Ocorrencia nova (arquivo/termo fora da lista, ou acima de `max`) FALHA.
 * - Excecao vencida (prazo) FALHA; a 30 dias ou menos do prazo so avisa; excecao sobrando so avisa.
 * - Comentarios so geram aviso no console.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { countBy, deadlineStatus, scanRepo, scanText, splitCodeAndComments, compileTerms, type NeutralityConfig } from "./neutrality-scan";

const ROOT = path.resolve(__dirname, "../../../..");
const config = JSON.parse(
  fs.readFileSync(path.join(ROOT, "config/neutrality-terms.json"), "utf8"),
) as NeutralityConfig;

describe("neutralidade de produto no motor", () => {
  const { code, comments } = scanRepo(ROOT, config);
  const found = countBy(code);

  it("a configuracao e valida", () => {
    expect(config.termos.length).toBeGreaterThan(0);
    for (const t of config.termos) expect(() => new RegExp(t.padrao, t.flags)).not.toThrow();
    const ids = new Set(config.termos.map((t) => t.id));
    for (const e of config.excecoes) {
      expect(ids.has(e.termo), `termo desconhecido na excecao: ${e.termo}`).toBe(true);
      expect(e.justificativa.trim().length, `${e.arquivo}/${e.termo} sem justificativa`).toBeGreaterThan(10);
      expect(e.prazo, `${e.arquivo}/${e.termo} sem prazo valido`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(fs.existsSync(path.join(ROOT, e.arquivo)), `arquivo inexistente: ${e.arquivo}`).toBe(true);
    }
  });

  it("nenhum termo proibido novo no codigo executavel (comentarios e testes ignorados)", () => {
    const allowed = new Map(config.excecoes.map((e) => [`${e.arquivo}::${e.termo}`, e.max]));
    const violations: string[] = [];
    for (const [key, n] of found) {
      const max = allowed.get(key) ?? 0;
      if (n > max) {
        const [arquivo, termo] = key.split("::");
        const linhas = code.filter((h) => h.arquivo === arquivo && h.termo === termo).map((h) => h.linha);
        violations.push(`${arquivo} termo=${termo} ocorrencias=${n} permitido=${max} linhas=${linhas.slice(0, 8).join(",")}`);
      }
    }
    expect(violations, `Vies de produto novo. Use configuracao/vocabulario neutro ou justifique em config/neutrality-terms.json:\n${violations.join("\n")}`).toEqual([]);
  });

  it("prazos escalonados (nao vencem todos no mesmo dia)", () => {
    const prazos = new Set(config.excecoes.map((e) => e.prazo));
    expect(prazos.size).toBeGreaterThanOrEqual(3);
  });

  it("nenhuma excecao esta vencida (aviso 30 dias antes)", () => {
    const hoje = new Date().toISOString().slice(0, 10);
    const ativas = config.excecoes.filter((e) => (found.get(`${e.arquivo}::${e.termo}`) ?? 0) > 0);
    const aVencer = ativas.filter((e) => deadlineStatus(e.prazo, hoje) === "a-vencer");
    if (aVencer.length) {
      console.warn(`[neutralidade] ${aVencer.length} excecao(oes) vencem em ate 30 dias: ` + aVencer.map((e) => `${e.arquivo}::${e.termo} (${e.prazo})`).join(", "));
    }
    const vencidas = ativas.filter((e) => deadlineStatus(e.prazo, hoje) === "vencida");
    expect(vencidas.map((e) => `${e.arquivo}::${e.termo} (prazo ${e.prazo})`)).toEqual([]);
  });

  it("deadlineStatus: vencida, a vencer em 30 dias, ok", () => {
    expect(deadlineStatus("2027-01-09", "2027-01-10")).toBe("vencida");
    expect(deadlineStatus("2027-01-10", "2027-01-10")).toBe("a-vencer");
    expect(deadlineStatus("2027-02-09", "2027-01-10")).toBe("a-vencer");
    expect(deadlineStatus("2027-02-10", "2027-01-10")).toBe("ok");
  });

  it("avisa (sem falhar) excecoes sobrando e termos em comentarios", () => {
    const sobrando = config.excecoes.filter((e) => (found.get(`${e.arquivo}::${e.termo}`) ?? 0) < e.max);
    if (sobrando.length) {
      console.warn(`[neutralidade] ${sobrando.length} excecao(oes) com folga; reduza o max: ` + sobrando.map((e) => `${e.arquivo}::${e.termo}`).join(", "));
    }
    const porTermo = new Map<string, number>();
    for (const h of comments) porTermo.set(h.termo, (porTermo.get(h.termo) ?? 0) + 1);
    if (porTermo.size) {
      console.warn("[neutralidade] termos em comentarios (apenas aviso): " + [...porTermo].map(([t, n]) => `${t}=${n}`).join(" "));
    }
    expect(true).toBe(true);
  });

  describe("scanner", () => {
    const terms = compileTerms([{ id: "t", padrao: "\\bproibido\\b", flags: "i" }]);
    it("ignora comentarios de linha e de bloco, pega strings e templates", () => {
      const src = [
        "// proibido em comentario",
        "/* proibido\n em bloco */",
        'const a = "proibido em string";',
        "const b = `x ${1} proibido`;",
        "const c = 1; // proibido no fim",
      ].join("\n");
      const s = splitCodeAndComments(src);
      const hits = scanText(s.code, terms, "x.ts");
      expect(hits.map((h) => h.linha)).toEqual([4, 5]);
      expect(scanText(s.comments, terms, "x.ts").map((h) => h.linha)).toEqual([1, 2, 6]);
    });
    it("nao se perde depois de regex com barra escapada nem de divisao", () => {
      for (const src of [
        'const re = /\\/\\//g; const t = "proibido";',
        'const re = /\\/\\//g;\nconst t = "proibido";',
        'const x = a / b; const t = "proibido"; // proibido',
        "const re = /[/]proibido/;",
      ]) {
        const s = splitCodeAndComments(src);
        expect(scanText(s.code, terms, "x.ts").length, src).toBe(1);
      }
      const s = splitCodeAndComments('const re = /\\/\\//g; // proibido\nconst ok = 1;');
      expect(scanText(s.code, terms, "x.ts").length).toBe(0);
      expect(scanText(s.comments, terms, "x.ts").length).toBe(1);
    });
    it("marca de instituicao respeita limite de palavra", () => {
      const marca = compileTerms(config.termos.filter((t) => t.id === "instituicao-marca"));
      expect(scanText('const a = "o cruzeiro";', marca, "x.ts").length).toBe(1);
      expect(scanText('const a = "cogna" + "incognato" + "decognaX";', marca, "x.ts").length).toBe(1);
    });
    it("detecta cuid fixo", () => {
      const cuid = compileTerms(config.termos.filter((t) => t.id === "id-cuid-fixo"));
      expect(scanText('const id = "cm1abc2def3ghi4jkl5mno6pq";', cuid, "x.ts").length).toBe(1);
      expect(scanText("const id = 'contactconversationservice';", cuid, "x.ts").length).toBe(0);
    });
  });
});
