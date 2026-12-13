import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..");

/** Meta e Baileys tratam survey_answer como a cortesia: fica na conversa encerrada (sem ticket, sem IA, sem fluxo). */
describe("handlers de entrada", () => {
  for (const file of ["lib/meta-webhook/handler.ts", "workers/baileys/message-handler.ts"]) {
    it(`${file}: survey_answer devolve a conversa encerrada com a marca de cortesia`, () => {
      const src = readFileSync(join(root, file), "utf8");
      expect(src).toContain('postClose?.kind === "courtesy" || postClose?.kind === "survey_answer"');
      // A marca que corta push, fluxo, gatilho e IA é a mesma da cortesia.
      expect(src).toContain("postCloseCourtesy: true as const");
    });
  }
});
