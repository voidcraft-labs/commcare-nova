"use client";

import { ToggleRow } from "@/components/builder/inspector/inspectorChrome";

export function NavigationDefaultFileSwitch({
	role,
	lens,
	onChange,
}: {
	role: "icon" | "audioLabel";
	lens: {
		showDefaultFileSwitch: boolean;
		usesDefaultFile: (role: "icon" | "audioLabel") => boolean;
	};
	onChange: (checked: boolean) => void;
}) {
	if (!lens.showDefaultFileSwitch) return null;
	return (
		<ToggleRow
			label={
				role === "icon"
					? "Use the default icon in every language"
					: "Use the default recording in every language"
			}
			checked={lens.usesDefaultFile(role)}
			onChange={onChange}
		/>
	);
}
