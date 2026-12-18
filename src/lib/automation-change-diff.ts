/**
 * O que mudou numa automação, em formato que pode ser guardado e lido depois.
 *
 * Regra de privacidade: o registro guarda QUAIS campos mudaram, nunca o
 * conteúdo. Configuração de passo e de gatilho carrega texto de mensagem,
 * telefone, e-mail, URL e cabeçalho de webhook — nada disso sai daqui. Os
 * únicos valores preservados são o nome da automação, o tipo do gatilho e os
 * interruptores (ligada, execução manual, seguir após resposta do atendente).
 */
import { stepTypeLabel, triggerTypeLabel } from "@/lib/automation-workflow";

type StepLike = { id: string; type: string; config: unknown };

export type AutomationSnapshot = {
  name: string;
  description: string | null;
  triggerType: string;
  triggerConfig: unknown;
  active: boolean;
  allowManualRun: boolean;
  keepRunningOnAgentReply: boolean;
  steps: StepLike[];
};

export type AutomationChange =
  | { kind: "name"; from: string; to: string }
  | { kind: "description" }
  | { kind: "active"; to: boolean }
  | { kind: "allow_manual_run"; to: boolean }
  | { kind: "keep_running_on_agent_reply"; to: boolean }
  | { kind: "trigger_type"; from: string; to: string }
  | { kind: "trigger_config"; fields: string[] }
  | { kind: "step_added"; stepType: string; position: number }
  | { kind: "step_removed"; stepType: string; position: number }
  | { kind: "step_changed"; stepType: string; position: number; fields: string[] }
  | { kind: "steps_reordered" }
  /** Só a posição dos blocos no desenho; não muda o que a automação faz. */
  | { kind: "layout" }
  /** Caminho da régua de inscrição ligado ou desligado pela integração. */
  | { kind: "route"; route: string; to: boolean }
  /** Alterações além do limite guardado por registro. */
  | { kind: "more"; count: number };

const MAX_CHANGES = 60;
const MAX_FIELDS = 30;
const MAX_TEXT = 200;

function clip(value: string): string {
  return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT - 1)}…` : value;
}

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** O editor grava a posição do bloco e outras marcas do desenho com `__`. */
function isLayoutKey(key: string): boolean {
  return key.startsWith("__");
}

/** Texto estável para comparar: ordem de chaves não conta; vazio = ausente. */
function canonical(v: unknown, layout: boolean): string {
  if (v === null || v === undefined || v === "") return "";
  if (Array.isArray(v)) return `[${v.map((i) => canonical(i, layout)).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const parts = Object.keys(o)
      .filter((k) => layout || !isLayoutKey(k))
      .sort()
      .map((k) => [k, canonical(o[k], layout)] as const)
      .filter(([, val]) => val !== "")
      .map(([k, val]) => `${JSON.stringify(k)}:${val}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(v) ?? "";
}

function changedFields(before: unknown, after: unknown): string[] {
  const b = asObject(before);
  const a = asObject(after);
  const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
  return [...keys]
    .filter((k) => !isLayoutKey(k) && canonical(b[k], false) !== canonical(a[k], false))
    .sort()
    .slice(0, MAX_FIELDS)
    .map(clip);
}

function layoutDiffers(before: unknown, after: unknown): boolean {
  return canonical(before, true) !== canonical(after, true);
}

/**
 * Casa os passos pelo id. Cliente antigo da API pode salvar sem os ids (o
 * servidor gera outros): sem nenhum id em comum, casa por tipo e ordem, para
 * não registrar "removeu tudo e adicionou tudo".
 */
function matchSteps(before: StepLike[], after: StepLike[]): Map<number, number> {
  const pairs = new Map<number, number>();
  const afterById = new Map(after.map((s, i) => [s.id, i]));
  before.forEach((s, i) => {
    const j = afterById.get(s.id);
    if (j !== undefined) pairs.set(i, j);
  });
  if (pairs.size > 0) return pairs;
  const used = new Set<number>();
  before.forEach((s, i) => {
    const j = after.findIndex((t, k) => !used.has(k) && t.type === s.type);
    if (j >= 0) {
      used.add(j);
      pairs.set(i, j);
    }
  });
  return pairs;
}

export function diffAutomation(
  before: AutomationSnapshot,
  after: AutomationSnapshot,
): AutomationChange[] {
  const out: AutomationChange[] = [];
  if (before.name !== after.name) {
    out.push({ kind: "name", from: clip(before.name), to: clip(after.name) });
  }
  if ((before.description ?? "") !== (after.description ?? "")) out.push({ kind: "description" });
  if (before.active !== after.active) out.push({ kind: "active", to: after.active });
  if (before.allowManualRun !== after.allowManualRun) {
    out.push({ kind: "allow_manual_run", to: after.allowManualRun });
  }
  if (before.keepRunningOnAgentReply !== after.keepRunningOnAgentReply) {
    out.push({ kind: "keep_running_on_agent_reply", to: after.keepRunningOnAgentReply });
  }
  if (before.triggerType !== after.triggerType) {
    out.push({ kind: "trigger_type", from: clip(before.triggerType), to: clip(after.triggerType) });
  }
  const triggerFields = changedFields(before.triggerConfig, after.triggerConfig);
  if (triggerFields.length > 0) out.push({ kind: "trigger_config", fields: triggerFields });

  const pairs = matchSteps(before.steps, after.steps);
  const matchedAfter = new Set(pairs.values());
  let layout = layoutDiffers(before.triggerConfig, after.triggerConfig);

  before.steps.forEach((s, i) => {
    if (!pairs.has(i)) out.push({ kind: "step_removed", stepType: clip(s.type), position: i + 1 });
  });
  after.steps.forEach((s, j) => {
    if (!matchedAfter.has(j)) {
      out.push({ kind: "step_added", stepType: clip(s.type), position: j + 1 });
    }
  });
  for (const [i, j] of pairs) {
    const b = before.steps[i];
    const a = after.steps[j];
    const fields = changedFields(b.config, a.config);
    if (b.type !== a.type) fields.unshift("type");
    if (fields.length > 0) {
      out.push({ kind: "step_changed", stepType: clip(a.type), position: j + 1, fields });
    }
    layout ||= layoutDiffers(b.config, a.config);
  }
  const order = [...pairs.values()];
  if (order.some((j, k) => k > 0 && j < order[k - 1])) out.push({ kind: "steps_reordered" });

  if (out.length === 0 && layout) out.push({ kind: "layout" });
  return out.length > MAX_CHANGES
    ? [...out.slice(0, MAX_CHANGES), { kind: "more", count: out.length - MAX_CHANGES }]
    : out;
}

// ── Leitura ──────────────────────────────────────────────────────

/** Nome em português dos campos mais comuns; o resto aparece como "configuração". */
const FIELD_LABELS: Record<string, string> = {
  type: "tipo do passo",
  content: "texto",
  body: "texto",
  message: "texto",
  caption: "legenda",
  header: "cabeçalho",
  footer: "rodapé",
  subject: "assunto",
  buttons: "botões",
  rows: "opções da lista",
  options: "opções",
  components: "variáveis do modelo",
  templateName: "modelo",
  templateLabel: "modelo",
  languageCode: "idioma do modelo",
  mediaUrl: "arquivo",
  headerMediaUrl: "arquivo",
  uploadedFileName: "arquivo",
  headerUploadedFileName: "arquivo",
  mediaType: "tipo de arquivo",
  headerMediaType: "tipo de arquivo",
  flowDefinitionId: "formulário",
  flowName: "formulário",
  channelId: "canal",
  channelIds: "canais",
  channel: "canal",
  allowedChannelIds: "canais",
  branches: "condições",
  conditions: "condições",
  _branches: "condições",
  rules: "regras",
  schedule: "horários",
  timezone: "fuso horário",
  waitMs: "tempo de espera",
  timeoutMs: "tempo de espera",
  timeoutAction: "ação quando o tempo acaba",
  failureAction: "ação em caso de falha",
  saveToVariable: "variável",
  stageId: "etapa",
  stageIds: "etapas",
  stageName: "etapa",
  toStageId: "etapa",
  fromStageId: "etapa de origem",
  pipelineId: "funil",
  pipelineIds: "funis",
  tagId: "tag",
  tagIds: "tags",
  tagName: "tag",
  tagRoutes: "caminhos por tag",
  field: "campo",
  value: "valor",
  departmentId: "departamento",
  departmentIds: "departamentos",
  userId: "responsável",
  agentUserId: "agente",
  agentId: "agente",
  productId: "produto",
  productName: "produto",
  tabulationId: "tabulação",
  tabulationLabel: "tabulação",
  url: "endereço do webhook",
  method: "método do webhook",
  headers: "cabeçalhos do webhook",
  startWhileAiAttends: "começar mesmo com a IA atendendo",
};

function fieldList(fields: string[]): string {
  const labels = new Set<string>();
  let other = false;
  for (const f of fields) {
    if (/stepid$/i.test(f)) labels.add("ligação com outros passos");
    else if (FIELD_LABELS[f]) labels.add(FIELD_LABELS[f]);
    else other = true;
  }
  if (other) labels.add(labels.size > 0 ? "outras configurações" : "configuração");
  return [...labels].join(", ");
}

/** Frase de uma alteração, pronta para a tela. */
export function describeChange(c: AutomationChange): string {
  switch (c.kind) {
    case "name":
      return `Renomeou de “${c.from}” para “${c.to}”`;
    case "description":
      return "Alterou a descrição";
    case "active":
      return c.to ? "Ligou a automação" : "Desligou a automação";
    case "allow_manual_run":
      return c.to ? "Liberou a execução manual pela conversa" : "Retirou a execução manual pela conversa";
    case "keep_running_on_agent_reply":
      return c.to
        ? "Passou a continuar depois que o atendente responde"
        : "Deixou de continuar depois que o atendente responde";
    case "trigger_type":
      return `Trocou o gatilho de “${triggerTypeLabel(c.from)}” para “${triggerTypeLabel(c.to)}”`;
    case "trigger_config":
      return `Alterou o gatilho: ${fieldList(c.fields)}`;
    case "step_added":
      return `Adicionou o passo ${c.position} (${stepTypeLabel(c.stepType)})`;
    case "step_removed":
      return `Removeu o passo ${c.position} (${stepTypeLabel(c.stepType)})`;
    case "step_changed":
      return `Alterou o passo ${c.position} (${stepTypeLabel(c.stepType)}): ${fieldList(c.fields)}`;
    case "steps_reordered":
      return "Mudou a ordem dos passos";
    case "layout":
      return "Reorganizou o desenho do fluxo, sem mudar o que ele faz";
    case "route":
      return `${c.to ? "Ligou" : "Desligou"} o caminho “${c.route}” da régua`;
    case "more":
      return c.count === 1 ? "E mais 1 alteração" : `E mais ${c.count} alterações`;
    default:
      return "Alterou a automação";
  }
}
