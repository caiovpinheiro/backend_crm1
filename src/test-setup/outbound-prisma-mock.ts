/**
 * `prisma-base` mínimo dos testes da decisão central. Módulo FOLHA (só importa o
 * vitest): a fábrica de `vi.mock("@/lib/prisma-base")` o carrega, e importar o
 * resto do harness ali dentro travaria (ciclo com o próprio mock).
 */
import { vi } from "vitest";

export const harnessState = {
  /** phoneNumberId → canal. */
  channels: {} as Record<string, { id: string; organizationId: string }>,
  /** chaves de OrganizationSetting por organização. */
  settings: {} as Record<string, string | null>,
  /** Leitura do registro por contato (filtro de origem); o harness liga ao mundo em memória. */
  optOutRead: null as null | ((where: { organizationId: string; contactId: string }) => Promise<{ optedOutAt: Date; source: string; channel: string | null } | null>),
};

/** Fábrica para `vi.mock("@/lib/prisma-base", ...)`. */
export function prismaBaseMock() {
  return {
    prismaBase: {
      channel: {
        findFirst: vi.fn(async (a: { where?: { config?: { equals?: string } } }) => {
          const pid = a.where?.config?.equals;
          return (pid && harnessState.channels[pid]) || null;
        }),
      },
      contactProactiveOptOut: {
        findFirst: vi.fn(async (a: { where: { organizationId: string; contactId: string } }) =>
          harnessState.optOutRead ? harnessState.optOutRead(a.where) : null,
        ),
      },
      organizationSetting: {
        findFirst: vi.fn(async (a: { where: { key: string } }) => {
          const v = harnessState.settings[a.where.key];
          return v === undefined || v === null ? null : { value: v, updatedAt: new Date("2026-12-11T00:00:00Z") };
        }),
      },
    },
  };
}

