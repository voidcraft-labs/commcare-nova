/**
 * Listing a menu copies its child's saved wording onto the new listed child,
 * which reads the copy's translation units to fence each copied entry. The
 * whole-app unit inventory is read again only when a wording already copied
 * can change the unit asked for, so its cost does not grow with the number of
 * copied wordings. A failure here is a listing that walks the whole app once
 * per copied wording on the builder's main thread or in a tool call.
 */
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import {
	ROUTE,
	SOURCE,
	twoMenus,
} from "@/lib/commcare/__tests__/menuFormRoutesFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { workerWording } from "@/lib/doc/localizationWorkspace";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	caseListModuleMutations,
	listedFormMenuMutations,
} from "@/lib/doc/scaffolds";
import { sharedChildUuid } from "@/lib/doc/sharedFormChildren";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import { translationUnitsById } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { calculatedSortWordingId } from "@/lib/domain/generatedWording";

const inventories = vi.hoisted(() => new Set<object>());
vi.mock("@/lib/domain", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/domain")>();
	return {
		...original,
		snapshotTranslationUnits: (doc: BlueprintDoc) => {
			inventories.add(doc);
			return original.snapshotTranslationUnits(doc);
		},
	};
});

function apply(doc: BlueprintDoc, mutations: readonly Mutation[]) {
	const verdict = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}

/** A menu whose child orders its list `sorts` ways, each with worker wording
 *  saved in English and French, ready to be listed. */
function childWithWording(sorts: number) {
	const before = editDoc(
		apply(twoMenus(), [{ kind: "removeModule", uuid: ROUTE }]),
		(draft) => {
			draft.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "fra"],
				wireCodes: { eng: "en", fra: "fr" },
				translations: { fra: {} },
			};
		},
	);
	const scaffold = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Neighborhood",
		parentModuleUuid: SOURCE,
	});
	const config = caseListConfig([{ field: "case_name", header: "Patient" }]);
	config.calculatedSorts = Array.from({ length: sorts }, (_, priority) => ({
		uuid: testUuid(`order-${priority}`),
		direction: "asc" as const,
		priority,
		expression: term(literal(priority)),
		label: `Order ${priority}`,
	}));
	let doc = apply(
		before,
		scaffold.mutations.map((mutation) =>
			mutation.kind === "addModule" &&
			mutation.module.uuid === scaffold.moduleUuid
				? {
						...mutation,
						module: { ...mutation.module, caseListConfig: config },
					}
				: mutation,
		),
	);
	for (const language of ["eng", "fra"] as const) {
		const units = translationUnitsById(doc);
		doc = apply(
			doc,
			config.calculatedSorts.map((sort, priority): Mutation => {
				const unit = units.get(calculatedSortWordingId(sort.uuid, false));
				if (!unit) throw new Error("Each order needs a worker wording.");
				return {
					kind: "setTranslation",
					language,
					unitId: unit.id,
					entry: {
						value: `${language} order ${priority}`,
						sourceFingerprint: unit.sourceFingerprint,
						origin: "human",
						review: "reviewed",
						translatedFrom: "eng",
					},
				};
			}),
		);
	}
	return { doc, child: scaffold.moduleUuid };
}

function listingInventories(sorts: number): number {
	const { doc, child } = childWithWording(sorts);
	inventories.clear();
	const listing = listedFormMenuMutations(doc, { menuUuid: SOURCE });
	const read = inventories.size;
	if (!listing.ok) throw new Error(listing.message);
	// The copy keeps every wording in both languages.
	const result = apply(doc, listing.mutations);
	const listed = sharedChildUuid(listing.moduleUuid, child);
	const copiedSorts =
		result.modules[listed].caseListConfig?.calculatedSorts ?? [];
	expect(copiedSorts).toHaveLength(sorts);
	for (const [priority, sort] of copiedSorts.entries())
		for (const language of ["eng", "fra"] as const)
			expect(
				workerWording(
					result,
					language,
					calculatedSortWordingId(sort.uuid, false),
				),
			).toBe(`${language} order ${priority}`);
	return read;
}

it("reads the app's translation units a fixed number of times however many wordings a listed child copies", () => {
	expect(listingInventories(6)).toBe(listingInventories(1));
});
