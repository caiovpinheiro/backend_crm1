/**
 * Monta o `message_templates` da Graph a partir do corpo "assistido"
 * (name, category, language, body, bodyExamples, headerText, footer,
 * buttons…). Mesmas regras do `POST /api/meta/whatsapp/message-templates`
 * (rota de sessão), em forma pura para as rotas de integração.
 *
 * Fica de fora o cabeçalho de mídia (IMAGE/VIDEO/DOCUMENT): exige baixar e
 * subir a mídia de exemplo, o que a rota de integração não faz — esse
 * modelo continua sendo criado pela tela do crm1.
 */
import { extractMetaPlaceholderKeys } from "@/lib/meta-whatsapp/operator-template-variables";

export type AssistedTemplateResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; message: string };

const CATEGORIES = ["UTILITY", "MARKETING", "AUTHENTICATION"];
const MAX_BUTTONS = 10;

/** A Meta recusa texto que começa ou termina na variável, ou variáveis coladas. */
export function metaVariablePlacementError(text: string, where: "cabeçalho" | "corpo"): string | null {
  const t = text.trim();
  if (!/\{\{[^}]+\}\}/.test(t)) return null;
  if (/^\{\{/.test(t) || /\}\}$/.test(t)) {
    return `O ${where} não pode começar nem terminar com a variável. A Meta recusa. Escreva um texto em volta, por exemplo: Pedido {{1}} confirmado.`;
  }
  if (/\}\}\s*\{\{/.test(t)) {
    return `O ${where} não pode ter duas variáveis coladas. Coloque um texto entre elas.`;
  }
  return null;
}

/** Posicional ordena pelo número (`{{2}}` antes de `{{10}}`); nomeado mantém a ordem de aparição. */
export function orderedPlaceholderKeys(text: string): string[] {
  const keys = extractMetaPlaceholderKeys(text);
  const allNumeric = keys.length > 0 && keys.every((k) => /^\d+$/.test(k));
  return allNumeric ? [...keys].sort((a, b) => Number(a) - Number(b)) : keys;
}

/** Mapa `marcador -> exemplo` (`{ "1": "Aux. Logística" }`). */
export function readExampleMap(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out.set(k.trim(), v.trim());
  }
  return out;
}

/**
 * `example` do componente de texto no formato da Graph. POSITIONAL:
 * `{ body_text: [[...]] }` / `{ header_text: [...] }`. NAMED:
 * `{ body_text_named_params: [{ param_name, example }] }`. `null` sem marcador.
 */
export function buildTextExample(
  kind: "body" | "header",
  parameterFormat: "POSITIONAL" | "NAMED",
  keys: string[],
  examples: Map<string, string>,
): Record<string, unknown> | null {
  if (keys.length === 0) return null;
  if (parameterFormat === "NAMED") {
    return {
      [`${kind}_text_named_params`]: keys.map((key) => ({ param_name: key, example: examples.get(key) ?? "" })),
    };
  }
  const values = keys.map((key) => examples.get(key) ?? "");
  return { [`${kind}_text`]: kind === "body" ? [values] : values };
}

export function buildAssistedTemplatePayload(body: unknown): AssistedTemplateResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, message: "Corpo inválido." };
  }
  const b = body as Record<string, unknown>;

  const name = (typeof b.name === "string" ? b.name.trim().toLowerCase() : "").replace(/-/g, "_");
  if (!name || !/^[a-z0-9_]+$/.test(name) || name.length > 512) {
    return {
      ok: false,
      message: "Nome inválido: use apenas letras minúsculas, números e sublinhado (ex.: cobranca_vencida).",
    };
  }
  const language = typeof b.language === "string" && b.language.trim() ? b.language.trim() : "pt_BR";
  const category = (typeof b.category === "string" ? b.category.trim() : "").toUpperCase();
  if (!CATEGORIES.includes(category)) {
    return { ok: false, message: "Categoria inválida. Use UTILITY, MARKETING ou AUTHENTICATION." };
  }
  const bodyText = typeof b.body === "string" ? b.body.trim() : "";
  if (!bodyText) return { ok: false, message: "Texto do corpo (body) é obrigatório." };

  const headerFormat = typeof b.headerFormat === "string" ? b.headerFormat : "NONE";
  if (headerFormat !== "NONE" && headerFormat !== "TEXT") {
    return {
      ok: false,
      message: `Cabeçalho ${headerFormat} não é aceito por esta rota (precisa da mídia de exemplo). Crie esse modelo pela tela do crm1.`,
    };
  }

  const parameterFormat = b.parameterFormat === "NAMED" ? "NAMED" : "POSITIONAL";
  const wantsExamples = category !== "AUTHENTICATION";
  const bodyExamples = readExampleMap(b.bodyExamples);
  const headerExamples = readExampleMap(b.headerExamples);
  const headerText = typeof b.headerText === "string" ? b.headerText.trim() : "";
  const bodyKeys = wantsExamples ? orderedPlaceholderKeys(bodyText) : [];
  const headerKeys = wantsExamples && headerFormat === "TEXT" ? orderedPlaceholderKeys(headerText) : [];

  if (headerKeys.length > 1) {
    return { ok: false, message: "A Meta aceita apenas uma variável no cabeçalho de texto." };
  }
  if (headerFormat === "TEXT" && headerText.length > 60) {
    return { ok: false, message: "O cabeçalho de texto da Meta tem no máximo 60 caracteres." };
  }
  const placement =
    (headerFormat === "TEXT" ? metaVariablePlacementError(headerText, "cabeçalho") : null) ??
    (category !== "AUTHENTICATION" ? metaVariablePlacementError(bodyText, "corpo") : null);
  if (placement) return { ok: false, message: placement };

  const missing = [
    ...bodyKeys.filter((k) => !bodyExamples.has(k)).map((k) => `corpo {{${k}}}`),
    ...headerKeys.filter((k) => !headerExamples.has(k)).map((k) => `cabeçalho {{${k}}}`),
  ];
  if (missing.length > 0) {
    return {
      ok: false,
      message: `A Meta rejeita template com variável sem exemplo. Informe um valor de exemplo para: ${missing.join(", ")}.`,
    };
  }

  const components: Record<string, unknown>[] = [];
  if (headerFormat === "TEXT" && headerText) {
    const hc: Record<string, unknown> = { type: "HEADER", format: "TEXT", text: headerText };
    const example = buildTextExample("header", parameterFormat, headerKeys, headerExamples);
    if (example) hc.example = example;
    components.push(hc);
  }

  if (category === "AUTHENTICATION") {
    components.push({
      type: "BODY",
      text: bodyText,
      add_security_recommendation: Boolean(b.addSecurityRecommendation),
    });
    const minutes = typeof b.codeExpirationMinutes === "number" ? b.codeExpirationMinutes : 10;
    if (minutes > 0) components.push({ type: "FOOTER", code_expiration_minutes: minutes });
    const otpType = typeof b.otpType === "string" && b.otpType.trim() ? b.otpType.trim() : "COPY_CODE";
    const otpText =
      typeof b.otpButtonText === "string" && b.otpButtonText.trim()
        ? b.otpButtonText.trim().slice(0, 25)
        : "Copiar código";
    components.push({ type: "BUTTONS", buttons: [{ type: "OTP", otp_type: otpType, text: otpText }] });
  } else {
    const compBody: Record<string, unknown> = { type: "BODY", text: bodyText };
    const example = buildTextExample("body", parameterFormat, bodyKeys, bodyExamples);
    if (example) compBody.example = example;
    components.push(compBody);

    const footer = typeof b.footer === "string" ? b.footer.trim() : "";
    if (footer) components.push({ type: "FOOTER", text: footer });

    if (b.buttons !== undefined && b.buttons !== null) {
      if (!Array.isArray(b.buttons)) return { ok: false, message: "buttons deve ser um array." };
      if (b.buttons.length > MAX_BUTTONS) {
        return { ok: false, message: `A Meta aceita no máximo ${MAX_BUTTONS} botões.` };
      }
      for (const btn of b.buttons) {
        if (!btn || typeof btn !== "object" || Array.isArray(btn) || typeof (btn as { type?: unknown }).type !== "string") {
          return { ok: false, message: "Cada botão deve ser um objeto com type (QUICK_REPLY, URL, PHONE_NUMBER…)." };
        }
      }
      if (b.buttons.length > 0) components.push({ type: "BUTTONS", buttons: b.buttons });
    }
  }

  const payload: Record<string, unknown> = { name, language, category, components };
  if (category === "MARKETING" || category === "UTILITY") payload.parameter_format = parameterFormat;
  return { ok: true, payload };
}
