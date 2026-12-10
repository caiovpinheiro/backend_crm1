/**
 * Origem do contato (Contact.source) para o relatório do desfecho.
 *
 * O campo é texto livre e já veio com e-mail dentro de parênteses
 * ("<integração> - disparador (<e-mail>)"). Nunca se grava o texto cru: só um
 * código curto derivado (minúsculas, sem acento, a-z0-9 e "_"), e nada se
 * grava se sobrar '@' ou sequência de 4+ dígitos (telefone, id, CPF) ou texto
 * longo demais para ser um rótulo de origem. Este filtro NÃO reconhece nome de
 * pessoa; quem garante isso é a regra de repetição (SOURCE_MIN_CONTACTS).
 */

/**
 * Anonimato mínimo: o código só é gravado se o texto cru se repete em pelo menos
 * este número de contatos da org (feito em record.ts). Nome de pessoa dentro de
 * texto livre ("Indicação de <nome>") aparece em poucos contatos e fica de fora.
 */
export const SOURCE_MIN_CONTACTS = 5;

const MAX_CODE_LENGTH = 40;
const MAX_WORDS = 5;

export function normalizeContactSource(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // Parênteses/colchetes carregam o dado pessoal: some o trecho inteiro.
  const stripped = raw.replace(/\([^)]*\)?/g, " ").replace(/\[[^\]]*\]?/g, " ");
  // Se algo sensível sobrou fora dos parênteses, recusa em vez de adivinhar.
  if (stripped.includes("@") || /\d[\d\s().+-]{2,}\d/.test(stripped) || /\d{4,}/.test(stripped)) return null;
  const words = stripped
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0 || words.length > MAX_WORDS) return null;
  const code = words.join("_").slice(0, MAX_CODE_LENGTH);
  return code || null;
}
