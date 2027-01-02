import { spawn } from "node:child_process";

import type { Row } from "./tipos";

/**
 * permissao: papel sem leitura da tabela.
 * fuso: a ferramenta não conseguiu fixar o fuso UTC na transação de leitura ou não conseguiu CONFERIR que ele está valendo. As consultas
 * comparam colunas de data sem fuso (Prisma grava em UTC) com `now()`: numa sessão fora de UTC as janelas deslocam. A leitura que depende
 * de data vira "não verificável" (nunca ok, nunca erro silencioso).
 * outro: qualquer outra falha.
 */
export type TipoErroBanco = "permissao" | "fuso" | "outro";

export class ErroBanco extends Error {
  constructor(
    mensagem: string,
    readonly tipo: TipoErroBanco,
  ) {
    super(mensagem);
    this.name = "ErroBanco";
  }
}

export class ConexaoNaoELeituraError extends Error {
  constructor(motivo: string) {
    super(`Recusado: a conexão não é a de leitura (${motivo}). Nada foi executado.`);
    this.name = "ConexaoNaoELeituraError";
  }
}

export interface IdentidadeBanco {
  usuario: string;
  somenteLeitura: string;
  superusuario: boolean;
  permissoesDeEscrita: number;
}

export interface Banco {
  consultar(sql: string, vars?: Record<string, string>): Promise<Row[]>;
  identidade(): Promise<IdentidadeBanco>;
}

export const SERVICO_LEITURA = "crm_leitura";

export function classificarErro(stderr: string): TipoErroBanco {
  // O fuso vem primeiro: a trava de UTC (abaixo) levanta "fuso_nao_utc", e um SET de fuso recusado cita "TimeZone".
  // Só os dois sinais exatos: um erro de SQL que apenas cite "time zone" (tipo timestamptz) continua sendo erro da consulta.
  if (/fuso_nao_utc|(parameter|parâmetro) "TimeZone"/i.test(stderr)) return "fuso";
  return /permission denied|insufficient_privilege|must be owner|SQLSTATE 42501|permissão negada/i.test(stderr) ? "permissao" : "outro";
}

/** Recusa rodar se a conexão não for a de leitura (usuário de leitura, somente leitura, sem escrita). */
export async function garantirLeitura(banco: Banco): Promise<IdentidadeBanco> {
  const id = await banco.identidade();
  if (!/leitura/i.test(id.usuario)) throw new ConexaoNaoELeituraError("o usuário não é de leitura");
  if (id.somenteLeitura !== "on") throw new ConexaoNaoELeituraError("default_transaction_read_only não está ligado");
  if (id.superusuario) throw new ConexaoNaoELeituraError("o usuário é superusuário");
  if (id.permissoesDeEscrita > 0) throw new ConexaoNaoELeituraError("o usuário tem permissão de escrita em tabelas");
  return id;
}

const SQL_IDENTIDADE = `SELECT current_user AS usuario,
       current_setting('default_transaction_read_only') AS somente_leitura,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superusuario,
       (SELECT count(*) FROM information_schema.table_privileges
         WHERE grantee = current_user AND privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')) AS escrita`;

/** Fusos que valem como UTC na conferência (`SHOW timezone` devolve o nome que foi fixado). */
export const FUSOS_UTC: readonly string[] = ["UTC", "Etc/UTC"];

/**
 * Script de uma consulta. Com `conferirFuso` (toda consulta de dados), a transação fixa o fuso UTC e CONFERE antes da consulta: o
 * `DO` aborta o script (ON_ERROR_STOP) se o fuso em vigor não for UTC, então a consulta nem roda. A conferência também sai na saída
 * (`FUSO:`), e quem lê a saída a exige. A identidade (sem data) roda sem isso.
 */
export function montarScript(corpo: string, conferirFuso: boolean): string {
  const fuso = conferirFuso
    ? [
        "SET LOCAL TIME ZONE 'UTC';",
        // Equivale a `SHOW timezone`.
        "SELECT 'FUSO:' || current_setting('TimeZone');",
        `DO $fuso$ BEGIN IF current_setting('TimeZone') NOT IN (${FUSOS_UTC.map((f) => `'${f}'`).join(", ")}) THEN RAISE EXCEPTION 'fuso_nao_utc: %', current_setting('TimeZone'); END IF; END $fuso$;`,
      ]
    : [];
  return [
    "BEGIN READ ONLY;",
    "SET LOCAL statement_timeout = '60s';",
    ...fuso,
    `SELECT 'RESULT:' || coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb)::text FROM (\n${corpo}\n) q;`,
    "COMMIT;",
    "",
  ].join("\n");
}

/** Interpreta a saída do psql. Com `conferirFuso`, sem a linha `FUSO:` em UTC a leitura NÃO vale (erro do tipo fuso). */
export function interpretarSaida(codigo: number, stdout: string, stderr: string, conferirFuso: boolean): Row[] {
  if (codigo !== 0) throw new ErroBanco(stderr.trim().split("\n")[0] || `psql saiu com código ${codigo}`, classificarErro(stderr));
  if (conferirFuso) {
    const f = stdout.split("\n").find((l) => l.startsWith("FUSO:"));
    if (!f) throw new ErroBanco("fuso da sessão não conferido: a saída do psql não trouxe a conferência (SHOW timezone)", "fuso");
    const valor = f.slice("FUSO:".length).trim();
    if (!FUSOS_UTC.includes(valor)) throw new ErroBanco(`fuso da sessão é "${valor.slice(0, 40)}", não UTC`, "fuso");
  }
  const linha = stdout.split("\n").find((l) => l.startsWith("RESULT:"));
  if (!linha) throw new ErroBanco("psql não devolveu resultado", "outro");
  return JSON.parse(linha.slice("RESULT:".length)) as Row[];
}

/**
 * Banco real: psql com o serviço crm_leitura, dentro de BEGIN READ ONLY, uma instrução por chamada, com o fuso fixado em UTC e
 * conferido em cada transação de dados (a sessão do usuário de leitura pode estar em outro fuso).
 */
export class PsqlBanco implements Banco {
  constructor(
    readonly servico: string = SERVICO_LEITURA,
    private readonly timeoutMs = 90_000,
  ) {
    if (servico !== SERVICO_LEITURA) throw new ConexaoNaoELeituraError(`serviço "${servico}" não é ${SERVICO_LEITURA}`);
  }

  consultar(sql: string, vars: Record<string, string> = {}): Promise<Row[]> {
    return this.rodar(sql, vars, true);
  }

  private async rodar(sql: string, vars: Record<string, string>, conferirFuso: boolean): Promise<Row[]> {
    const corpo = sql.replace(/--[^\n]*/g, " ").trim().replace(/;\s*$/, "");
    const script = montarScript(corpo, conferirFuso);
    const args = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"];
    for (const [k, v] of Object.entries(vars)) args.push("-v", `${k}=${v}`);
    args.push(`service=${this.servico}`);
    const { codigo, stdout, stderr } = await executar("psql", args, script, this.timeoutMs);
    return interpretarSaida(codigo, stdout, stderr, conferirFuso);
  }

  async identidade(): Promise<IdentidadeBanco> {
    // A identidade não depende de data: roda sem a trava de fuso (um fuso inconfirmável não impede a recusa de conexão que não é de leitura).
    const [r] = await this.rodar(SQL_IDENTIDADE, {}, false);
    return {
      usuario: String(r?.usuario ?? ""),
      somenteLeitura: String(r?.somente_leitura ?? ""),
      superusuario: r?.superusuario === true,
      permissoesDeEscrita: Number(r?.escrita ?? 1),
    };
  }
}

function executar(
  cmd: string,
  args: string[],
  entrada: string,
  timeoutMs: number,
): Promise<{ codigo: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...process.env, PGCONNECT_TIMEOUT: "10" } });
    let stdout = "";
    let stderr = "";
    const t = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new ErroBanco(`tempo esgotado (${timeoutMs} ms)`, "outro"));
    }, timeoutMs);
    p.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    p.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    p.on("error", (e) => {
      clearTimeout(t);
      reject(new ErroBanco(`não consegui iniciar ${cmd}: ${e.message}`, "outro"));
    });
    p.on("close", (codigo) => {
      clearTimeout(t);
      resolve({ codigo: codigo ?? 1, stdout, stderr });
    });
    p.stdin.end(entrada);
  });
}
