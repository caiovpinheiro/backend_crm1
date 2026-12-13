import { clearLoginLockout } from "@/lib/auth/lockout";
import { generateNumericCode, hashSecret } from "@/lib/auth/token-hash";
import { invalidateCorsTenantOrigin } from "@/lib/cache/keys";
import { sendVerifyEmail } from "@/lib/mail/send";
import { prismaBase } from "@/lib/prisma-base";
import { consumeRateLimit, hashRateLimitId } from "@/lib/rate-limit";
import { buildTenantUrl } from "@/lib/tenant-url";

const TTL_MS = 30 * 60 * 1000;

export async function issueEmailVerification(input: {
  userId: string;
  email: string;
  organizationName?: string;
  /** Página onde digitar o código (o e-mail passa a trazer o link). */
  verifyUrl?: string;
}): Promise<{ sent: boolean }> {
  const { raw, hash } = generateNumericCode(6);
  const now = new Date();
  await prismaBase.emailVerificationToken.updateMany({
    where: { userId: input.userId, usedAt: null },
    data: { usedAt: now },
  });
  await prismaBase.emailVerificationToken.create({
    data: {
      userId: input.userId,
      codeHash: hash,
      expiresAt: new Date(now.getTime() + TTL_MS),
    },
  });
  const mail = await sendVerifyEmail({
    to: input.email,
    code: raw,
    organizationName: input.organizationName,
    verifyUrl: input.verifyUrl,
  });
  return { sent: mail.sent };
}

/**
 * Reenvio disparado pelo LOGIN: senha correta, e-mail não confirmado.
 *
 * O login responde a mesma falha genérica de senha errada (não revela que
 * a conta existe), então a tela não pode mais mandar a pessoa para a
 * verificação. Quem resolve é este e-mail: código novo + link da página
 * de confirmação. Roda em segundo plano (`runInBackground`), com teto por
 * usuário (`auth.verify-resend`, 3/h) — estourado, só não envia.
 */
export async function resendVerificationOnLogin(input: {
  userId: string;
}): Promise<{ sent: boolean }> {
  const decision = await consumeRateLimit(
    `user:${input.userId}:auth.verify-resend`,
    "auth.verify-resend",
  );
  if (!decision.allowed) return { sent: false };

  const user = await prismaBase.user.findUnique({
    where: { id: input.userId },
    select: {
      id: true,
      email: true,
      type: true,
      isErased: true,
      emailVerifiedAt: true,
      organization: { select: { name: true, slug: true } },
    },
  });
  if (!user || user.type !== "HUMAN" || user.isErased || user.emailVerifiedAt) {
    return { sent: false };
  }

  const slug = user.organization?.slug;
  return issueEmailVerification({
    userId: user.id,
    email: user.email,
    organizationName: user.organization?.name,
    verifyUrl: slug
      ? `${buildTenantUrl(slug)}/verify-email?email=${encodeURIComponent(user.email)}`
      : undefined,
  });
}

const GENERIC_OK = { ok: true as const };

export const VERIFY_ATTEMPTS_EXCEEDED =
  "Muitas tentativas de código. Aguarde alguns minutos e peça um novo código.";

/** "Reenviar código" e "Esqueci a senha": teto por e-mail (hash), por hora. */
export async function authMailAllowed(email: string): Promise<boolean> {
  const d = await consumeRateLimit(
    `email:${hashRateLimitId(email.trim().toLowerCase())}:auth.mail`,
    "auth.mail.email",
  );
  return d.allowed;
}

export async function resendEmailVerification(input: {
  email: string;
  organizationSlug?: string | null;
}): Promise<{ ok: true }> {
  const email = input.email.trim().toLowerCase();
  if (!email.includes("@")) return GENERIC_OK;
  // Teto por e-mail (Etapa 2.1): o teto por IP não segura bombardeio da
  // caixa de alguém a partir de vários IPs. Estourado, só não envia.
  if (!(await authMailAllowed(email))) return GENERIC_OK;

  const user = await prismaBase.user.findFirst({
    where: {
      email,
      type: "HUMAN",
      isErased: false,
      emailVerifiedAt: null,
      ...(input.organizationSlug
        ? { organization: { slug: input.organizationSlug } }
        : {}),
    },
    select: {
      id: true,
      email: true,
      organization: { select: { name: true } },
    },
  });
  if (!user) return GENERIC_OK;

  await issueEmailVerification({
    userId: user.id,
    email: user.email,
    organizationName: user.organization?.name,
  });
  return GENERIC_OK;
}

export async function confirmEmailVerification(input: {
  email: string;
  code: string;
  organizationSlug?: string | null;
}): Promise<{ userId: string; email: string }> {
  const email = input.email.trim().toLowerCase();
  const code = input.code.trim().replace(/\s/g, "");
  if (!email.includes("@") || !/^\d{6}$/.test(code)) {
    throw new Error("Código inválido.");
  }
  // Tentativas por e-mail na vida do código (Etapa 2.1): 6 dígitos com o
  // teto só por IP caem com IPs variados. Conta acerto e erro.
  const attempt = await consumeRateLimit(
    `email:${hashRateLimitId(email)}:auth.verify-code`,
    "auth.verify-code",
  );
  if (!attempt.allowed) {
    throw new Error(VERIFY_ATTEMPTS_EXCEEDED);
  }

  const user = await prismaBase.user.findFirst({
    where: {
      email,
      type: "HUMAN",
      isErased: false,
      ...(input.organizationSlug
        ? { organization: { slug: input.organizationSlug } }
        : {}),
    },
    select: {
      id: true,
      email: true,
      emailVerifiedAt: true,
      organization: { select: { slug: true } },
    },
  });
  if (!user) throw new Error("Código inválido.");
  if (user.emailVerifiedAt) {
    return { userId: user.id, email: user.email };
  }

  const codeHash = hashSecret(code);
  const token = await prismaBase.emailVerificationToken.findFirst({
    where: {
      userId: user.id,
      codeHash,
      usedAt: null,
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (!token) throw new Error("Código inválido ou expirado.");

  await prismaBase.$transaction(async (tx) => {
    await tx.emailVerificationToken.update({
      where: { id: token.id },
      data: { usedAt: new Date() },
    });
    await tx.user.update({
      where: { id: user.id },
      // O código chegou na caixa do titular: login liberado E posse comprovada.
      data: { emailVerifiedAt: new Date(), emailOwnershipVerifiedAt: new Date() },
    });
  });
  // Tentativas de login antes de confirmar contam como falha (resposta
  // genérica); confirmado o e-mail, o titular não pode ficar bloqueado.
  await clearLoginLockout(user.email);

  // O subdomínio da org só vira origem confiável no CORS com admin
  // verificado — descarta o "não confiável" que possa estar em cache.
  await invalidateCorsTenantOrigin(user.organization?.slug);

  return { userId: user.id, email: user.email };
}
