import type { ReadDraft } from "@/lib/commcare/reader/types";
import {
	type DeclarationChoice,
	planDeclarationChoices,
} from "@/lib/doc/platformDeclaration";
import { PLATFORMS, type Platform } from "@/lib/domain/platforms";

function choicePlatforms(choice: DeclarationChoice): readonly Platform[] {
	return choice.runsOnlyOn ? [choice.runsOnlyOn] : PLATFORMS;
}

export function readingDeclarations(
	draft: ReadDraft,
	playsOn: readonly Platform[] = PLATFORMS,
	accepts?: (choice: DeclarationChoice) => boolean,
) {
	const original = draft.declaration;
	if (
		original.kind === "none" ||
		(!accepts && PLATFORMS.every((p) => playsOn.includes(p)))
	)
		return original;
	const allowed = new Set(
		original.choices.flatMap((choice) => [...choicePlatforms(choice)]),
	);
	return planDeclarationChoices(draft.doc, {
		webAppsOnInHq: draft.facts.webAppsOnInHq,
		unavailableDataPlatforms: new Set(
			PLATFORMS.filter(
				(platform) => !allowed.has(platform) || !playsOn.includes(platform),
			),
		),
		accepts,
	});
}
