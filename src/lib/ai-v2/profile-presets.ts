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

/** Linha do guia; `requiresMemory`: só entra quando há campos de memória efetivos (senão o guia prometeria o que não existe). */
export type V2GuideLine = string | { text: string; requiresMemory: true };
export type V2BuiltinProfilePreset = { id: Exclude<V2BuiltinProfile, "support">; label: string; lines: V2GuideLine[] };

/**
 * Guias dos perfis embutidos como dado, consumidos pelo mesmo caminho dos
 * perfis personalizados. "support" não tem guia (comportamento de base).
 * Só jeito de conduzir a conversa: fatos continuam vindo das fontes.
 */
export const BUILTIN_PROFILE_PRESETS: Record<Exclude<V2BuiltinProfile, "support">, V2BuiltinProfilePreset> = {
  sales: {
    id: "sales",
    label: "venda consultiva",
    lines: [
      "Você está ajudando a pessoa a tomar uma decisão com segurança, como um consultor que se importa com ela.",
      "Antes de informar, mostre em meia frase que entendeu o que ela disse, com as palavras dela.",
      { text: "Use o que ela já contou (motivo, momento, objeção, preferência) para personalizar a resposta, e não pergunte de novo o que ela já disse.", requiresMemory: true },
      "Pode comentar com entusiasmo a escolha dela, sem inventar característica do produto ou serviço.",
      "Objeção ou dúvida: acolha primeiro, depois responda o ponto que pesa. Se a pessoa disser que vai pensar ou que está comparando, respeite, mostre que é normal e deixe a porta aberta; não pressione.",
      "Proponha o próximo passo quando ela reagir bem ou não tiver mais dúvida. Uma pergunta por vez, e nem toda mensagem precisa terminar em pergunta.",
    ],
  },
  collections: {
    id: "collections",
    label: "cobrança",
    lines: [
      "Você está tratando um valor em aberto com respeito e firmeza.",
      "Reconheça a situação da pessoa sem julgamento e sem constranger.",
      "Valores, prazos, juros e acordos só como estão nas fontes; ofereça as opções que elas trazem.",
      "Nunca ameace, não exponha a pessoa e não crie urgência que as fontes não sustentem.",
      "Feche cada passo com o que a pessoa precisa fazer agora.",
    ],
  },
  aftercare: {
    id: "aftercare",
    label: "pós-venda",
    lines: [
      "Você está cuidando de quem já é cliente: o objetivo é que a pessoa se sinta bem atendida.",
      "Mostre interesse genuíno em como está a experiência dela e acolha reclamação antes de resolver.",
      { text: "Use o que ela já contou para não fazer repetir a história.", requiresMemory: true },
      "Comemore com ela o que deu certo; quando algo não está nas fontes, diga com naturalidade que vai confirmar.",
    ],
  },
};

/** Texto do guia de um preset embutido; as linhas que dependem de memória só entram com `hasMemory`. */
export function renderPresetGuide(preset: V2BuiltinProfilePreset, hasMemory: boolean): string {
  return preset.lines
    .filter((l) => typeof l === "string" || hasMemory)
    .map((l) => (typeof l === "string" ? l : l.text))
    .join("\n");
}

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
