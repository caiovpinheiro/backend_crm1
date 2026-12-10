/**
 * Extrai e formata payload de respostas WhatsApp Flow (nfm_reply / flow_reply).
 */

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function sanitizeFlowFieldKey(key: string): string {
  return key.trim().replace(/[^a-zA-Z0-9_]/g, "_") || "campo";
}

/** Parseia `response_json` do webhook Meta em objeto de campos. */
export function parseWhatsappFlowResponsePayload(
  nfm: Record<string, unknown>,
): { payload: Record<string, unknown>; flowToken: string | null; flowMetaName: string | null } | null {
  const rawJson = nfm.response_json;
  let payload: Record<string, unknown> | null = null;

  if (typeof rawJson === "string" && rawJson.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (rawJson && typeof rawJson === "object" && !Array.isArray(rawJson)) {
    payload = rawJson as Record<string, unknown>;
  }

  if (!payload) return null;

  const fromPayload =
    typeof payload.flow_token === "string" ? payload.flow_token.trim() : "";
  const fromNfm = typeof nfm.flow_token === "string" ? nfm.flow_token.trim() : "";
  const flowToken = fromPayload || fromNfm || null;

  const entries = Object.fromEntries(
    Object.entries(payload).filter(([k]) => k !== "flow_token" && !k.startsWith("__")),
  );

  if (Object.keys(entries).length === 0) return null;

  return {
    payload: entries,
    flowToken,
    flowMetaName: str(nfm.name) || null,
  };
}

/**
 * Converte chave crua do Meta Flows em label legível.
 *
 * Os Flows do WhatsApp serializam respostas no formato
 * `screen_<n>_Nome_Do_Campo_<idx>` (ex.: `screen_0_Nome_Completo_0`).
 * Antes, o `formatKey` só fazia uppercase da primeira letra e
 * retornava o key cru quando já tinha maiúscula — o operador via
 * `screen_0_Nome_Completo_0: ...` na inbox, ilegível.
 *
 * Agora:
 *  - remove prefixo `screen_<n>_`
 *  - remove sufixo `_<n>` (índice do campo na tela)
 *  - troca `_` por espaço
 *  - title-case por palavra
 */
// Conectivos que permanecem em minúsculo no meio do título (português
// e inglês curtos). A primeira palavra ainda é capitalizada.
const LOWERCASE_TITLE_STOPWORDS = new Set([
  "de", "do", "da", "dos", "das", "e", "ou", "a", "o", "em",
  "no", "na", "nos", "nas", "para", "por", "of", "the", "to", "and",
]);

/**
 * Normaliza uma string para comparação tolerante (matching de campos
 * Flow): remove acentos, baixa caixa e descarta tudo que não for
 * alfanumérico. Ex.: "Número de Telefone" e "Numero_de_Telefone" →
 * "numerodetelefone".
 */
export function normalizeFlowMatchKey(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

export type FlowFieldLabelSource = {
  fieldKey: string;
  label: string;
};

/**
 * Casa o rótulo gravado na mensagem (chave Meta, ex. `TextInput_334928`)
 * com o texto cadastrado no Flow (`Nome`, `CPF`).
 */
export function matchFlowFieldLabel(
  shown: string,
  fields: FlowFieldLabelSource[],
): string | null {
  const target = normalizeFlowMatchKey(shown);
  if (target.length < 2 || fields.length === 0) return null;

  let best: { label: string; score: number } | null = null;
  for (const field of fields) {
    const label = field.label.trim();
    if (!label) continue;
    const keyN = normalizeFlowMatchKey(field.fieldKey);
    const labelN = normalizeFlowMatchKey(label);
    let score = 0;
    if (keyN && keyN === target) score = 120 + keyN.length;
    else if (labelN && labelN === target) score = 110;
    else if (keyN.length >= 6 && (target.includes(keyN) || keyN.includes(target))) {
      score = 60 + Math.min(keyN.length, target.length);
    }
    if (score > (best?.score ?? 0)) best = { label, score };
  }
  if (!best || best.score < 60) return null;
  return best.label;
}

/** Troca `*TextInput 334928*` pelo rótulo do Flow, sem alterar o valor. */
export function relabelFlowResponseContent(
  content: string,
  fields: FlowFieldLabelSource[],
): string {
  if (!fields.length) return content;
  const lines = content.split(/\r?\n/);
  const header = lines[0]?.trim() ?? "";
  if (!/^[\u{1F4CB}]?\s*[*_]*resposta\s+do\s+formul/iu.test(header)) return content;

  return lines
    .map((line) => {
      const trimmed = line.trim();
      const match = trimmed.match(/^(\*+)(.+?)\1$/);
      if (!match) return line;
      const current = match[2].trim();
      const next = matchFlowFieldLabel(current, fields);
      if (!next || normalizeFlowMatchKey(next) === normalizeFlowMatchKey(current)) return line;
      const pad = line.match(/^\s*/)?.[0] ?? "";
      return `${pad}*${next}*`;
    })
    .join("\n");
}

export function cleanFlowFieldLabel(k: string): string {
  let s = k.replace(/^screen_\d+_/i, "").replace(/_\d+$/, "");
  s = s.replace(/_+/g, " ").trim();
  if (!s) return "Campo";
  return s
    .split(" ")
    .map((w, idx) => {
      if (w.length === 0) return w;
      const lower = w.toLowerCase();
      if (idx > 0 && LOWERCASE_TITLE_STOPWORDS.has(lower)) return lower;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

/**
 * Limpa um valor de resposta do Flow.
 *
 * Opções de single/multi-select chegam como `<idx>_Texto_Da_Opcao`
 * (ex.: `0_SIM`, `2_Noite`, `0_1_ano_do_ensino_médio`,
 * `0_Anoto_e_falo_com_o_supervisor_😅`). Removemos o índice no
 * início e voltamos os underscores pra espaço. Datas ISO viram
 * DD/MM/AAAA. Arrays e strings com vírgula viram lista limpa.
 */
function cleanFlowFieldValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "Sim" : "Não";
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) {
    // Envio sem anexo (DocumentPicker/PhotoPicker vazio) chega como [].
    if (v.length === 0) return "—";
    const files = flowMediaFileLines(v);
    if (files) return files;
    return v
      .map((item) => cleanFlowFieldValue(item))
      .filter((s) => s && s !== "—")
      .join(", ");
  }
  if (typeof v === "object") {
    return flowMediaFileLines([v]) ?? JSON.stringify(v);
  }
  let s = String(v);

  // Data ISO (YYYY-MM-DD) → DD/MM/AAAA
  const isoDate = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  if (isoDate) {
    return `${isoDate[3]}/${isoDate[2]}/${isoDate[1]}`;
  }

  // Multi-select pode vir como "1_Tarde, 0_Manhã" — limpa cada item
  // separadamente. Heurística: se contém ", " e mais de um termo
  // começa com "<dígito>_", trata como lista.
  if (s.includes(", ")) {
    const parts = s.split(", ");
    const allOptions = parts.every((p) => /^\d+_/.test(p));
    if (allOptions) {
      return parts.map((p) => cleanSingleOption(p)).join(", ");
    }
  }

  return cleanSingleOption(s);
}

/**
 * Anexo de DocumentPicker/PhotoPicker chega como array de
 * `{ id, mime_type, sha256, file_name }`. No chat vira `📎 nome`, um por
 * linha (ou "N arquivos" sem nome). Mesmo critério de mídia que
 * `extractFlowMediaItems` (id + mime ou nome). `null` se não for mídia.
 */
function flowMediaFileLines(list: unknown[]): string | null {
  const names: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const o = item as Record<string, unknown>;
    const id = String(o.id ?? o.media_id ?? "").trim();
    const mime = String(o.mime_type ?? o.mimeType ?? "").trim();
    const name = String(o.file_name ?? o.fileName ?? "").trim();
    if (!id || (!mime && !name)) return null;
    names.push(name);
  }
  if (names.every((n) => !n)) return list.length === 1 ? "1 arquivo" : `${list.length} arquivos`;
  return names.map((n) => `📎 ${n || "arquivo"}`).join("\n");
}

function cleanSingleOption(s: string): string {
  // Remove índice de opção no início (ex.: "0_SIM" → "SIM")
  let cleaned = s.replace(/^\d+_/, "");
  // Converte underscores em espaços
  cleaned = cleaned.replace(/_+/g, " ").trim();
  return cleaned || "—";
}

export function formatWhatsappFlowResponse(nfm: Record<string, unknown>): string | null {
  const parsed = parseWhatsappFlowResponsePayload(nfm);
  if (!parsed) return null;

  const flowName = parsed.flowMetaName;
  // Nome do flow vem como o operador definiu na Meta (ex.:
  // `cadastro_estagiario`, `form_clt`). Só substituímos underscores
  // por espaço — não removemos prefixo numérico (não é uma opção
  // de single-select).
  const prettyName = flowName ? flowName.replace(/_+/g, " ").trim() : null;
  const headerLabel = prettyName
    ? `📋 *Resposta do formulário* — _${prettyName}_`
    : `📋 *Resposta do formulário*`;

  // Layout pergunta / resposta com linha em branco entre pares.
  // WhatsApp renderiza *bold* e _italic_ nativamente, então o
  // operador vê hierarquia visual sem precisar parsear texto.
  const blocks = Object.entries(parsed.payload).map(([k, v]) => {
    const label = cleanFlowFieldLabel(k);
    const value = cleanFlowFieldValue(v);
    return `*${label}*\n↳ ${value}`;
  });

  const full = `${headerLabel}\n\n${blocks.join("\n\n")}`;
  // Limite ampliado de 1000 → 2000 chars porque formulários com 6+
  // campos chegavam truncados em produção.
  return full.length > 2000 ? `${full.slice(0, 2000)}…` : full;
}

/**
 * Impressão digital de uma resposta de Flow pelos VALORES (não pelas chaves).
 *
 * A mesma submissão já chegou ao CRM como duas mensagens da Meta, com wamid e
 * nomes de campo diferentes (`name` × `nome_completo`) e os mesmos valores —
 * o operador via o formulário duas vezes. Comparar só os valores, na mesma
 * forma em que aparecem no card (`cleanFlowFieldValue`), pega a cópia.
 * `null` quando há poucos valores para afirmar que é a mesma resposta.
 */
export function flowResponseFingerprint(payload: Record<string, unknown>): string | null {
  const values = Object.values(payload)
    .map((v) => cleanFlowFieldValue(v).trim().toLowerCase())
    .filter((v) => v && v !== "—");
  if (values.length < 2) return null;
  return values.sort().join("\u0001");
}

/** Mesma impressão digital, a partir do texto gravado por `formatWhatsappFlowResponse`. */
export function flowResponseFingerprintFromContent(content: string): string | null {
  if (!/resposta do formul[aá]rio/i.test(content.split("\n")[0] ?? "")) return null;
  if (content.endsWith("…")) return null; // truncado: não dá para comparar
  // Valor pode ter mais de uma linha (um anexo por linha): as linhas
  // seguintes ao "↳", até a linha em branco, fazem parte dele.
  const raw: string[] = [];
  let inValue = false;
  for (const line of content.split(/\r?\n/)) {
    const l = line.trim();
    if (l.startsWith("↳")) {
      raw.push(l.replace(/^↳\s*/, "").trim());
      inValue = true;
    } else if (!l) {
      inValue = false;
    } else if (inValue) {
      raw[raw.length - 1] += `\n${l}`;
    }
  }
  const values = raw.map((v) => v.toLowerCase()).filter((v) => v && v !== "—");
  if (values.length < 2) return null;
  return values.sort().join("\u0001");
}
