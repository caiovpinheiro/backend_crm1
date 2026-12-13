/**
 * Etapa 2.1 — proteção do cadastro público, do envio transacional, do
 * código de verificação e dos convites. Rate-limit REAL (memória do Vitest);
 * banco e envio falsos.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  signup: vi.fn(),
  sendMail: vi.fn(),
  userFindFirst: vi.fn(),
  tokenFindFirst: vi.fn(),
  orgFindUnique: vi.fn(),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    systemSetting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        mocks.settings.has(where.key) ? { value: mocks.settings.get(where.key) } : null,
    },
    user: { findFirst: mocks.userFindFirst },
    emailVerificationToken: { findFirst: mocks.tokenFindFirst },
    organization: { findUnique: mocks.orgFindUnique },
  },
}));
vi.mock("@/services/onboarding", () => ({ signupOrganizationWithAdmin: mocks.signup }));
vi.mock("@/lib/mail/transport", () => ({
  MailNotConfiguredError: class extends Error {},
  sendMail: mocks.sendMail,
}));
vi.mock("@/lib/rate-limit-reject-log", () => ({ logRateLimitReject: () => undefined }));

import {
  isEmailDomainBlocked,
  isReservedSlug,
  parseDomainList,
  verifyCaptcha,
} from "@/lib/platform/signup-policy";
import { resetRateLimitersForTests } from "@/lib/rate-limit";

let ipSeq = 0;
function signupRequest(body: Record<string, unknown>, ip?: string): Request {
  ipSeq += 1;
  return new Request("http://localhost/api/signup", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip ?? `198.51.100.${ipSeq % 250}` },
    body: JSON.stringify({
      organizationName: "Empresa",
      slug: `empresa-${ipSeq}`,
      adminName: "Ana",
      adminEmail: `ana${ipSeq}@empresa.com.br`,
      password: "senha-forte-1",
      ...body,
    }),
  });
}

beforeEach(() => {
  resetRateLimitersForTests();
  mocks.settings.clear();
  mocks.signup.mockReset().mockResolvedValue({ organizationId: "o1" });
  mocks.sendMail.mockReset().mockResolvedValue(undefined);
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.SIGNUP_BLOCKED_EMAIL_DOMAINS;
  delete process.env.SIGNUPS_MODE;
  process.env.TRUSTED_PROXY_HOPS = "1";
});
afterEach(() => {
  delete process.env.TRUSTED_PROXY_HOPS;
});

describe("política do cadastro", () => {
  it("slugs reservados incluem infraestrutura e o connect", () => {
    for (const s of ["www", "api", "mcp", "integrations", "admin", "status", "connect", "Connect"]) {
      expect(isReservedSlug(s)).toBe(true);
    }
    expect(isReservedSlug("minha-empresa")).toBe(false);
  });

  it("domínio bloqueado casa o domínio e subdomínios, não sufixo solto", () => {
    const list = parseDomainList("mailinator.com, @tempmail.dev;lixo");
    expect(list).toEqual(["mailinator.com", "tempmail.dev"]);
    expect(isEmailDomainBlocked("x@mailinator.com", list)).toBe(true);
    expect(isEmailDomainBlocked("x@eu.mailinator.com", list)).toBe(true);
    expect(isEmailDomainBlocked("x@notmailinator.com", list)).toBe(false);
  });

  it("captcha desligado sem a chave; ligado exige sucesso da Cloudflare", async () => {
    expect(await verifyCaptcha(null, "1.2.3.4")).toBe(true);
    process.env.TURNSTILE_SECRET_KEY = "segredo";
    const ok = vi.fn(async () => new Response(JSON.stringify({ success: true })));
    const bad = vi.fn(async () => new Response(JSON.stringify({ success: false })));
    const down = vi.fn(async () => { throw new Error("offline"); });
    expect(await verifyCaptcha(null, "1.2.3.4", ok as never)).toBe(false);
    expect(await verifyCaptcha("tok", "1.2.3.4", ok as never)).toBe(true);
    expect(await verifyCaptcha("tok", "1.2.3.4", bad as never)).toBe(false);
    expect(await verifyCaptcha("tok", "1.2.3.4", down as never)).toBe(false);
  });
});

describe("POST /api/signup", () => {
  it("sem chave gravada o cadastro segue aberto (comportamento de antes)", async () => {
    const { POST } = await import("@/app/api/signup/route");
    const res = await POST(signupRequest({}));
    expect(res.status).toBe(201);
    expect(mocks.signup).toHaveBeenCalledTimes(1);
  });

  it("fechado pelo super-admin: 403 sem tocar no serviço", async () => {
    mocks.settings.set("platform.signups.mode", "closed");
    const { POST, GET } = await import("@/app/api/signup/route");
    const res = await POST(signupRequest({}));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("SIGNUPS_CLOSED");
    expect(mocks.signup).not.toHaveBeenCalled();
    expect(await (await GET()).json()).toEqual({ open: false, captchaRequired: false });
  });

  it("valor desconhecido na chave = fechado", async () => {
    mocks.settings.set("platform.signups.mode", "talvez");
    const { POST } = await import("@/app/api/signup/route");
    expect((await POST(signupRequest({}))).status).toBe(403);
  });

  it("domínio de e-mail bloqueado: 400 sem criar empresa", async () => {
    mocks.settings.set("platform.signups.blockedEmailDomains", "mailinator.com");
    const { POST } = await import("@/app/api/signup/route");
    const res = await POST(signupRequest({ adminEmail: "bot@mailinator.com" }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("EMAIL_DOMAIN_BLOCKED");
    expect(mocks.signup).not.toHaveBeenCalled();
  });

  it("captcha ligado e sem token: 400", async () => {
    process.env.TURNSTILE_SECRET_KEY = "segredo";
    const { POST } = await import("@/app/api/signup/route");
    const res = await POST(signupRequest({}));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("CAPTCHA_FAILED");
    expect(mocks.signup).not.toHaveBeenCalled();
  });

  it("mesmo IP: no máximo 5 empresas por dia", async () => {
    const { POST } = await import("@/app/api/signup/route");
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await POST(signupRequest({}, "203.0.113.77"))).status);
    }
    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(statuses[5]).toBe(429);
    expect(mocks.signup).toHaveBeenCalledTimes(5);
  });
});

describe("e-mail transacional", () => {
  it("mesmo destinatário: no máximo 10 por hora; outro destinatário segue", async () => {
    const { sendVerifyEmail } = await import("@/lib/mail/send");
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await sendVerifyEmail({ to: "Vitima@x.com", code: "123456" }));
    expect(results.slice(0, 10).every((r) => r.sent)).toBe(true);
    expect(results[10]).toEqual({ sent: false, reason: "throttled" });
    expect(mocks.sendMail).toHaveBeenCalledTimes(10);
    expect((await sendVerifyEmail({ to: "outra@x.com", code: "1" })).sent).toBe(true);
  });
});

describe("código de verificação", () => {
  it("bloqueia a 11ª tentativa do mesmo e-mail, mesmo com IPs diferentes", async () => {
    mocks.userFindFirst.mockResolvedValue({ id: "u1", email: "a@x.com", emailVerifiedAt: null, organization: { slug: "s" } });
    mocks.tokenFindFirst.mockResolvedValue(null);
    const { confirmEmailVerification, VERIFY_ATTEMPTS_EXCEEDED } = await import("@/services/email-verification");
    for (let i = 0; i < 10; i++) {
      await expect(confirmEmailVerification({ email: "a@x.com", code: "000000" })).rejects.toThrow("Código inválido ou expirado.");
    }
    await expect(confirmEmailVerification({ email: "A@x.com", code: "123456" })).rejects.toThrow(VERIFY_ATTEMPTS_EXCEEDED);
    expect(mocks.tokenFindFirst).toHaveBeenCalledTimes(10);
  });

  it("reenvio por e-mail: no máximo 5 por hora", async () => {
    mocks.userFindFirst.mockResolvedValue(null);
    const { authMailAllowed } = await import("@/services/email-verification");
    const allowed = [];
    for (let i = 0; i < 6; i++) allowed.push(await authMailAllowed("b@x.com"));
    expect(allowed).toEqual([true, true, true, true, true, false]);
  });
});

describe("convites", () => {
  it("teto diário por empresa; o super-admin criando a empresa fica fora", async () => {
    vi.resetModules();
    process.env.INVITES_MAX_PER_ORG_PER_DAY = "2";
    try {
      mocks.userFindFirst.mockResolvedValue({ id: "existe" });
      const { issueOrganizationInvite, INVITE_QUOTA_EXCEEDED } = await import("@/services/invites");
      const base = { organizationId: "org-q", email: "c@x.com", role: "MEMBER" as const, createdById: "admin" };
      // As 2 primeiras passam do teto e param na regra de negócio (já existe conta).
      await expect(issueOrganizationInvite(base)).rejects.toThrow("Já existe uma conta");
      await expect(issueOrganizationInvite(base)).rejects.toThrow("Já existe uma conta");
      await expect(issueOrganizationInvite(base)).rejects.toThrow(INVITE_QUOTA_EXCEEDED);
      await expect(issueOrganizationInvite({ ...base, skipOrgQuota: true })).rejects.toThrow("Já existe uma conta");
    } finally {
      delete process.env.INVITES_MAX_PER_ORG_PER_DAY;
      vi.resetModules();
    }
  });
});
