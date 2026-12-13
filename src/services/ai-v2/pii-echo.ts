/**
 * Eco de dado pessoal do contato na resposta (privacidade, vale sempre).
 *
 * Se a resposta traz e-mail, telefone ou CPF que é do próprio contato
 * (cadastro) e o cliente não escreveu isso no turno, o valor sai mascarado
 * antes de enviar. O que o cliente escreveu pode ser repetido. A contagem vai
 * para o fato `pii_echo_blocked` do turno (sem conteúdo).
 * Nenhum domínio de cliente.
 */

import { customValuesOfRecord } from "./custom-values";
import { isValidCpf, partialMask } from "./sensitive";

export type PiiEchoCounts = { email: number; phone: number; cpf: number; total: number };

export type ContactPii = { emails: string[]; phones: string[]; cpfs: string[] };

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Sequência de dígitos com separadores comuns de telefone e CPF.
const DIGIT_RUN_RE = /(?<![\d])\+?\d(?:[\d ().\-]{6,22}\d)(?![\d])/g;

const digits = (s: string) => s.replace(/\D/g, "");

/** E-mail, telefone e CPF do cadastro do contato (valores crus). */
export function contactPiiOf(contactRaw: Record<string, unknown> | null | undefined): ContactPii {
  const customValues = customValuesOfRecord(contactRaw);
  const out: ContactPii = { emails: [], phones: [], cpfs: [] };
  if (!contactRaw) return out;
  const email = typeof contactRaw.email === "string" ? contactRaw.email.trim().toLowerCase() : "";
  if (email.includes("@")) out.emails.push(email);
  // E-mail digitado no campo de nome também é dado do contato.
  if (typeof contactRaw.name === "string") {
    for (const m of contactRaw.name.match(EMAIL_RE) ?? []) {
      const v = m.toLowerCase();
      if (!out.emails.includes(v)) out.emails.push(v);
    }
  }
  const phone = typeof contactRaw.phone === "string" ? digits(contactRaw.phone) : "";
  if (phone.length >= 10) out.phones.push(phone);
  const addCpf = (v: string) => {
    const d = digits(v);
    if (d.length === 11 && isValidCpf(d) && !out.cpfs.includes(d)) out.cpfs.push(d);
  };
  if (typeof contactRaw.cpf === "string") addCpf(contactRaw.cpf);
  for (const c of customValues) addCpf(c.value ?? "");
  return out;
}

const sameNumber = (a: string, b: string) => a === b || (a.length >= 10 && b.length >= 10 && (a.endsWith(b) || b.endsWith(a)));

/**
 * Mascara o que é do contato e não está nos textos escritos pelo cliente.
 * `customerTexts`: o que o cliente escreveu (turno e histórico dele).
 */
export function maskContactEcho(
  text: string,
  pii: ContactPii,
  customerTexts: string[],
): { text: string; counts: PiiEchoCounts } {
  const counts: PiiEchoCounts = { email: 0, phone: 0, cpf: 0, total: 0 };
  if (!text || (pii.emails.length === 0 && pii.phones.length === 0 && pii.cpfs.length === 0)) return { text, counts };
  const written = customerTexts.join("\n");
  const writtenLower = written.toLowerCase();
  const writtenRuns = (written.match(DIGIT_RUN_RE) ?? []).map(digits);
  let out = text;
  if (pii.emails.length > 0) {
    out = out.replace(EMAIL_RE, (m) => {
      const v = m.toLowerCase();
      if (!pii.emails.includes(v) || writtenLower.includes(v)) return m;
      counts.email++;
      return partialMask("email", m);
    });
  }
  if (pii.phones.length > 0 || pii.cpfs.length > 0) {
    out = out.replace(DIGIT_RUN_RE, (m) => {
      const d = digits(m);
      if (writtenRuns.some((w) => sameNumber(w, d))) return m;
      if (pii.cpfs.includes(d)) {
        counts.cpf++;
        return partialMask("cpf", d);
      }
      if (pii.phones.some((p) => sameNumber(p, d))) {
        counts.phone++;
        return partialMask("cpf", d);
      }
      return m;
    });
  }
  counts.total = counts.email + counts.phone + counts.cpf;
  return { text: out, counts };
}
