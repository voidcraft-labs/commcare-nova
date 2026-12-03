import type { NavigationMedia } from "@/lib/domain/navigationMedia";
import { useBlueprintDoc } from "./useBlueprintDoc";

function hasNetworkRecording(carrier: NavigationMedia): boolean {
	return Object.values(carrier.mediaByLanguage ?? {}).some(
		({ audioAddressOverride }) =>
			audioAddressOverride !== undefined &&
			/^https?:\/\//i.test(audioAddressOverride),
	);
}

/** A device can play a saved network recording when a grid menu holds it. */
export function useHasGridNavigationRecording(): boolean {
	return useBlueprintDoc((doc) => {
		const { firstMenuLayout, formMenuLayout } = doc.appSettings;
		if (
			firstMenuLayout !== "grid" &&
			formMenuLayout !== "grid" &&
			formMenuLayout !== "individual"
		)
			return false;
		return (
			Object.values(doc.modules).some(
				(menu) =>
					hasNetworkRecording(menu) ||
					(menu.caseListMenuItem !== undefined &&
						hasNetworkRecording(menu.caseListMenuItem)),
			) || Object.values(doc.forms).some(hasNetworkRecording)
		);
	});
}
