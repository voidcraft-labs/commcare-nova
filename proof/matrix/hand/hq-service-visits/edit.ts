import type { Mutation } from "@/lib/doc/types";
import { type BlueprintDoc, proseText } from "@/lib/domain";

/** Give the selected service a worker-visible label while keeping its saved code. */
export function edit(doc: BlueprintDoc): readonly Mutation[] {
	const service = Object.values(doc.fields).find(
		(field) => field.id === "service",
	);
	if (
		service?.kind !== "single_select" ||
		service.optionsSource.kind !== "query"
	)
		throw new Error("The visit form needs its HQ service question.");
	return [
		{
			kind: "updateField",
			uuid: service.uuid,
			targetKind: "single_select",
			patch: { label: proseText("Which service did the person visit?") },
		},
	];
}
