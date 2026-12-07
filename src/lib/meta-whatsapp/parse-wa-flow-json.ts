/**
 * Converte Flow JSON da Meta (v4–v7) para telas/campos do CRM.
 * Suporta Form wrapper, múltiplas telas, Footer payload e componentes aninhados (If, etc.).
 *
 * Flows de várias telas: a tela 1 manda as respostas para a tela 2 via
 * `navigate` (`payload: { nome: "${form.nome}" }`) e a última tela devolve
 * tudo no `complete` (`payload: { nome: "${data.nome}", arquivo: "${form.arquivo}" }`).
 * Os `${data.*}` são REPASSE de respostas de telas anteriores, não perguntas
 * novas — antes viravam campos duplicados na última tela. Agora cada pergunta
 * aparece uma vez, na tela do componente, com a chave que chega no webhook
 * (a do `complete`).
 */

import type { CrmFlowScreenInput } from "@/lib/meta-whatsapp/build-static-wa-flow-json";

const INPUT_COMPONENT_TYPES = new Set([
  "TextInput",
  "TextArea",
  "Dropdown",
  "RadioButtonsGroup",
  "CheckboxGroup",
  "DatePicker",
  "OptIn",
  "ChipsSelector",
]);

/** Componentes de upload: a resposta é uma lista de mídias (id/file_name/mime_type). */
const FILE_COMPONENT_TYPES: Record<string, string> = {
  DocumentPicker: "DOCUMENT",
  PhotoPicker: "PHOTO",
};

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function parseDataSourceOptions(component: Record<string, unknown>): string[] {
  const ds = arr(component["data-source"]);
  const out: string[] = [];
  for (const raw of ds) {
    const row = obj(raw);
    const title = str(row.title) || str(row.id);
    if (title) out.push(title);
  }
  return out;
}

function mapInputTypeFromMeta(componentType: string, inputType: string): string {
  const t = inputType.toLowerCase();
  if (t === "email") return "EMAIL";
  if (t === "phone") return "PHONE";
  if (componentType === "TextArea" || t === "textarea") return "TEXTAREA";
  if (componentType === "DatePicker") return "DATE";
  if (componentType === "Dropdown") return "DROPDOWN";
  if (componentType === "RadioButtonsGroup") return "RADIO";
  if (componentType === "CheckboxGroup" || componentType === "ChipsSelector") return "MULTI_SELECT";
  return "TEXT";
}

type ParsedField = {
  fieldKey: string;
  label: string;
  fieldType: string;
  required: boolean;
  options: string[];
};

type ComponentField = ParsedField & {
  /** `name` do componente no JSON da Meta. */
  name: string;
  /** Chave com que a resposta chega no webhook (payload do `complete`). */
  responseKey: string | null;
};

function sanitizeKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

function parseComponentToField(component: Record<string, unknown>): ComponentField | null {
  const type = str(component.type);
  const fileType = FILE_COMPONENT_TYPES[type];
  if (!INPUT_COMPONENT_TYPES.has(type) && !fileType) return null;

  const name = str(component.name);
  if (!name) return null;

  const fieldKey = sanitizeKey(name);
  const label =
    str(component.label) ||
    str(component.description) ||
    str(component["alt-text"]) ||
    fieldKey.replace(/_/g, " ");

  const minUploads = Number(
    component["min-uploaded-documents"] ?? component["min-uploaded-photos"] ?? 0,
  );

  return {
    name,
    responseKey: null,
    fieldKey,
    label: label.slice(0, 120),
    fieldType: fileType ?? mapInputTypeFromMeta(type, str(component["input-type"]) || type),
    required: Boolean(component.required) || (Number.isFinite(minUploads) && minUploads > 0),
    options: fileType ? [] : parseDataSourceOptions(component),
  };
}

/** Percorre árvore de componentes (Form, If, layout, etc.). */
function walkComponents(nodes: unknown[], acc: ComponentField[]): void {
  for (const raw of nodes) {
    const node = obj(raw);
    const type = str(node.type);

    if (type === "Form") {
      walkComponents(arr(node.children), acc);
      continue;
    }

    if (type === "If") {
      walkComponents(arr(node.then), acc);
      walkComponents(arr(node.else), acc);
      continue;
    }

    if (type === "Switch") {
      const cases = obj(node.cases);
      for (const caseChildren of Object.values(cases)) {
        walkComponents(arr(caseChildren), acc);
      }
      continue;
    }

    const field = parseComponentToField(node);
    if (field) {
      const exists = acc.some((f) => f.name === field.name);
      if (!exists) acc.push(field);
    }

    for (const key of ["children", "then", "else"]) {
      const nested = arr(node[key]);
      if (nested.length > 0) walkComponents(nested, acc);
    }
  }
}

type FlowAction = {
  screenId: string;
  name: string;
  /** Tela de destino (só `navigate`). */
  next: string | null;
  payload: Record<string, unknown>;
};

/** Todas as ações (`on-click-action`, `on-select-action`, ...) de uma tela, em qualquer profundidade. */
function collectActions(screenId: string, node: unknown, acc: FlowAction[]): void {
  if (Array.isArray(node)) {
    for (const n of node) collectActions(screenId, n, acc);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
    if (/^on-[a-z-]*action$/.test(key) && val && typeof val === "object" && !Array.isArray(val)) {
      const action = val as Record<string, unknown>;
      acc.push({
        screenId,
        name: str(action.name),
        next: str(obj(action.next).name) || null,
        payload: obj(action.payload),
      });
    }
    if (val && typeof val === "object") collectActions(screenId, val, acc);
  }
}

type PayloadRef = { kind: "form" | "data"; screen: string | null; key: string };

/** `${form.x}`, `${data.x}`, `${screen.TELA.form.x}`, `${screen.TELA.data.x}`. */
function parsePayloadRef(v: unknown): PayloadRef | null {
  if (typeof v !== "string") return null;
  const m = v.match(/\$\{(?:screen\.([A-Za-z0-9_]+)\.)?(form|data)\.([A-Za-z0-9_]+)\}/);
  if (!m) return null;
  return { kind: m[2] as "form" | "data", screen: m[1] ?? null, key: m[3]! };
}

/**
 * Extrai telas e campos a partir do JSON exportado pela Meta.
 */
export function parseWaFlowJsonToCrmScreens(
  flowJson: Record<string, unknown>,
): CrmFlowScreenInput[] {
  const metaScreens = arr(flowJson.screens).map(obj);

  const screens = metaScreens.map((sc, idx) => {
    const id = str(sc.id) || `SCREEN_${idx}`;
    const fields: ComponentField[] = [];
    walkComponents(arr(obj(sc.layout).children), fields);
    const actions: FlowAction[] = [];
    collectActions(id, sc.layout, actions);
    return { id, title: str(sc.title) || str(sc.id) || "Formulário", fields, actions };
  });

  const byId = new Map(screens.map((s) => [s.id, s]));
  const allActions = screens.flatMap((s) => s.actions);

  /** Segue `${data.x}` de volta até o componente que gerou a resposta. */
  const resolveRef = (ref: PayloadRef, screenId: string, depth = 0): ComponentField | null => {
    if (depth > 20) return null;
    const sid = ref.screen ?? screenId;
    if (ref.kind === "form") {
      const own = byId.get(sid)?.fields.find((f) => f.name === ref.key);
      if (own) return own;
      for (const s of screens) {
        const f = s.fields.find((x) => x.name === ref.key);
        if (f) return f;
      }
      return null;
    }
    for (const a of allActions) {
      if (a.name !== "navigate" || a.next !== sid) continue;
      if (!(ref.key in a.payload)) continue;
      const inner = parsePayloadRef(a.payload[ref.key]);
      if (!inner) continue;
      const found = resolveRef(inner, a.screenId, depth + 1);
      if (found) return found;
    }
    return null;
  };

  // Chaves do `complete` = chaves da resposta no webhook. Referências a
  // componentes renomeiam o campo; o resto (constantes, dados de endpoint)
  // vira campo extra na tela do `complete`, como antes.
  const extrasByScreen = new Map<string, ParsedField[]>();
  for (const a of allActions) {
    if (a.name !== "complete") continue;
    for (const [key, val] of Object.entries(a.payload)) {
      if (key === "flow_token" || key.startsWith("__")) continue;
      const ref = parsePayloadRef(val);
      const field = ref ? resolveRef(ref, a.screenId) : null;
      if (field) {
        if (!field.responseKey) field.responseKey = key;
        continue;
      }
      const fieldKey = sanitizeKey(ref?.kind === "form" ? ref.key : key);
      if (!fieldKey) continue;
      const list = extrasByScreen.get(a.screenId) ?? [];
      list.push({
        fieldKey,
        label: fieldKey.replace(/_/g, " "),
        fieldType: "TEXT",
        required: false,
        options: [],
      });
      extrasByScreen.set(a.screenId, list);
    }
  }

  const seen = new Set<string>();
  const result: CrmFlowScreenInput[] = [];
  for (const s of screens) {
    const fields: ParsedField[] = [];
    const candidates: ParsedField[] = [
      ...s.fields.map((f) => ({
        fieldKey: sanitizeKey(f.responseKey ?? f.name),
        label: f.label,
        fieldType: f.fieldType,
        required: f.required,
        options: f.options,
      })),
      ...(extrasByScreen.get(s.id) ?? []),
    ];
    for (const f of candidates) {
      if (!f.fieldKey || seen.has(f.fieldKey)) continue;
      seen.add(f.fieldKey);
      fields.push(f);
    }
    if (fields.length === 0) continue;
    result.push({
      title: s.title.slice(0, 80),
      fields: fields.map((f) => ({
        fieldKey: f.fieldKey,
        label: f.label,
        fieldType: f.fieldType,
        required: f.required,
        options: f.options,
      })),
    });
  }

  if (result.length > 0) {
    return result;
  }

  return [
    {
      title: "Formulário",
      fields: [
        {
          fieldKey: "resposta",
          label: "Resposta (reimporte da Meta ou edite o JSON)",
          fieldType: "TEXT",
          required: false,
          options: [],
        },
      ],
    },
  ];
}
