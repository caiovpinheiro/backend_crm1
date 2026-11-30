/**
 * Regra de caixa de e-mail (E0.1): encaminhar a terceiro é proativo e para
 * com o kill switch; responder ao remetente é reativo e segue.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  killSwitch: null as string | null,
  rules: [] as Array<Record<string, unknown>>,
  sendSmtpMail: vi.fn(async (..._a: unknown[]) => ({ ok: true, messageId: "<m1>" })),
  emailUpdate: vi.fn(async (a: { data: Record<string, unknown> }) => ({ ...a.data })),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { organizationSetting: { findFirst: vi.fn(async () => (h.killSwitch === null ? null : { value: h.killSwitch })) } },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    emailAccount: { findFirst: vi.fn(async () => ({ id: "acc-1", organizationId: "org-1", email: "caixa@x.com", oooEnabled: false })) },
    emailRule: { findMany: vi.fn(async () => h.rules) },
    email: { update: h.emailUpdate, create: vi.fn(async () => ({})) },
  },
}));
vi.mock("@/services/email-smtp", () => ({ sendSmtpMail: h.sendSmtpMail }));
vi.mock("@/services/email-accounts", () => ({ decryptAccountPassword: () => "p", resolveAccountFromName: async () => "Caixa" }));
vi.mock("@/services/email-schema-ensure", () => ({ ensureEmailOutlookColumns: vi.fn(async () => undefined), isMissingEmailOutlookColumn: () => false }));

import { applyRulesToEmail } from "@/services/email-rules";
import { runWithContext } from "@/lib/request-context";

const email = {
  id: "e-1",
  accountId: "acc-1",
  folder: "INBOX",
  autoHandled: false,
  fromAddress: "cliente@y.com",
  subject: "Dúvida",
  bodyText: "Olá",
  messageId: "<in-1>",
} as never;
const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false }, fn) as Promise<T>;
const rule = (action: string, extra: Record<string, unknown> = {}) => ({
  id: "r-1", accountId: "acc-1", isActive: true, conditionField: "ALWAYS", conditionValue: "", action, priority: 0, ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.killSwitch = null;
});

describe("regras de e-mail — kill switch de envio proativo", () => {
  it("FORWARD a terceiro, acionado: não envia nem marca como tratado", async () => {
    h.killSwitch = "true";
    h.rules = [rule("FORWARD", { actionTarget: "terceiro@z.com" })];
    await inOrg(() => applyRulesToEmail(email));
    expect(h.sendSmtpMail).not.toHaveBeenCalled();
    expect(h.emailUpdate).not.toHaveBeenCalled();
  });

  it("FORWARD liberado: envia", async () => {
    h.rules = [rule("FORWARD", { actionTarget: "terceiro@z.com" })];
    await inOrg(() => applyRulesToEmail(email));
    expect(h.sendSmtpMail).toHaveBeenCalledTimes(1);
  });

  it("REPLY ao remetente é reativo: envia mesmo acionado", async () => {
    h.killSwitch = "true";
    h.rules = [rule("REPLY", { actionBody: "Recebemos sua mensagem." })];
    await inOrg(() => applyRulesToEmail(email));
    expect(h.sendSmtpMail).toHaveBeenCalledTimes(1);
  });
});
