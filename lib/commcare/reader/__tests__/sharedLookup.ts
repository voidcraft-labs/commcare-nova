import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { type BlueprintDoc, blueprintDocSchema } from "@/lib/domain";
import { formField, term } from "@/lib/domain/expression/builders";

/** A follow-up saved before shared connections recorded their lookup. */
export function legacySharedLookup(): BlueprintDoc {
	const contact = testUuid("shared-lookup-contact");
	const built = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					selection: { kind: "multiple", maximum: 10 },
				},
				forms: [
					{
						name: "Review",
						type: "followup",
						fields: [f({ kind: "text", id: "contact", uuid: contact })],
					},
				],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		const own = Object.values(doc.forms)[0]?.caseOperations?.[0];
		if (own?.action !== "own") throw new Error("Missing the shared update.");
		own.links = [
			{
				identifier: "home",
				relationship: "child",
				targetType: "patient",
				target: { kind: "expression", expr: term(formField(contact)) },
			},
		];
	});
	const saved = blueprintDocSchema.parse(toPersistableDoc(doc));
	return hydratePersistedBlueprint(saved);
}
