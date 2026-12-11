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
