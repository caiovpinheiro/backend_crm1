/**
 * Perfil de operação como configuração: ids dos perfis embutidos, regra do
 * id livre e guias dos modelos prontos. Sem nome de curso, marca ou
 * instituição: só jeito de conduzir a conversa. Fatos (preço, prazo,
 * condição, regra) continuam vindo das fontes e da conferência.
 */

/** Perfis que o motor traz prontos (guias em services/ai-v2/conversation-profile.ts). */
export const BUILTIN_PROFILE_IDS = ["support", "sales", "collections", "aftercare"] as const;
export type V2BuiltinProfile = (typeof BUILTIN_PROFILE_IDS)[number];

/** Id livre de perfil personalizado: minúsculas, números, "_" e "-". */
export const PROFILE_ID_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/;
export const PROFILE_GUIDE_MAX = 1500;
export const PROFILE_LABEL_MAX = 40;

export const isBuiltinProfileId = (id: unknown): id is V2BuiltinProfile =>
  typeof id === "string" && (BUILTIN_PROFILE_IDS as readonly string[]).includes(id);

export type V2ProfilePreset = { id: string; label: string; guide: string };

/** Modelos prontos de perfil personalizado (ninguém é ativado por eles). */
export const RETENTION_PROFILE: V2ProfilePreset = {
  id: "retention",
  label: "retenção",
  guide: [
    "Você está falando com alguém que já é cliente e pode estar pensando em sair ou reduzir o uso.",
    "Primeiro escute: entenda o motivo com as palavras da pessoa, sem defender a empresa e sem discutir.",
    "Reconheça o que ela viveu antes de oferecer qualquer coisa.",
    "Alternativas, condições e prazos só como estão nas fontes; não invente oferta nem desconto.",
    "Se a pessoa decidir sair, respeite e explique o próximo passo com clareza, sem insistir.",
  ].join("\n"),
};

export const ACADEMIC_PROFILE: V2ProfilePreset = {
  id: "academic",
  label: "acompanhamento acadêmico",
  guide: [
    "Você está acompanhando alguém no caminho de estudo: tire dúvidas de prazo, etapa, material e próximos passos.",
    "Seja claro e paciente; explique em passos curtos e confirme se a pessoa entendeu.",
    "Datas, regras, notas e requisitos só como estão nas fontes; se não estiver nelas, diga que vai confirmar.",
    "Quando a pessoa estiver travada ou desanimada, acolha primeiro e indique o próximo passo possível.",
    "Não prometa resultado, aprovação ou exceção que as fontes não sustentem.",
  ].join("\n"),
};
