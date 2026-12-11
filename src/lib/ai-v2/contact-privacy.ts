/**
 * Privacidade do contato nas mensagens do agente.
 *
 * Padrão (privacidade): a saudação e as variáveis de mensagem usam no máximo o
 * primeiro nome do contato. A org pode desligar só isso em
 * `privacy.greetingFirstNameOnly = false`. E-mail, telefone e CPF do contato
 * nunca são repetidos na resposta se o cliente não os escreveu (ver
 * services/ai-v2/pii-echo.ts); essa guarda não tem chave para desligar.
 * Nenhum domínio de cliente.
 */

import type { V2AgentConfig } from "./types";

/** Primeiro nome: primeira palavra do nome; "MARIA DA SILVA" vira "Maria". Vazio se a palavra for e-mail ou tiver dígito. */
export function firstNameOf(full: string): string {
  const token = full.trim().split(/\s+/)[0] ?? "";
  // Palavra com "@" ou dígito não é nome (e-mail ou número no campo de nome):
  // nunca vai à saudação nem ao @name. Privacidade.
  if (!token || /[@\d]/.test(token)) return "";
  const letters = token.replace(/[^\p{L}]/gu, "");
  if (letters.length > 1 && letters === letters.toLocaleUpperCase("pt-BR")) {
    return token.charAt(0).toLocaleUpperCase("pt-BR") + token.slice(1).toLocaleLowerCase("pt-BR");
  }
  return token;
}

/** Ligado por padrão: só `false` explícito mantém o nome completo. */
export function greetingFirstNameOnly(config: { privacy?: V2AgentConfig["privacy"] } | null | undefined): boolean {
  return config?.privacy?.greetingFirstNameOnly !== false;
}

const PLACEHOLDER_NAMES = new Set([
  "negocio", "cliente", "contato", "lead", "novo contato", "novo lead", "novo cliente", "sem nome",
  "desconhecido", "usuario", "whatsapp", "nome", "name", "unknown", "null", "undefined", "teste",
]);

const foldPlaceholder = (v: string) =>
  v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Valor do campo de nome que não é nome de pessoa (rótulo, número, vazio de
 * fato). `extra`: rótulos que a org usa como nome de cadastro (origem, campanha)
 * e não são pessoa; sem eles, vale só a lista padrão.
 */
export function isPlaceholderContactName(name: unknown, extra: readonly string[] = []): boolean {
  const t = String(name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Só número, telefone ou símbolo ("-", "."): não é nome.
  if (!/[a-z]/.test(t)) return String(name ?? "").trim() !== "";
  if (extra.some((e) => foldPlaceholder(e) === t)) return true;
  if (PLACEHOLDER_NAMES.has(t) || /^(?:negocio|lead|contato|cliente)\s*\d+$/.test(t)) return true;
  // Marca de cadastro ("Duplicado 2", "Cópia de…", "Mesclado", "Não usar"):
  // o agente chamava a pessoa de "Duplicado 2".
  return /^(?:duplicad[oa]s?|copia|mesclad[oa]|excluir|apagar|nao usar|lixo|spam|inativ[oa]|teste)(?:\s|$)/.test(t);
}

