/**
 * Variável única dos testes de integração com Postgres: `INTEGRATION_PG=1`.
 *
 * Antes, cada teste tinha o seu portão (`CORPUS_PG_URL`, `LINEAGE_PG_URL`,
 * `PRIVACY_SYNTHETIC_DB`, `OWNERSHIP_SYNTHETIC_DB`, `CROSSORG_SYNTHETIC_DB`, `RETORNO_HUMANO_SYNTHETIC_DB`,
 * ou só um `DATABASE_URL` local). Com `INTEGRATION_PG=1` este setup liga todos
 * de uma vez, a partir do `DATABASE_URL` — que PRECISA ser localhost e com
 * nome de banco terminado em `_test` (as mesmas travas do
 * `scripts/ci/migrate-test-db.sh`). Fora disso, não faz nada.
 *
 * Redis: `INTEGRATION_REDIS_URL` (localhost) liga os testes com Redis real
 * (`PROACTIVE_REDIS_TEST_URL`, `E06_REDIS_URL`). Os testes de Redis do Stripe
 * ainda exigem o Postgres seguro acima.
 *
 * Compatibilidade: as variáveis antigas continuam valendo e nunca são
 * sobrescritas; sem `INTEGRATION_PG`, o comportamento é o de sempre.
 */

/** Portões `*_SYNTHETIC_DB` ligados por INTEGRATION_PG=1 (um teste novo com portão próprio precisa entrar aqui; há um teste-guarda). */
export const SYNTHETIC_DB_GATES = [
  "PRIVACY_SYNTHETIC_DB",
  "OWNERSHIP_SYNTHETIC_DB",
  "CROSSORG_SYNTHETIC_DB",
  "RETORNO_HUMANO_SYNTHETIC_DB",
  "COVERAGE_SYNTHETIC_DB",
] as const;

export function isIntegrationPgSafeUrl(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  try {
    const u = new URL(url);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "::1";
    return local && u.pathname.replace(/^\//, "").endsWith("_test");
  } catch {
    return false;
  }
}

export function applyIntegrationPgEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.INTEGRATION_PG !== "1") return false;
  const url = env.DATABASE_URL;
  if (!isIntegrationPgSafeUrl(url)) return false;
  const set = (k: string, v: string) => {
    if (!env[k]) env[k] = v;
  };
  set("CORPUS_PG_URL", url!);
  set("LINEAGE_PG_URL", url!);
  for (const k of SYNTHETIC_DB_GATES) set(k, "1");
  return true;
}

export function applyIntegrationRedisEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const url = env.INTEGRATION_REDIS_URL;
  if (!url?.trim()) return false;
  try {
    const h = new URL(url).hostname;
    if (h !== "localhost" && h !== "127.0.0.1" && h !== "[::1]" && h !== "::1") return false;
  } catch {
    return false;
  }
  for (const k of ["PROACTIVE_REDIS_TEST_URL", "E06_REDIS_URL"]) if (!env[k]) env[k] = url;
  return true;
}

applyIntegrationPgEnv();
applyIntegrationRedisEnv();
