import { spawn } from "node:child_process";

import type { Row } from "./tipos";

export type TipoErroBanco = "permissao" | "outro";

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
  return /permission denied|insufficient_privilege|must be owner|SQLSTATE 42501|permissão negada/i.test(stderr)
    ? "permissao"
    : "outro";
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

/** Banco real: psql com o serviço crm_leitura, dentro de BEGIN READ ONLY, uma instrução por chamada. */
export class PsqlBanco implements Banco {
  constructor(
    readonly servico: string = SERVICO_LEITURA,
    private readonly timeoutMs = 90_000,
  ) {
    if (servico !== SERVICO_LEITURA) throw new ConexaoNaoELeituraError(`serviço "${servico}" não é ${SERVICO_LEITURA}`);
  }

  async consultar(sql: string, vars: Record<string, string> = {}): Promise<Row[]> {
    const corpo = sql.replace(/--[^\n]*/g, " ").trim().replace(/;\s*$/, "");
    const script = [
      "BEGIN READ ONLY;",
      "SET LOCAL statement_timeout = '60s';",
      `SELECT 'RESULT:' || coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb)::text FROM (\n${corpo}\n) q;`,
      "COMMIT;",
      "",
    ].join("\n");
    const args = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"];
    for (const [k, v] of Object.entries(vars)) args.push("-v", `${k}=${v}`);
    args.push(`service=${this.servico}`);
    const { codigo, stdout, stderr } = await executar("psql", args, script, this.timeoutMs);
    if (codigo !== 0) throw new ErroBanco(stderr.trim().split("\n")[0] || `psql saiu com código ${codigo}`, classificarErro(stderr));
    const linha = stdout.split("\n").find((l) => l.startsWith("RESULT:"));
    if (!linha) throw new ErroBanco("psql não devolveu resultado", "outro");
    return JSON.parse(linha.slice("RESULT:".length)) as Row[];
  }

  async identidade(): Promise<IdentidadeBanco> {
    const [r] = await this.consultar(SQL_IDENTIDADE);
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
