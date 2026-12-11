/**
 * Texto escrito pelo modelo que chega ao cliente fora da resposta (D1, família).
 *
 * A guarda de saída e a conferência de fatos rodam sobre a RESPOSTA. Mas o
 * modelo também preenche campos de ações que viram texto para o cliente:
 * variáveis de mensagem pronta, parâmetros de modelo do WhatsApp, rótulos de
 * opção (botões e lista) e a memória `collected`, que entra na renderização
 * das mensagens. Cada um desses valores passa aqui pela MESMA guarda da
 * resposta (domínios liberados, campos não citáveis, dado pessoal, senha e
 * cartão, promessa de retorno). Valor que a guarda alteraria não vira texto
 * "limpo": ele cai inteiro, e o motivo vai para o registro de decisão.
 *
 * Função pura: recebe o teste (`passes`), não conhece banco nem modelo.
 */

import type { V2Action } from "@/lib/ai-v2/types";

import { worthClaimCheck } from "./claim-check";
import { FACT_IN_SENTENCE } from "./ground-reply";

export type ModelTextDrop = { type: string; field: "variables" | "bodyVariables" | "options" | "action" };

export type ModelTextResult = {
  /** Ações a executar (com os valores reprovados já removidos). */
  actions: V2Action[];
  /** Ações que não dá para executar sem o valor reprovado. */
  discarded: V2Action[];
  /** O que caiu, só tipo e campo (nunca o texto). */
  drops: ModelTextDrop[];
};

/** `passes` = a guarda de saída não mudaria o texto nem apontaria problema. */
export function sanitizeModelTextActions(actions: V2Action[], passes: (text: string) => boolean): ModelTextResult {
  const out: V2Action[] = [];
  const discarded: V2Action[] = [];
  const drops: ModelTextDrop[] = [];
  for (const a of actions) {
    if (a.type === "send_message_model") {
      const vars = (a as { variables?: unknown }).variables;
      if (vars && typeof vars === "object" && !Array.isArray(vars)) {
        const kept: Record<string, string> = {};
        let dropped = false;
        for (const [k, v] of Object.entries(vars as Record<string, unknown>)) {
          if (typeof v === "string" && passes(v)) kept[k] = v;
          else dropped = true;
        }
        if (dropped) {
          drops.push({ type: a.type, field: "variables" });
          out.push({ ...a, variables: kept } as V2Action);
          continue;
        }
      }
      out.push(a);
      continue;
    }
    if (a.type === "send_whatsapp_template") {
      const body = (a as { bodyVariables?: unknown }).bodyVariables;
      if (Array.isArray(body) && body.some((v) => !passes(String(v)))) {
        // Modelo do WhatsApp sai com todos os parâmetros ou não sai.
        drops.push({ type: a.type, field: "bodyVariables" });
        discarded.push(a);
        continue;
      }
      out.push(a);
      continue;
    }
    if (a.type === "ask_with_options") {
      const options = (a as { options?: unknown }).options;
      if (Array.isArray(options)) {
        const labelOf = (o: unknown): string => (typeof o === "string" ? o : o && typeof o === "object" && typeof (o as { label?: unknown }).label === "string" ? (o as { label: string }).label : "");
        const kept = options.filter((o) => passes(labelOf(o)));
        if (kept.length !== options.length) {
          drops.push({ type: a.type, field: "options" });
          if (kept.length === 0) {
            discarded.push(a);
            continue;
          }
          out.push({ ...a, options: kept } as V2Action);
          continue;
        }
      }
      out.push(a);
      continue;
    }
    out.push(a);
  }
  return { actions: out, discarded, drops };
}

/**
 * `collected` do modelo sem os textos que a guarda de saída alteraria (vai ao
 * executor para renderizar mensagens). Objetos aninhados são percorridos: a
 * renderização achata `a.b` em variável.
 */
export function guardedCollected(
  collected: Record<string, unknown> | undefined,
  passes: (text: string) => boolean,
): { collected: Record<string, unknown>; dropped: number } {
  let dropped = 0;
  const walk = (value: Record<string, unknown>, depth: number): Record<string, unknown> => {
    const safe: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string") {
        if (passes(v)) safe[k] = v;
        else dropped += 1;
      } else if (v && typeof v === "object" && !Array.isArray(v) && depth < 4) {
        safe[k] = walk(v as Record<string, unknown>, depth + 1);
      } else if (Array.isArray(v)) {
        const kept = v.filter((x) => typeof x !== "string" || passes(x));
        dropped += v.length - kept.length;
        safe[k] = kept;
      } else {
        safe[k] = v;
      }
    }
    return safe;
  };
  return { collected: walk(collected ?? {}, 0), dropped };
}

/**
 * Textos do modelo fora da resposta que chegam ao cliente (valores de variáveis
 * de mensagem pronta, parâmetros de modelo do WhatsApp, rótulos de opção).
 * Entram junto da resposta na conferência por modelo (sem chamada nova): o
 * mesmo texto que a resposta teria de passar.
 */
export function modelTextFragments(actions: V2Action[] | undefined): string[] {
  const out: string[] = [];
  for (const a of actions ?? []) {
    if (a.type === "send_message_model") {
      const vars = (a as { variables?: unknown }).variables;
      if (vars && typeof vars === "object" && !Array.isArray(vars)) {
        for (const v of Object.values(vars as Record<string, unknown>)) if (typeof v === "string" && v.trim()) out.push(v);
      }
    } else if (a.type === "send_whatsapp_template") {
      const body = (a as { bodyVariables?: unknown }).bodyVariables;
      if (Array.isArray(body)) for (const v of body) if (String(v).trim()) out.push(String(v));
    } else if (a.type === "ask_with_options") {
      const options = (a as { options?: unknown }).options;
      if (Array.isArray(options)) {
        for (const o of options) {
          const label = typeof o === "string" ? o : o && typeof o === "object" && typeof (o as { label?: unknown }).label === "string" ? (o as { label: string }).label : "";
          if (label.trim()) out.push(label);
        }
      }
    }
  }
  return out;
}

/**
 * O trecho é uma afirmação que vale uma chamada ao modelo? Rótulo de botão e valor
 * de variável ("Direito noturno em São Paulo") não são: só frase com ponto final,
 * número/data/valor ou 6 palavras ou mais (promessa sem número tem verbo e passa de 5), e que não seja só pergunta (`worthClaimCheck`). Botão e lista têm 20 a 24 caracteres: nunca chegam lá.
 */
export function fragmentIsClaim(text: string): boolean {
  if (!worthClaimCheck(text)) return false;
  const t = text.trim();
  return FACT_IN_SENTENCE.test(t) || /[.!]$/.test(t) || t.split(/\s+/).length >= 6;
}

const foldFragment = (s: string): string => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();

/** O trecho apontado pela conferência está neste texto (literal, ou o texto está dentro do trecho)? */
export function claimTouchesText(claim: string, text: string): boolean {
  const c = foldFragment(claim);
  const t = foldFragment(text);
  if (!c || !t) return false;
  return t.includes(c.slice(0, 40)) || c.includes(t);
}

/**
 * Tira das ações o texto que a conferência por modelo apontou como sem fonte
 * (mesma regra de `sanitizeModelTextActions`: o valor cai; sem ele a ação cai).
 */
export function dropFlaggedModelText(actions: V2Action[], claims: string[]): ModelTextResult {
  return sanitizeModelTextActions(actions, (text) => !claims.some((c) => claimTouchesText(c, text)));
}
