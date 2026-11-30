/**
 * Headers do step `webhook` da automação → pares [nome, valor].
 *
 * A tela (webhook-step-config.tsx) grava `headers` como LISTA `[{ key, value }]`
 * (mesmo formato de `queryParams`); configs antigas/importadas usam OBJETO
 * `{ "Nome": "valor" }`. O executor só lia o objeto, então todo header
 * configurado pela tela era descartado em silêncio (ex.: o `X-Inscricao-Token`
 * do serviço de inscrição automática chegava vazio → 401).
 *
 * Aceita os dois formatos; ignora chave vazia e valor que não seja string.
 * Na lista, chave repetida: a última vence (igual a `Headers.set`).
 */
export function webhookHeaderEntries(raw: unknown): Array<[string, string]> {
  if (Array.isArray(raw)) {
    const out: Array<[string, string]> = [];
    for (const item of raw) {
      if (item === null || typeof item !== "object") continue;
      const key = (item as { key?: unknown }).key;
      const value = (item as { value?: unknown }).value;
      if (typeof key !== "string" || !key.trim() || typeof value !== "string") continue;
      out.push([key.trim(), value]);
    }
    return out;
  }
  if (raw !== null && typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>)
      .filter((e): e is [string, string] => Boolean(e[0].trim()) && typeof e[1] === "string")
      .map(([k, v]) => [k.trim(), v]);
  }
  return [];
}
