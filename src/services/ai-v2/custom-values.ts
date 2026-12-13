/**
 * Valores personalizados do registro (contato, negócio), guardados fora do
 * objeto para não irem ao prompt. Módulo à parte: quem lê (guarda de saída)
 * não precisa importar o carregador de contexto.
 * Nenhum domínio de cliente.
 */

export type CustomValue = { id: string; name: string; label: string; value: string };

export const CUSTOM_VALUES = new WeakMap<object, CustomValue[]>();

export function customValuesOfRecord(record: object | null | undefined): CustomValue[] {
  return record ? (CUSTOM_VALUES.get(record) ?? []) : [];
}
