-- Índices duplicados (cópia idêntica de outro índice da mesma tabela).
--
-- Cada INSERT/UPDATE paga por todos os índices da tabela. Três cópias exatas
-- só custam escrita e disco (~688 MB). Base: catálogo de produção (pg_index,
-- pg_class, pg_stat_user_indexes) de 18/12/2026. Para cada par, mesma tabela,
-- mesmas colunas e ordem, mesma direção, método btree, mesma classe de
-- operador, mesma colação, mesmo predicado parcial, não único, sem
-- constraint, sem identidade de réplica, sem CLUSTER; o que FICA está
-- indisvalid e indisready.
--
--   REMOVE (cópia)                               FICA                                       cópia / uso
--   deal_events_org_type_created_at_idx          deal_events_org_type_created_idx           393 MB /     2 scans
--   meta_webhook_events_received_at_idx          meta_webhook_events_receivedAt_idx         284 MB /    40 scans
--   automation_logs_meta_webhook_event_id_idx    automation_logs_metaWebhookEventId_nn_idx   10 MB /     0 scans
--
-- Quem fica: o do schema.prisma (@@index) ou o criado por migration desta
-- main (20261003120000 e 20261012120000); src/services/db-retention.ts
-- depende de meta_webhook_events_receivedAt_idx e de
-- automation_logs_metaWebhookEventId_nn_idx (a FK ON DELETE SET NULL).
-- As cópias NUNCA estiveram nem no schema.prisma nem nas migrations da main:
-- vieram do PR #128 (que nunca entrou na main) e foram criadas à mão em
-- produção. Banco criado só pelas migrations não tem nenhuma delas; por isso
-- schema.prisma não muda.
--
-- Fora desta migration, de propósito:
--   - deal_events_organizationid_type_createdat_idx (createdAt DESC): NÃO é
--     cópia exata; fica para decisão do dono (ver o PR).
--   - os de pouco uso em conversations e os pares _key/_idx de tags,
--     api_tokens e ai_simple_conversation_states.
--
-- PRODUÇÃO: rode os DROP abaixo ANTES da promoção deste código, fora de
-- transação, UM DE CADA VEZ. O `DROP INDEX` comum pede ACCESS EXCLUSIVE na
-- tabela: ele ENTRA NA FILA atrás de qualquer consulta em andamento e,
-- enquanto espera, segura todo INSERT novo atrás dele — e
-- meta_webhook_events recebe todo webhook da Meta, deal_events e
-- automation_logs recebem toda ação do CRM. O `CONCURRENTLY` não bloqueia
-- escrita (espera só transações antigas terminarem). Ele não roda dentro de
-- transação nem em comando com vários statements: um `-c` por comando no
-- psql, ou um arquivo `-f` (o psql manda um statement por vez).
--
--   DROP INDEX CONCURRENTLY IF EXISTS "deal_events_org_type_created_at_idx";
--   DROP INDEX CONCURRENTLY IF EXISTS "meta_webhook_events_received_at_idx";
--   DROP INDEX CONCURRENTLY IF EXISTS "automation_logs_meta_webhook_event_id_idx";
--
-- Se um DROP CONCURRENTLY for cancelado ou falhar, o índice pode ficar
-- INVALID (ainda ocupando o nome): rode o mesmo comando de novo. Se demorar,
-- há transação antiga aberta (pg_stat_activity, ordenar por xact_start).
--
-- Conferir ANTES (6 linhas: as 3 cópias e os 3 que ficam) e DEPOIS (3
-- linhas, só os que ficam, com indisvalid e indisready = true):
--
--   SELECT t.relname AS tabela, c.relname AS indice, i.indisvalid,
--          i.indisready, pg_size_pretty(pg_relation_size(c.oid)) AS tamanho,
--          s.idx_scan
--     FROM pg_index i
--     JOIN pg_class c ON c.oid = i.indexrelid
--     JOIN pg_class t ON t.oid = i.indrelid
--     LEFT JOIN pg_stat_user_indexes s ON s.indexrelid = i.indexrelid
--    WHERE c.relname IN (
--            'deal_events_org_type_created_at_idx',
--            'deal_events_org_type_created_idx',
--            'meta_webhook_events_received_at_idx',
--            'meta_webhook_events_receivedAt_idx',
--            'automation_logs_meta_webhook_event_id_idx',
--            'automation_logs_metaWebhookEventId_nn_idx')
--    ORDER BY 1, 2;
--
-- Com as cópias já removidas, o bloco abaixo não faz nada: só consulta o
-- catálogo, sem lock nas tabelas. Onde o operador não rodou antes (dev,
-- staging), o bloco remove a cópia só se TODAS as condições valerem:
--   1) o índice que fica existe e está válido, pronto e vivo naquele banco;
--   2) a cópia é idêntica a ele (tabela, colunas, direção, método, classe de
--      operador, colação, predicado) e não sustenta unique, PK, exclusão,
--      constraint, identidade de réplica nem CLUSTER;
--   3) o lock de tabela sai em até 2 s. Senão, NÃO remove e avisa, em vez de
--      parar a ingestão (nem abortar o boot): remova depois com o comando de
--      cima.
-- Em qualquer caso de "não removo" o bloco dá RAISE WARNING (vai para o log do
-- servidor; o `migrate deploy` não imprime avisos do banco). Não conta como
-- falha: a migration termina e a cópia continua lá.
--
-- Rollback (recriar a cópia, fora de transação, um de cada vez; nada no
-- código lê as cópias por nome, então só é preciso se alguém quiser o índice
-- de volta):
--
--   CREATE INDEX CONCURRENTLY "deal_events_org_type_created_at_idx"
--     ON "deal_events" ("organizationId", "type", "createdAt");
--   CREATE INDEX CONCURRENTLY "meta_webhook_events_received_at_idx"
--     ON "meta_webhook_events" ("receivedAt");
--   CREATE INDEX CONCURRENTLY "automation_logs_meta_webhook_event_id_idx"
--     ON "automation_logs" ("metaWebhookEventId")
--     WHERE "metaWebhookEventId" IS NOT NULL;
--
-- (conferir indisvalid depois; se INVALID, DROP INDEX CONCURRENTLY e de novo.)

DO $$
DECLARE
  par            record;
  v_copia        regclass;
  v_fica         regclass;
  v_fica_ok      boolean;
  v_igual        boolean;
  v_lock_timeout text := current_setting('lock_timeout');
BEGIN
  FOR par IN
    SELECT * FROM (VALUES
      ('deal_events_org_type_created_at_idx',       'deal_events_org_type_created_idx'),
      ('meta_webhook_events_received_at_idx',       'meta_webhook_events_receivedAt_idx'),
      ('automation_logs_meta_webhook_event_id_idx', 'automation_logs_metaWebhookEventId_nn_idx')
    ) AS p(copia, fica)
  LOOP
    v_copia := to_regclass(quote_ident(par.copia));
    v_fica  := to_regclass(quote_ident(par.fica));

    IF v_copia IS NULL THEN
      RAISE NOTICE 'indice %: ja ausente, nada a fazer', par.copia;
      CONTINUE;
    END IF;

    SELECT i.indisvalid AND i.indisready AND i.indislive
      INTO v_fica_ok
      FROM pg_index i
     WHERE i.indexrelid = v_fica;

    IF v_fica IS NULL OR NOT COALESCE(v_fica_ok, false) THEN
      RAISE WARNING 'indice %: NAO removido, o indice que fica (%) nao existe ou nao esta valido', par.copia, par.fica;
      CONTINUE;
    END IF;

    SELECT a.indrelid = b.indrelid
       AND ca.relam = cb.relam
       AND a.indnatts = b.indnatts
       AND a.indnkeyatts = b.indnkeyatts
       AND a.indkey::text = b.indkey::text
       AND a.indclass::text = b.indclass::text
       AND a.indcollation::text = b.indcollation::text
       AND a.indoption::text = b.indoption::text
       AND a.indisunique = b.indisunique
       AND COALESCE(pg_get_expr(a.indpred, a.indrelid), '') = COALESCE(pg_get_expr(b.indpred, b.indrelid), '')
       AND COALESCE(pg_get_expr(a.indexprs, a.indrelid), '') = COALESCE(pg_get_expr(b.indexprs, b.indrelid), '')
       AND NOT a.indisunique
       AND NOT a.indisprimary
       AND NOT a.indisexclusion
       AND NOT a.indisreplident
       AND NOT a.indisclustered
       AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = a.indexrelid)
      INTO v_igual
      FROM pg_index a
      JOIN pg_class ca ON ca.oid = a.indexrelid,
           pg_index b
      JOIN pg_class cb ON cb.oid = b.indexrelid
     WHERE a.indexrelid = v_copia
       AND b.indexrelid = v_fica;

    IF NOT COALESCE(v_igual, false) THEN
      RAISE WARNING 'indice %: NAO removido, nao e copia identica de % (ou sustenta constraint, replica ou CLUSTER)', par.copia, par.fica;
      CONTINUE;
    END IF;

    BEGIN
      PERFORM set_config('lock_timeout', '2s', true);
      EXECUTE format('DROP INDEX %s', v_copia);
      RAISE NOTICE 'indice %: removido (copia identica de %)', par.copia, par.fica;
    EXCEPTION WHEN lock_not_available THEN
      RAISE WARNING 'indice %: NAO removido, a tabela esta ocupada (lock_timeout 2s); rode o DROP INDEX CONCURRENTLY do cabecalho da migration', par.copia;
    END;
    PERFORM set_config('lock_timeout', v_lock_timeout, true);
  END LOOP;
END$$;
