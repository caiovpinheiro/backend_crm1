/**
 * GET /api/profile/preferences
 * Preferencias pessoais: `sidebar` (papel + overlay), `dashboard`,
 * `appearance`, `asides` (null se nunca salvou). Tambem devolve
 * `roleSidebar` (teto do papel) e `availableKeys` (permission + widgets
 * ativos).
 */

import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { can, loadAuthzContext } from "@/lib/authz";
import { getActiveWidgetSlugs } from "@/services/organization-widgets";
import {
  computeAvailableKeys,
  getAppearancePreferences,
  getAsidesPreferences,
  getDashboardPreferences,
  getSidebarPreferenceBundle,
} from "@/services/user-preferences";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/profile/preferences");

export async function GET() {
  return withOrgContext(async (session) => {
    try {
      const ctx = await loadAuthzContext({
        userId: session.user.id,
        organizationId: session.user.organizationId,
        isSuperAdmin: session.user.isSuperAdmin,
      });
      const activeSlugs = await getActiveWidgetSlugs();
      const availableKeys = computeAvailableKeys(
        (key) => can(ctx, key),
        (slug) => activeSlugs.has(slug),
      );

      const [sidebarBundle, dashboard, appearance, asides] = await Promise.all([
        getSidebarPreferenceBundle(session.user.id, availableKeys),
        getDashboardPreferences(session.user.id),
        getAppearancePreferences(session.user.id),
        getAsidesPreferences(session.user.id),
      ]);
      return NextResponse.json({
        sidebar: sidebarBundle.sidebar,
        roleSidebar: sidebarBundle.roleSidebar,
        dashboard,
        appearance,
        asides,
        availableKeys: [...availableKeys],
      });
    } catch (e) {
      log.error({ err: e }, "[GET /api/profile/preferences] falhou");
      return NextResponse.json(
        { message: "Erro ao carregar preferências." },
        { status: 500 },
      );
    }
  });
}
