-- Modalidade do curso sem padrão: produto novo nasce sem modalidade até a
-- org escolher. Linhas existentes mantêm o valor que já têm (nenhum UPDATE).
ALTER TABLE "course_configs" ALTER COLUMN "mode" DROP NOT NULL;
ALTER TABLE "course_configs" ALTER COLUMN "mode" DROP DEFAULT;
