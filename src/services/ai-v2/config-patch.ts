/**
 * Alterações pontuais na configuração do agente, no formato que a revisão
 * com IA devolve: caminho + operação. O caminho usa pontos e seletores:
 *   "fallback.noSource.message"
 *   "themes[id=t1].when"                    (item de lista pelo id)
 *   "rules[id=r1].conditions[0].values"     (item pela posição)
 * Operações: "set" (troca o valor), "add" (acrescenta a uma lista, sem
 * repetir), "remove" (tira da lista o valor; sem valor, tira o item
 * selecionado no fim do caminho). Nada é aplicado sem validar a config.
 * Nenhum domínio de cliente.
 */

export type V2ConfigChange = { path: string; op: "set" | "add" | "remove"; value?: unknown };

/**
 * Campos que sugestão automática (revisão com IA, escuta da equipe) nunca
 * altera: o operador muda à mão. Valem no topo da configuração.
 *  - publicação: quem atende (números de teste, canais), o modelo e a
 *    autonomia — tirar os números de teste fazia o agente atender todo mundo;
 *  - conferência das afirmações e o que acontece quando ela barra;
 *  - domínios de link permitidos;
 *  - política de produto (o que o agente pode mostrar do catálogo);
 *  - teto de custo (dinheiro, tokens e chamadas de ferramenta por turno);
 *  - listas de ação: ferramentas e formulários que o agente pode acionar, e
 *    as etiquetas/etapas que essas ações podem usar (`actionOptions`: lista
 *    vazia não restringe, então tirar o último item libera todas; mover etapa
 *    dispara automação de etapa).
 */
export const PUBLICATION_CONFIG_PATHS = ["allowedPhoneNumbers", "channelIds", "model", "autonomyMode"];
export const GUARD_CONFIG_PATHS = [
  "groundingCheck", "offerNameCheck", "groundingFallback", "groundingEvidenceShare",
  "allowedDomains",
  "productPolicy",
  "costCap", "dailyTokenCap", "toolGovernor",
  "enabledTools", "allowedFlowIds", "actionOptions",
];
export const PROTECTED_CONFIG_PATHS = [...PUBLICATION_CONFIG_PATHS, ...GUARD_CONFIG_PATHS];

/**
 * Os mesmos guardas dentro de um assunto (`themes[]`) ou de um passo do
 * onboarding (`onboarding.steps[]`): a lista de ações de lá substitui a do
 * agente, e o assunto tem a própria política de produto.
 */
export const PROTECTED_NESTED_KEYS = ["allowedTools", "productPolicy"];

/** A alteração toca um campo protegido (pelo caminho). */
export function touchesProtectedPath(path: string): boolean {
  let steps: Step[];
  try {
    steps = parseConfigPath(path);
  } catch {
    return false; // caminho inválido: a aplicação recusa com a mensagem dela
  }
  const keys = steps.filter((s): s is Extract<Step, { kind: "key" }> => s.kind === "key").map((s) => s.key);
  if (PROTECTED_CONFIG_PATHS.includes(keys[0])) return true;
  return keys.slice(1).some((k) => PROTECTED_NESTED_KEYS.includes(k));
}

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});

/** Valor que decide o comportamento: lista vazia = sem restrição; política desligada = nada. */
function canonicalNested(key: string, v: unknown): string {
  if (key === "allowedTools") return JSON.stringify(Array.isArray(v) ? [...v].map(String).sort() : []);
  if (key === "productPolicy") return asRec(v).enabled === true ? JSON.stringify(v) : "off";
  return JSON.stringify(v ?? null);
}

function nestedGuards(config: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const cfg = asRec(config);
  const lists: Array<[string, unknown]> = [["themes", cfg.themes], ["onboarding.steps", asRec(cfg.onboarding).steps]];
  for (const [base, list] of lists) {
    if (!Array.isArray(list)) continue;
    list.forEach((item, i) => {
      const it = asRec(item);
      const sel = typeof it.id === "string" && it.id ? `id=${it.id}` : String(i);
      for (const key of PROTECTED_NESTED_KEYS) out.set(`${base}[${sel}].${key}`, canonicalNested(key, it[key]));
    });
  }
  return out;
}

/**
 * Guardas de assunto/passo que mudam entre duas versões. Pega a troca pelo
 * pai (`themes[id=x]` inteiro, a lista `themes`, `onboarding`), que o
 * caminho sozinho não mostra. Item novo ou removido conta como mudança só se
 * o guarda dele restringe algo (lista não vazia, política ligada).
 */
export function changedNestedGuards(before: unknown, after: unknown): string[] {
  const a = nestedGuards(before);
  const b = nestedGuards(after);
  const empty = (k: string) => canonicalNested(k.slice(k.lastIndexOf(".") + 1), undefined);
  const changed: string[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if ((a.get(k) ?? empty(k)) !== (b.get(k) ?? empty(k))) changed.push(k);
  }
  return changed;
}

/**
 * Todos os campos protegidos que estas alterações tocariam (pelo caminho e,
 * se as alterações aplicam, pela diferença dos guardas de assunto/passo),
 * sem repetição. É o que a tela marca como "ignorado". Alteração que nem
 * aplica só entra pelo caminho: quem chama recebe o erro da aplicação.
 */
export function protectedChangePaths(config: unknown, changes: V2ConfigChange[]): string[] {
  const out = new Set(changes.filter((c) => touchesProtectedPath(c.path)).map((c) => c.path.trim()));
  try {
    for (const p of changedNestedGuards(config, applyConfigChanges(config, changes))) out.add(p);
  } catch {
    // não aplica: fica só o que o caminho já mostrou
  }
  return [...out];
}

/** Primeiro campo protegido que estas alterações tocariam, ou null. */
export function findProtectedChange(config: unknown, changes: V2ConfigChange[]): string | null {
  return protectedChangePaths(config, changes)[0] ?? null;
}

/** A sugestão toca um campo protegido: não é aplicada. */
export class ProtectedChangeError extends Error {
  constructor(readonly path: string) {
    super(protectedChangeMessage(path));
    this.name = "ProtectedChangeError";
  }
}

/**
 * Única porta para aplicar sugestão automática: confere os campos protegidos
 * e aplica, numa função só (quem aplica não tem como pular a checagem).
 * Falha fechada: caminho inválido, seletor que não acha o item ou operação
 * desconhecida lançam e nada é aplicado; campo protegido lança
 * `ProtectedChangeError`. Não grava nada: devolve a configuração nova.
 */
export function applyUnprotectedChanges<T>(config: T, changes: V2ConfigChange[]): T {
  const byPath = changes.find((c) => touchesProtectedPath(c.path));
  if (byPath) throw new ProtectedChangeError(byPath.path);
  const next = applyConfigChanges(config, changes); // lança em caminho/operação inválidos
  const nested = changedNestedGuards(config, next)[0];
  if (nested) throw new ProtectedChangeError(nested);
  return next;
}

/** Mensagem para o operador quando a sugestão toca um campo protegido. */
export function protectedChangeMessage(path: string): string {
  return `Mexe em ${path}, que é protegido (publicação, conferência, domínios, política de produto, teto de custo ou lista de ações): sugestão automática não muda este campo. Só muda por edição manual na configuração do agente, com publicação.`;
}

/** Nomes que levariam ao protótipo dos objetos: nunca aceitos num caminho. */
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/** Um passo do caminho: chave de objeto ou item de lista. */
type Step = { kind: "key"; key: string } | { kind: "index"; index: number } | { kind: "match"; field: string; equals: string };

export function parseConfigPath(path: string): Step[] {
  const steps: Step[] = [];
  for (const raw of path.split(".")) {
    const m = /^([A-Za-z_][\w-]*)((?:\[[^\]]+\])*)$/.exec(raw.trim());
    if (!m || FORBIDDEN_KEYS.has(m[1])) throw new Error(`Caminho inválido: ${path}`);
    steps.push({ kind: "key", key: m[1] });
    for (const s of m[2].matchAll(/\[([^\]]+)\]/g)) {
      const inner = s[1].trim();
      if (/^\d+$/.test(inner)) steps.push({ kind: "index", index: Number(inner) });
      else {
        const eq = /^([\w-]+)=(.+)$/.exec(inner);
        if (!eq || FORBIDDEN_KEYS.has(eq[1])) throw new Error(`Seletor inválido: [${inner}]`);
        steps.push({ kind: "match", field: eq[1], equals: eq[2].replace(/^["']|["']$/g, "") });
      }
    }
  }
  if (steps.length === 0) throw new Error(`Caminho vazio`);
  return steps;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Chave concreta do passo dentro do contêiner atual. */
function resolve(container: unknown, step: Step, path: string): string | number {
  if (step.kind === "key") {
    if (!container || typeof container !== "object" || Array.isArray(container)) throw new Error(`Não é um objeto: ${path}`);
    return step.key;
  }
  if (!Array.isArray(container)) throw new Error(`Não é uma lista: ${path}`);
  const index = step.kind === "index"
    ? step.index
    : container.findIndex((it) => it && typeof it === "object" && String((it as Record<string, unknown>)[step.field]) === step.equals);
  if (index < 0 || index >= container.length) throw new Error(`Item não encontrado: ${path}`);
  return index;
}

/** Valor atual no caminho (para mostrar "de → para"). Caminho inexistente: undefined. */
export function getAtPath(config: unknown, path: string): unknown {
  try {
    let cur: unknown = config;
    for (const step of parseConfigPath(path)) {
      if (cur === undefined || cur === null) return undefined;
      cur = (cur as Record<string | number, unknown>)[resolve(cur, step, path)];
    }
    return cur;
  } catch {
    return undefined;
  }
}

function applyOne(root: unknown, ch: V2ConfigChange): void {
  const steps = parseConfigPath(ch.path);
  let cur: unknown = root;
  // Anda até o contêiner do último passo, criando objetos que faltam.
  for (let i = 0; i < steps.length - 1; i++) {
    const key = resolve(cur, steps[i], ch.path);
    const holder = cur as Record<string | number, unknown>;
    if (!Object.hasOwn(holder, key) || holder[key] === undefined || holder[key] === null) {
      if (steps[i + 1].kind !== "key") throw new Error(`Lista não existe: ${ch.path}`);
      holder[key] = {};
    }
    cur = holder[key];
  }
  const last = steps[steps.length - 1];
  const key = resolve(cur, last, ch.path);
  const holder = cur as Record<string | number, unknown>;
  if (ch.op === "set") {
    holder[key] = ch.value;
    return;
  }
  if (ch.op === "remove" && ch.value === undefined) {
    if (last.kind === "key" || !Array.isArray(cur)) throw new Error(`“remove” sem valor exige um item selecionado: ${ch.path}`);
    (cur as unknown[]).splice(key as number, 1);
    return;
  }
  const items = Array.isArray(ch.value) ? ch.value : [ch.value];
  if (ch.op === "add") {
    const list = holder[key] ?? [];
    if (!Array.isArray(list)) throw new Error(`“add” exige uma lista: ${ch.path}`);
    for (const it of items) if (!list.some((x) => same(x, it))) list.push(it);
    holder[key] = list;
    return;
  }
  if (ch.op === "remove") {
    const list = holder[key];
    if (!Array.isArray(list)) throw new Error(`“remove” exige uma lista: ${ch.path}`);
    holder[key] = list.filter((x) => !items.some((it) => same(x, it)));
    return;
  }
  throw new Error(`Operação inválida: ${String((ch as { op?: unknown }).op)}`);
}

/** Aplica as alterações numa cópia. Erro em qualquer uma: exceção, nada muda. */
export function applyConfigChanges<T>(config: T, changes: V2ConfigChange[]): T {
  const out = structuredClone(config);
  for (const ch of changes) applyOne(out, ch);
  return out;
}
