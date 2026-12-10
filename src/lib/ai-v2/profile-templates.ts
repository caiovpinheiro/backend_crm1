import { academicPreset, aftercarePreset, collectionsPreset, retentionPreset } from "./config";
import type { V2AgentConfig } from "./types";

/**
 * Modelos de perfil de operação como dado. Não aparecem na tela nem em
 * listV2Presets: só entram na lista quando o dono decidir.
 */
export const PROFILE_TEMPLATES: ReadonlyArray<{ key: string; label: string; build: () => V2AgentConfig }> = [
  { key: "retention", label: "Retenção", build: retentionPreset },
  { key: "academic", label: "Acadêmico", build: academicPreset },
  { key: "collections", label: "Cobrança", build: collectionsPreset },
  { key: "aftercare", label: "Pós-venda", build: aftercarePreset },
];
