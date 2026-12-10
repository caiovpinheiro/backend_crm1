import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { SYNTHETIC_DB_GATES, applyIntegrationPgEnv, applyIntegrationRedisEnv, isIntegrationPgSafeUrl } from "./integration-pg-env";

const mk = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
const URL_OK = "postgresql://ci:ci@localhost:5432/crm_integration_test";

describe("INTEGRATION_PG (variável única)", () => {
  it("sem INTEGRATION_PG não liga nada (comportamento atual)", () => {
    const env = mk({ DATABASE_URL: URL_OK });
    expect(applyIntegrationPgEnv(env)).toBe(false);
    expect(env.CORPUS_PG_URL).toBeUndefined();
    expect(env.PRIVACY_SYNTHETIC_DB).toBeUndefined();
  });

  it("com INTEGRATION_PG=1 e banco local _test liga todos os portões antigos", () => {
    const env = mk({ DATABASE_URL: URL_OK, INTEGRATION_PG: "1" });
    expect(applyIntegrationPgEnv(env)).toBe(true);
    expect(env.CORPUS_PG_URL).toBe(URL_OK);
    expect(env.LINEAGE_PG_URL).toBe(URL_OK);
    expect(env.PRIVACY_SYNTHETIC_DB).toBe("1");
    expect(env.OWNERSHIP_SYNTHETIC_DB).toBe("1");
    expect(env.CROSSORG_SYNTHETIC_DB).toBe("1");
    expect(env.RETORNO_HUMANO_SYNTHETIC_DB).toBe("1");
  });

  it("recusa banco remoto ou sem sufixo _test", () => {
    for (const url of [
      "postgresql://u:p@db.exemplo.invalid:5432/crm_test",
      "postgresql://u:p@localhost:5432/crm",
      "não é url",
      "",
    ]) {
      const env = mk({ DATABASE_URL: url, INTEGRATION_PG: "1" });
      expect(isIntegrationPgSafeUrl(url)).toBe(false);
      expect(applyIntegrationPgEnv(env)).toBe(false);
      expect(env.CORPUS_PG_URL).toBeUndefined();
    }
  });

  it("variável antiga já definida nunca é sobrescrita", () => {
    const env = mk({
      DATABASE_URL: URL_OK,
      INTEGRATION_PG: "1",
      CORPUS_PG_URL: "postgresql://x@localhost/outro_test",
      PRIVACY_SYNTHETIC_DB: "0",
    });
    applyIntegrationPgEnv(env);
    expect(env.CORPUS_PG_URL).toBe("postgresql://x@localhost/outro_test");
    expect(env.PRIVACY_SYNTHETIC_DB).toBe("0");
  });

  it("Redis: só localhost", () => {
    const ok = mk({ INTEGRATION_REDIS_URL: "redis://localhost:6379" });
    expect(applyIntegrationRedisEnv(ok)).toBe(true);
    expect(ok.PROACTIVE_REDIS_TEST_URL).toBe("redis://localhost:6379");
    expect(ok.E06_REDIS_URL).toBe("redis://localhost:6379");
    const remoto = mk({ INTEGRATION_REDIS_URL: "redis://redis.exemplo.invalid:6379" });
    expect(applyIntegrationRedisEnv(remoto)).toBe(false);
    expect(remoto.PROACTIVE_REDIS_TEST_URL).toBeUndefined();
  });

  it("trava: todo portão process.env.*_SYNTHETIC_DB dos testes está coberto pelo INTEGRATION_PG", () => {
    const found = new Set<string>();
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules") continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.test\.ts$/.test(name) && name !== "integration-pg-env.test.ts") {
          for (const m of readFileSync(p, "utf8").matchAll(/process\.env\.([A-Z0-9_]+_SYNTHETIC_DB)\b/g)) found.add(m[1]);
        }
      }
    };
    walk(join(process.cwd(), "src"));
    expect(found.size).toBeGreaterThan(0);
    const covered = new Set<string>(SYNTHETIC_DB_GATES);
    expect([...found].filter((k) => !covered.has(k))).toEqual([]);
  });
});
