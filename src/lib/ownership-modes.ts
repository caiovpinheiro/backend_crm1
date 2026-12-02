/**
 * Modos de propriedade de uma transferência (por destino). Arquivo puro, sem
 * banco: a config, o validador e o motor leem a mesma lista.
 * Ausente é um estado próprio (comportamento de sempre) e nunca vira um dos
 * quatro valores por padrão.
 */
export const OWNERSHIP_MODES = [
  "follow_department",
  "conversation_only",
  "take_over",
  "take_over_unless_human",
] as const;

export type OwnershipMode = (typeof OWNERSHIP_MODES)[number];

/** Valor desconhecido (coluna antiga, JSON editado à mão) volta a ausente. */
export function parseOwnershipMode(value: unknown): OwnershipMode | undefined {
  return typeof value === "string" && (OWNERSHIP_MODES as readonly string[]).includes(value)
    ? (value as OwnershipMode)
    : undefined;
}
