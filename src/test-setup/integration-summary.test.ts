import { describe, expect, it } from "vitest";

import { evaluate } from "../../scripts/ci/integration-summary.mjs";

const budget = { maxSkipped: 15, allowedSkippedFiles: ["/x/src/a.integration.test.ts".replace("/x/", "")] };

function file(name: string, statuses: string[]) {
  return { name: `/repo/${name}`, assertionResults: statuses.map((status) => ({ status })) };
}
function report(files: ReturnType<typeof file>[]) {
  const n = files.flatMap((f) => f.assertionResults).filter((t) => t.status === "skipped" || t.status === "pending").length;
  return { testResults: files, numPendingTests: n };
}

describe("integration-summary: portão de pulados", () => {
  it("dentro do teto e com arquivo inteiro pulado permitido passa", () => {
    const r = evaluate(
      report([file("src/a.integration.test.ts", Array(12).fill("skipped")), file("src/b.test.ts", ["passed", "skipped", "skipped", "skipped", "todo"])]),
      budget,
    );
    expect(r.totalSkipped).toBe(15);
    expect(r.problems).toEqual([]);
  });

  it("acima do teto falha", () => {
    const r = evaluate(report([file("src/b.test.ts", ["passed", ...Array(16).fill("skipped")])]), budget);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/acima do teto 15/);
  });

  it("arquivo inteiro pulado fora da lista permitida falha, mesmo dentro do teto", () => {
    const r = evaluate(report([file("src/novo.integration.test.ts", ["skipped", "skipped"])]), budget);
    expect(r.totalSkipped).toBe(2);
    expect(r.problems).toEqual(["arquivo de teste inteiro pulado fora da lista permitida: src/novo.integration.test.ts"]);
  });

  it("arquivo só com todo não conta como pulado inteiro", () => {
    const r = evaluate(report([file("src/t.test.ts", ["todo"])]), budget);
    expect(r.problems).toEqual([]);
  });
});
