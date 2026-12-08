import type * as Actions from "@/lib/preview/engine/androidCalloutInstanceAction";

export const readAndroidCalloutInstanceScope: typeof Actions.readAndroidCalloutInstanceScope =
	async () => {
		throw new Error(
			"This browser fixture has no authenticated Android callout data.",
		);
	};
