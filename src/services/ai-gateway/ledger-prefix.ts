/** Prefixo das linhas do registro durável de ações do gateway (leve: sem dependências, usado também pela rota de configurações). */
export const ACTION_LEDGER_PREFIX = "ai.gw.once:";
/** A chave pertence ao registro (ou é ela mesma o prefixo). */
export const isLedgerKey = (key: string): boolean => key.startsWith(ACTION_LEDGER_PREFIX);
/** O prefixo pedido abrangeria o registro (ex.: "ai."): a resposta precisa filtrá-lo. */
export const coversLedger = (prefix: string): boolean => ACTION_LEDGER_PREFIX.startsWith(prefix);
