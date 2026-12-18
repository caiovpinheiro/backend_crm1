/** Headers injetados no middleware (Edge) — só strings, sem deps Node. */

export const CRM_API_PATH_HEADER = "x-crm-api-path";
export const CRM_HTTP_METHOD_HEADER = "x-crm-http-method";
export const CRM_REQUEST_ID_HEADER = "x-crm-request-id";
/**
 * "1" quando o GET traz `search`/`q` preenchido (classe de custo `heavy_read`,
 * ver `api-cost-class.ts`). Só o flag — o termo buscado não viaja em header.
 */
export const CRM_API_SEARCH_HEADER = "x-crm-api-search";
/**
 * "1" quando a query traz exatamente `counts=1` (contadores das filas do
 * inbox, classe de custo `report_read`). Mesmo mecanismo do header de busca:
 * o middleware apaga o que o cliente mandar e regrava o sinal; o valor da
 * query nunca viaja.
 */
export const CRM_API_COUNTS_HEADER = "x-crm-api-counts";
