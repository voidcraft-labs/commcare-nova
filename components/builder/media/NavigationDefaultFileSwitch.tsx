"use client";

import { ToggleRow } from "@/components/builder/inspector/inspectorChrome";

export function NavigationDefaultFileSwitch({
	slot,
	lens,
	onChange,
}: {
	slot: "icon" | "audioLabel";
	lens: {
		showDefaultFileSwitch: boolean;
		usesDefaultFile: (slot: "icon" | "audioLabel") => boolean;
	};
	onChange: (checked: boolean) => void;
}) {
	if (!lens.showDefaultFileSwitch) return null;
	return (
		<ToggleRow
			label={
				slot === "icon"
					? "Use the default icon in every language"
					: "Use the default recording in every language"
			}
			checked={lens.usesDefaultFile(slot)}
			onChange={onChange}
		/>
	);
}
