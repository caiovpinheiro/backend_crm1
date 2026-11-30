/**
 * Gatilho de teste em `organization_subscriptions` (E0.6), só para Postgres
 * local: conta efeitos COMMITADOS (tabela desfeita em rollback), injeta
 * falha por sequência (sobrevive ao rollback) e segura a transação com
 * `pg_sleep`. Só age sobre as orgs registradas em `<tag>_cfg`. Cada arquivo
 * de teste usa um `tag` próprio (rodam em paralelo).
 */
type Db = typeof import("@/lib/prisma-base")["prismaBase"];

export function dbFaultKit(db: Db, tag: string) {
  if (!/^[a-z0-9_]+$/.test(tag)) throw new Error("tag inválida");
  const t = `e06_${tag}`;
  return {
    async install() {
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS ${t}_seq`);
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS ${t}_cfg (org text PRIMARY KEY, fail_until bigint NOT NULL DEFAULT 0, sleep_ms int NOT NULL DEFAULT 0)`,
      );
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS ${t}_effects (org text NOT NULL, at timestamptz NOT NULL DEFAULT now())`,
      );
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION ${t}_fn() RETURNS trigger AS $$
        DECLARE c ${t}_cfg%ROWTYPE;
        BEGIN
          SELECT * INTO c FROM ${t}_cfg WHERE org = NEW."organizationId";
          IF FOUND THEN
            IF c.sleep_ms > 0 THEN
              -- Marca a sessão para o teste achar ESTA transação (e não a de outro arquivo).
              PERFORM set_config('application_name', '${t}:' || NEW."organizationId", true);
              PERFORM pg_sleep(c.sleep_ms / 1000.0);
            END IF;
            IF nextval('${t}_seq') <= c.fail_until THEN
              RAISE EXCEPTION '${t}: falha injetada';
            END IF;
            INSERT INTO ${t}_effects (org) VALUES (NEW."organizationId");
          END IF;
          RETURN NULL;
        END $$ LANGUAGE plpgsql`);
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${t}_trg ON organization_subscriptions`);
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(
        `CREATE TRIGGER ${t}_trg AFTER INSERT OR UPDATE ON organization_subscriptions
         FOR EACH ROW EXECUTE FUNCTION ${t}_fn()`,
      );
    },
    async uninstall() {
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${t}_trg ON organization_subscriptions`);
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${t}_fn()`);
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS ${t}_cfg, ${t}_effects`);
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${t}_seq`);
    },
    async configure(org: string, opts: { failTimes?: number; sleepMs?: number }) {
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(
        `INSERT INTO ${t}_cfg (org, fail_until, sleep_ms) VALUES ($1, $2, $3)
         ON CONFLICT (org) DO UPDATE SET fail_until = EXCLUDED.fail_until, sleep_ms = EXCLUDED.sleep_ms`,
        org,
        opts.failTimes ?? 0,
        opts.sleepMs ?? 0,
      );
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      await db.$executeRawUnsafe(`SELECT setval('${t}_seq', 1, false)`);
    },
    async effects(org: string): Promise<number> {
      // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
      const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*)::bigint AS n FROM ${t}_effects WHERE org = $1`,
        org,
      );
      return Number(rows[0]?.n ?? 0);
    },
    /** Espera a transação do efeito desta org ficar presa no pg_sleep do gatilho. */
    async waitEffectInFlight(org: string): Promise<number> {
      for (let i = 0; i < 100; i++) {
        // raw-sql-revisado: DDL/DML de teste em Postgres descartável com tabelas e06_* próprias; nunca roda em produção.
        const rows = await db.$queryRawUnsafe<{ pid: number }[]>(
          `SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND state = 'active' AND wait_event = 'PgSleep' AND application_name = $1`,
          `${t}:${org}`,
        );
        if (rows[0]) return rows[0].pid;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("transação do efeito não apareceu");
    },
  };
}
