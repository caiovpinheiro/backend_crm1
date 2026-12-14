/**
 * Piloto externo — cria a empresa do cliente com o cadastro público FECHADO.
 *
 * Cria só a empresa (sem usuário), os papéis padrão e a marca "só
 * credenciais próprias" (`platform.ownCredentialsOnly.orgIds`). Não manda
 * e-mail. Depois, pelo super-admin:
 *   POST /api/admin/organizations/<id>/invite  {"email": "...", "role": "ADMIN"}
 * para o ADMIN do cliente e para cada pessoa da equipe de implantação.
 *
 * Rode de um checkout com o DATABASE_URL de produção (como os diagnósticos):
 *   npx tsx scripts/pilot-create-organization.ts \
 *     --name "Empresa Cliente" --slug cliente --operator voce@bwipo.com
 * `--dry-run` só valida (slug livre e não reservado) e não grava.
 */
import { config as loadEnv } from "dotenv";
import { resolve } from "node:path";

loadEnv({ path: resolve(process.cwd(), ".env.local") });
loadEnv({ path: resolve(process.cwd(), ".env") });

function getArg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const name = getArg("--name") ?? "";
  const slug = (getArg("--slug") ?? "").toLowerCase();
  const operator = getArg("--operator") ?? "";
  const dryRun = process.argv.includes("--dry-run");
  if (!name || !slug || !operator) {
    console.error("Uso: --name <nome> --slug <slug> --operator <e-mail> [--dry-run]");
    process.exit(2);
  }

  const { prismaBase } = await import("@/lib/prisma-base");
  const { isReservedSlug } = await import("@/lib/platform/signup-policy");
  if (dryRun) {
    const taken = await prismaBase.organization.findUnique({ where: { slug }, select: { id: true } });
    console.log(JSON.stringify({ dryRun: true, slug, reserved: isReservedSlug(slug), taken: Boolean(taken) }, null, 2));
    await prismaBase.$disconnect();
    return;
  }

  const { createPilotOrganization } = await import("@/services/platform/pilot-org");
  const res = await createPilotOrganization({ name, slug, operator });
  console.log(JSON.stringify(res, null, 2));
  console.log("\nPróximo passo: convidar o ADMIN do cliente e a equipe (POST /api/admin/organizations/<id>/invite).");
  await prismaBase.$disconnect();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
