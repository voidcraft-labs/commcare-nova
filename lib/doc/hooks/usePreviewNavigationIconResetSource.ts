"use client";

import { useBlueprintDocShallow } from "./useBlueprintDoc";

/** Changes that can replace a stopped Preview menu or its chosen icon. */
export function usePreviewNavigationIconResetSource() {
	return useBlueprintDocShallow((doc) => ({
		settings: doc.appSettings,
		modules: doc.modules,
		forms: doc.forms,
		moduleOrder: doc.moduleOrder,
		formOrder: doc.formOrder,
		localization: doc.localization,
	}));
}
