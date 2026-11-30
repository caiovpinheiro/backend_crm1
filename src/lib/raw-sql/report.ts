/**
 * Relatório Markdown do inventário de SQL cru (E2.2a).
 *
 * Determinístico: sem data e sem número de linha (usa arquivo + função),
 * para que `raw-sql-gate.test.ts` possa exigir que `docs/inventario-sql-cru.md`
 * esteja em dia sem quebrar a cada linha deslocada. A fonte de verdade da
 * catraca é `raw-sql-exceptions.json`; este documento é o relatório de
 * revisão: consulta nova, anotação nova ou exceção nova muda o documento e
 * aparece no diff do PR.
 */
import {
  PRAZOS,
  type GateResult,
  type RawSqlCall,
  type RawSqlExceptionsFile,
} from "@/lib/raw-sql/inventory";

export const INVENTORY_DOC = "docs/inventario-sql-cru.md";

function countBy<T>(xs: T[], key: (x: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return new Map([...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

function table(headers: string[], rows: (string | number)[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `|${headers.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

const CLASSES = ["org_no_texto", "sem_org_no_texto", "catalogo_ou_ddl"] as const;

export function renderInventoryMarkdown(
  calls: RawSqlCall[],
  exc: RawSqlExceptionsFile,
  gate: GateResult,
): string {
  const scoped = calls.filter((c) => !c.viaWrapper);
  const motor = scoped.filter((c) => c.motor);
  const files = new Set(scoped.map((c) => c.file));
  const motorFiles = new Set(motor.map((c) => c.file));
  const byClass = (xs: RawSqlCall[]) => countBy(xs, (c) => c.classe);
  const all = byClass(scoped);
  const mot = byClass(motor);

  const out: string[] = [];
  out.push("# Inventário de SQL cru (E2.2a)");
  out.push("");
  out.push(
    "Gerado por `npx tsx scripts/raw-sql-inventory.ts --write`; o CI falha se este arquivo divergir do código (`raw-sql-gate.test.ts`). Fonte: AST do TypeScript sobre `src/` (sem testes, `src/test-setup` e `src/generated`). Fonte de verdade da catraca: `src/lib/raw-sql/raw-sql-exceptions.json`.",
  );
  out.push("");
  out.push(
    "**Limite.** A classificação é textual. `org_no_texto` quer dizer que a organização aparece no SQL ou numa interpolação, não que a consulta esteja isolada. O invólucro (`queryRawForOrg`/`executeRawForOrg`) só prova que a organização é PARÂMETRO da consulta; não prova filtro. Isolamento só se prova com o teste cruzado entre duas organizações (E2.2b). A fonte do identificador é heurística.",
  );
  out.push("");
  out.push("## Totais");
  out.push("");
  out.push(
    table(
      ["Recorte", "Chamadas", "Arquivos"],
      [
        ["`src/` inteiro", scoped.length, files.size],
        ["Motor de IA (`src/services/ai-v2`, `src/services/ai`)", motor.length, motorFiles.size],
      ],
    ),
  );
  out.push("");
  out.push(table(["Classe", "`src/`", "Motor"], CLASSES.map((k) => [k, all.get(k) ?? 0, mot.get(k) ?? 0])));
  out.push("");
  out.push(table(["Via", "Chamadas"], [...countBy(scoped, (c) => c.via)]));
  out.push("");
  out.push(table(["Método", "Chamadas"], [...countBy(scoped, (c) => c.method)]));
  out.push("");
  out.push("### Fonte dos identificadores (consultas sem org no texto)");
  out.push("");
  out.push(
    "Uma consulta pode ter mais de uma fonte, então a soma passa do total. `outro` = a heurística não decidiu; revisão manual na E2.2b.",
  );
  out.push("");
  const semOrg = scoped.filter((c) => c.classe === "sem_org_no_texto");
  const src = (xs: RawSqlCall[]) => xs.flatMap((c) => (c.idSources.length ? c.idSources : ["nenhum"]));
  const srcAll = countBy(src(semOrg), (s) => s);
  const srcMot = countBy(src(semOrg.filter((c) => c.motor)), (s) => s);
  out.push(table(["Fonte (heurística)", "`src/`", "Motor"], [...srcAll].map(([k, v]) => [k, v, srcMot.get(k) ?? 0])));
  out.push("");
  out.push("## Lista de exceções");
  out.push("");
  const g = countBy(exc.entries, (e) => e.grupo);
  out.push(
    `${exc.total} consultas existentes. Prazo vencido ${exc.prazoBloqueante ? "**quebra o CI**" : "é listado e **não** quebra o CI (`prazoBloqueante: false`, até decisão do dono)"}.`,
  );
  out.push("");
  out.push(
    table(
      ["Grupo", "Critério", "Prazo provisório", "Consultas"],
      [
        ["G1", "motor, sem org no texto, lê dado pessoal ou conversa", PRAZOS.G1, g.get("G1") ?? 0],
        ["G2", "motor, sem org no texto, outras tabelas", PRAZOS.G2, g.get("G2") ?? 0],
        ["G3", "fora do motor, sem org no texto, lê dado pessoal", PRAZOS.G3, g.get("G3") ?? 0],
        ["G4", "org no texto, catálogo/DDL e demais", PRAZOS.G4, g.get("G4") ?? 0],
      ],
    ),
  );
  out.push("");
  out.push("## Aceitas fora da lista");
  out.push("");
  out.push("Toda anotação `raw-sql-revisado:` e todo uso do invólucro aparecem aqui: são o que o revisor do PR precisa ler.");
  out.push("");
  const accepted = [...gate.annotated, ...scoped.filter((c) => c.via === "involucro" && c.annotation === null)];
  out.push(
    accepted.length
      ? table(
          ["Arquivo", "Função", "Via", "Tabelas", "Motivo"],
          accepted
            .sort((a, b) => a.file.localeCompare(b.file) || a.enclosing.localeCompare(b.enclosing))
            .map((c) => [
              `\`${c.file}\``,
              `\`${c.enclosing}\``,
              c.via,
              c.tables.map((t) => `\`${t}\``).join(", ") || "—",
              c.annotation ?? "invólucro, sem dado pessoal",
            ]),
        )
      : "Nenhuma.",
  );
  out.push("");
  out.push("## Por arquivo");
  out.push("");
  out.push(
    table(
      ["Arquivo", "Total", "Org no texto", "Sem org", "Catálogo/DDL", "Motor"],
      [...files].sort().map((f) => {
        const cs = scoped.filter((c) => c.file === f);
        const n = (k: string) => cs.filter((c) => c.classe === k).length;
        return [`\`${f}\``, cs.length, n("org_no_texto"), n("sem_org_no_texto"), n("catalogo_ou_ddl"), cs[0].motor ? "sim" : ""];
      }),
    ),
  );
  out.push("");
  out.push("## Consultas sem organização no texto");
  out.push("");
  out.push("Motor primeiro (G1 e G2), depois o resto. A linha atual está em `raw-sql-exceptions.json`.");
  out.push("");
  const ordered = [...semOrg].sort(
    (a, b) =>
      Number(b.motor) - Number(a.motor) ||
      Number(b.personalData) - Number(a.personalData) ||
      a.file.localeCompare(b.file) ||
      a.enclosing.localeCompare(b.enclosing) ||
      a.fingerprint.localeCompare(b.fingerprint),
  );
  out.push(
    table(
      ["Arquivo", "Função", "Tipo", "Tabelas", "Dado pessoal", "Fonte do id"],
      ordered.map((c) => [
        `\`${c.file}\``,
        `\`${c.enclosing}\``,
        c.statement,
        c.tables.map((t) => `\`${t}\``).join(", ") || (c.dynamicSql ? "(SQL dinâmico)" : "—"),
        c.personalData ? "sim" : "",
        c.idSources.join(", ") || "—",
      ]),
    ),
  );
  out.push("");
  return out.join("\n");
}
