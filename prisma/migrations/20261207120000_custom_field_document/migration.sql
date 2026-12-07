-- Custom field do tipo DOCUMENT: guarda os arquivos enviados pelo lead (ex.:
-- DocumentPicker/PhotoPicker de WhatsApp Flow) como JSON `[{url,name,mimeType}]`.
-- AlterEnum (o valor não é usado nesta migration — seguro dentro da transação)
ALTER TYPE "CustomFieldType" ADD VALUE IF NOT EXISTS 'DOCUMENT';
