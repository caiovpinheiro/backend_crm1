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
 *
 * Vale para todas as orgs (roda no handler comum do webhook da Cloud API).
 * O ref é gravado em `messages.site_ref` e só sai pelo passo "Enviar
 * webhook" das automações (`{{conversation.lastInboundMessageRef}}`).
 */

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
