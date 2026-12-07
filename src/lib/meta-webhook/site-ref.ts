/**
 * Código de rastreio (ref) invisível que o SITE coloca no começo do texto
 * das mensagens de WhatsApp (Cloud API).
 *
 * Formato: U+2062 (início) + 32 dígitos em base 4 (U+200B=0, U+200C=1,
 * U+200D=2, U+2060=3) + U+2063 (fim), seguido de ~50 U+200B de enchimento.
 * Cada 4 dígitos = código ASCII de 1 caractere; ref = 8 caracteres do
 * alfabeto ABCDEFGHJKMNPQRSTUVWXYZ23456789.
 *
 * IMPORTANTE: `lerCodigo` tem de receber o texto CRU de
 * `messages[].text.body` — antes de trim/normalize/sanitize. Se o texto for
 * limpo antes, o código se perde. Para salvar/mostrar, use `limparTexto`.
 *
 * `lerCodigo` e `limparTexto` são as funções fornecidas pelo time do site:
 * NÃO mudar a lógica.
 */
import { getLogger } from "@/lib/logger";

const log = getLogger("meta-webhook-site-ref");

const cod = (n: number) => String.fromCharCode(n);
const ZW = [0x200b, 0x200c, 0x200d, 0x2060].map(cod);
const INI = cod(0x2062),
  FIM = cod(0x2063);
const INVIS = [...ZW, INI, FIM, cod(0xfeff)];

export function lerCodigo(texto: unknown): string | null {
  if (typeof texto !== "string") return null;
  const ini = texto.indexOf(INI);
  if (ini < 0) return null;
  const fim = texto.indexOf(FIM, ini + 1);
  if (fim < 0) return null;
  let d = "";
  for (const c of texto.slice(ini + 1, fim)) {
    const k = ZW.indexOf(c);
    if (k >= 0) d += k;
  }
  if (d.length !== 32) return null;
  let ref = "";
  for (let j = 0; j < 32; j += 4) ref += String.fromCharCode(parseInt(d.slice(j, j + 4), 4));
  return /^[A-HJKMNP-Z2-9]{8}$/.test(ref) ? ref : null;
}

export function limparTexto(texto: string): string {
  return [...texto].filter((c) => !INVIS.includes(c)).join("").trim();
}

/** O que vai para o n8n por mensagem recebida. */
export type InboundSiteRef = {
  ref: string | null;
  telefone: string;
  messageId: string;
  timestamp: string;
  texto: string;
};

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Lê o ref de cada mensagem recebida direto do payload CRU da Meta
 * (`entry[].changes[].value.messages[]`, field `messages`). Texto de
 * mensagens `text` vem de `text.body`; mídias usam a legenda (`caption`).
 */
export function extractInboundSiteRefs(body: Record<string, unknown>): InboundSiteRef[] {
  if (body.object !== "whatsapp_business_account") return [];
  const out: InboundSiteRef[] = [];
  for (const entry of arr(body.entry)) {
    for (const change of arr(obj(entry).changes)) {
      const ch = obj(change);
      if (ch.field !== "messages") continue;
      for (const msg of arr(obj(ch.value).messages)) {
        const m = obj(msg);
        const type = typeof m.type === "string" ? m.type : "";
        if (type === "system" || type === "reaction") continue;
        const id = typeof m.id === "string" ? m.id : "";
        const from = typeof m.from === "string" ? m.from : "";
        if (!id || !from) continue;
        // Texto CRU — sem trim/normalize antes do lerCodigo.
        const cru = type === "text" ? obj(m.text).body : obj(m[type]).caption;
        const texto = typeof cru === "string" ? cru : "";
        out.push({
          ref: lerCodigo(texto),
          telefone: from,
          messageId: id,
          timestamp: typeof m.timestamp === "string" ? m.timestamp : String(m.timestamp ?? ""),
          texto: limparTexto(texto),
        });
      }
    }
  }
  return out;
}

const N8N_TIMEOUT_MS = 5_000;

/**
 * POST de cada mensagem recebida para o n8n (`N8N_INBOUND_MESSAGE_WEBHOOK_URL`).
 * Sem a variável configurada não faz nada. Nunca lança: falha só gera log,
 * para não derrubar o webhook da Meta. O `messageId` permite o n8n deduplicar
 * reentregas da Meta.
 */
export async function sendInboundSiteRefsToN8n(
  items: InboundSiteRef[],
  opts: { organizationId?: string | null; phoneNumberId?: string | null } = {},
): Promise<void> {
  const url = process.env.N8N_INBOUND_MESSAGE_WEBHOOK_URL?.trim();
  if (!url || items.length === 0) return;
  await Promise.all(
    items.map(async (item) => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...item,
            organizationId: opts.organizationId ?? null,
            phoneNumberId: opts.phoneNumberId ?? null,
          }),
          signal: AbortSignal.timeout(N8N_TIMEOUT_MS),
        });
        if (!res.ok) log.warn(`n8n respondeu HTTP ${res.status} para ${item.messageId}`);
      } catch (err) {
        log.warn(`Falha ao enviar ref ao n8n (${item.messageId}):`, err);
      }
    }),
  );
}
