-- Ordem e visibilidade das secoes das laterais (negocio, Inbox, Flow) por
-- usuario (NAO tenant-scoped; chave = userId). Aditivo: apenas adiciona a
-- coluna JSONB nullable em user_preferences.
-- Shape: { items: [{ key, enabled, order }] }.
-- migration-safety: ignore (coluna nullable, sem default, sem backfill).

ALTER TABLE "user_preferences" ADD COLUMN IF NOT EXISTS "asides" JSONB;
