/**
 * Etapa 1 / B2 — rotas de onboarding são configuração da organização:
 * só ADMIN. Antes bastava sessão, e um MEMBER renomeava a org, criava canal
 * e convidava e-mail próprio como MANAGER (escalada de privilégio).
 *
 * Usa o `requireAuth`/`requireAdmin` reais; só a sessão e os efeitos
 * colaterais (rate limit, auditoria, serviços) são simulados.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  session: null as null | {
    user: {
      id: string;
      role: string;
      organizationId: string | null;
      isSuperAdmin: boolean;
      sessionVersion: number;
    };
  },
  updateOrganizationBasics: vi.fn(),
  updateBranding: vi.fn(),
  applyPipelineTemplate: vi.fn(),
  inviteTeamMembers: vi.fn(),
  completeOnboarding: vi.fn(),
  createChannel: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/auth/session-version-check", () => ({
  isSessionVersionCurrent: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/api-access-audit", () => ({
  logApiAccessRequireAuthFail: vi.fn(),
  logApiAccessCompleted: vi.fn(),
  shouldLogApiAccessSuccess: vi.fn().mockReturnValue(false),
  resolveResponseStatus: vi.fn().mockReturnValue(200),
  readApiAccessHeaders: vi.fn().mockResolvedValue({ method: "POST", path: "/api/onboarding" }),
}));
vi.mock("@/lib/api-cost-limit", () => ({ enforceApiCostLimits: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/org-rate-limit", () => ({ enforceOrgApiRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/metrics", () => ({ observeHttpRequest: vi.fn() }));
vi.mock("@/services/onboarding", () => ({
  updateOrganizationBasics: h.updateOrganizationBasics,
  updateBranding: h.updateBranding,
  applyPipelineTemplate: h.applyPipelineTemplate,
  inviteTeamMembers: h.inviteTeamMembers,
  completeOnboarding: h.completeOnboarding,
}));
vi.mock("@/services/channels", () => ({ createChannel: h.createChannel }));

import { PATCH as patchBranding } from "../branding/route";
import { POST as postChannel } from "../channel/route";
import { POST as postComplete } from "../complete/route";
import { POST as postInvites } from "../invites/route";
import { PATCH as patchOrganization } from "../organization/route";
import { POST as postPipeline } from "../pipeline/route";

function asRole(role: "ADMIN" | "MANAGER" | "MEMBER") {
  h.session = {
    user: { id: `u-${role}`, role, organizationId: "org-a", isSuperAdmin: false, sessionVersion: 0 },
  };
}

const json = (body: unknown) =>
  new Request("http://crm.test/api/onboarding/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const calls = [
  { name: "organization", run: () => patchOrganization(json({ name: "Org Tomada" })), svc: () => h.updateOrganizationBasics },
  { name: "branding", run: () => patchBranding(json({ primaryColor: "#000000" })), svc: () => h.updateBranding },
  { name: "pipeline", run: () => postPipeline(json({ templateId: "generic" })), svc: () => h.applyPipelineTemplate },
  {
    name: "invites",
    run: () => postInvites(json({ members: [{ email: "eu@fora.com", role: "MANAGER" }] })),
    svc: () => h.inviteTeamMembers,
  },
  { name: "complete", run: () => postComplete(), svc: () => h.completeOnboarding },
  {
    name: "channel",
    run: () => postChannel(json({ name: "Canal", type: "WHATSAPP", provider: "BAILEYS_MD" })),
    svc: () => h.createChannel,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.session = null;
  h.inviteTeamMembers.mockResolvedValue({ created: 0, emails: [] });
  h.applyPipelineTemplate.mockResolvedValue({ pipelineId: "p1" });
  h.createChannel.mockResolvedValue({ id: "ch1" });
});

describe("/api/onboarding/* — só ADMIN", () => {
  for (const c of calls) {
    it(`${c.name}: sem sessão → 401`, async () => {
      const res = await c.run();
      expect(res.status).toBe(401);
      expect(c.svc()).not.toHaveBeenCalled();
    });

    for (const role of ["MEMBER", "MANAGER"] as const) {
      it(`${c.name}: ${role} → 403 e serviço não é chamado`, async () => {
        asRole(role);
        const res = await c.run();
        expect(res.status).toBe(403);
        expect(c.svc()).not.toHaveBeenCalled();
      });
    }

    it(`${c.name}: ADMIN passa`, async () => {
      asRole("ADMIN");
      const res = await c.run();
      expect(res.status).toBeLessThan(300);
      expect(c.svc()).toHaveBeenCalledTimes(1);
    });
  }
});
