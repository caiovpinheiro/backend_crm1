/** Moeda da organização: configuração `org.money` ({ currency: ISO 4217, locale: BCP 47 }). Sem registro vale o padrão de hoje. */
import { getOrgSettingFor } from "@/lib/org-settings";

export const ORG_MONEY_KEY = "org.money";
export type OrgMoney = { currency: string; locale: string };
export const DEFAULT_MONEY: OrgMoney = { currency: "BRL", locale: "pt-BR" };

export async function orgMoney(orgId: string): Promise<OrgMoney> {
  try {
    const raw = await getOrgSettingFor(orgId, ORG_MONEY_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<OrgMoney>) : null;
    const m = { currency: v?.currency || DEFAULT_MONEY.currency, locale: v?.locale || DEFAULT_MONEY.locale };
    moneyFormat(m); // moeda ou idioma inválido cai no padrão
    return m;
  } catch { return DEFAULT_MONEY; }
}

export const moneyFormat = (m: OrgMoney) => new Intl.NumberFormat(m.locale, { style: "currency", currency: m.currency });

/** "1,299.00", "1.299,00", "1299", "1.299" → 1299. O último separador só é decimal com 1 ou 2 casas depois dele. */
export function parseAmount(raw: string): number | null {
  const m = /^(\d[\d.,  ]*?)(?:[.,](\d{1,2}))?$/.exec(raw.trim().replace(/[.,]+$/, ""));
  if (!m) return null;
  const n = Number(`${m[1].replace(/\D/g, "")}.${m[2] ?? "0"}`);
  return Number.isFinite(n) ? n : null;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NUM = "\\d+(?:[.,\\u00a0]\\d{3})*(?:[.,]\\d{1,2})?(?!\\d)";

/**
 * Expressão dos valores em dinheiro na moeda da organização: símbolo ou código antes ou depois do número, ou o nome
 * da moeda no idioma dela. Nada de moeda escrito à mão: tudo vem do Intl.
 */
export function moneyPattern(m: OrgMoney): RegExp {
  const part = (currencyDisplay: "symbol" | "narrowSymbol" | "code" | "name", n = 1) =>
    new Intl.NumberFormat(m.locale, { style: "currency", currency: m.currency, currencyDisplay }).formatToParts(n).find((p) => p.type === "currency")?.value ?? "";
  const signs = [...new Set([part("symbol"), part("narrowSymbol"), part("code")])].filter(Boolean).sort((a, b) => b.length - a.length).map(esc).join("|");
  const names = [...new Set([part("name", 1), part("name", 2)].map((x) => x.split(" ")[0]))].filter((x) => x.length > 2).sort((a, b) => b.length - a.length).map(esc).join("|");
  const after = [signs, names].filter(Boolean).join("|");
  return new RegExp(`(?:${signs})\\s?(${NUM})|(?<![\\d.,])(${NUM})\\s?(?:${after})(?!\\p{L})`, "giu");
}
