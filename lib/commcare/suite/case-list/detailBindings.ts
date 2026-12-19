import type { BlueprintDoc, Module } from "@/lib/domain";
import { partAnswer } from "@/lib/domain/answers";
import { moduleFormsReadSearch } from "@/lib/domain/modules";
import { caseListStepDatumId } from "../../formLinkProjection";
import type { WireTermBindings } from "../../xpath/wire/fromExpression";
import { inlineSearchInstance } from "../case-search/types";

/** Each ordinary inline column reads the same authored prompt names.
 * A Results calculation replaces them with the actual request keys. */
const inlineDetailAnswers = partAnswer(
	"Inline Search detail bindings",
	(menu: Module) => ({
		searchInputInstanceId:
			`search-input:${inlineSearchInstance(menu.searchResultsName)}` as const,
		searchInputNames: new Map(
			(menu.caseListConfig?.searchInputs ?? []).map(({ uuid, name }) => [
				uuid,
				name,
			]),
		),
	}),
	{ heldWhileDeriving: true },
);

/** Selected-case Details and form context use the same prior selections as
 * this menu’s case list. An inline query has also supplied its responses. */
export function detailBindings(
	doc: BlueprintDoc,
	menu: Module,
): WireTermBindings {
	const datumId = caseListStepDatumId(doc, menu.uuid);
	if (!moduleFormsReadSearch(menu)) return { datumId };
	return { datumId, ...inlineDetailAnswers(doc.modules[menu.uuid]) };
}
