/**
 * `distribution.autoOnInbound` — o webhook de inbound distribui sozinho
 * conversa sem responsável (sem precisar de bloco na automação, ferramenta
 * da IA ou redistribuição manual).
 *
 * Mora fora de `pending-shared.ts` para o signup gravar o valor da org nova
 * sem puxar o motor de distribuição.
 *
 * Padrões:
 *   - Org que NÃO tem a chave salva (todas as criadas antes desta mudança)
 *     continua LIGADA: `LEGACY_AUTO_ON_INBOUND_DEFAULT`. Nada muda para elas.
 *   - Org nova nasce com a chave gravada DESLIGADA
 *     (`NEW_ORG_AUTO_ON_INBOUND`): distribuição só quando a org pedir
 *     (automação, IA ou operador) ou ligar na tela de Distribuição.
 */
export const AUTO_ON_INBOUND_KEY = "distribution.autoOnInbound";

/** Leitura quando a org não tem a chave salva (orgs anteriores a esta mudança). */
export const LEGACY_AUTO_ON_INBOUND_DEFAULT = true;

/** Valor gravado no signup de toda org nova. */
export const NEW_ORG_AUTO_ON_INBOUND = false;
