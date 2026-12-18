/**
 * Entity lookup hooks — one hook per entity kind.
 *
 * Each returns the entity for a given uuid, or `undefined` if absent.
 * Accepts `Uuid | undefined` so call sites that derive the uuid from
 * a discriminated union (e.g. `useLocation()`) don't need unsound casts.
 * The returned reference is stable across mutations that don't touch
 * this specific entity (Immer structural sharing).
 */

"use client";

import { useContext } from "react";
import { BlueprintAuthoringLanguageContext } from "@/lib/doc/authoringLanguageContext";
import type { ColumnSearchPlacement } from "@/lib/doc/commitVerdicts";
import {
	type BlueprintDoc,
	type Column,
	type Field,
	type Form,
	type Module,
	projectLocalizedField,
	projectLocalizedForm,
	projectLocalizedModule,
	resolveAppLanguage,
	type Uuid,
} from "@/lib/domain";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { activeInlineSearch } from "@/lib/domain/platformUses";
import { searchResultPlacement } from "@/lib/domain/searchResultDetail";
import { opensWithoutInlineSearch } from "@/lib/domain/searchResultPlacements";
import { useBlueprintDocEq, useBlueprintDocShallow } from "./useBlueprintDoc";

export type { ColumnSearchPlacement };

function sameEntity<T>(left: T | undefined, right: T | undefined): boolean {
	return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** A Basic form can use this menu's Search while an Advanced choice
 * reaches the same column from restored cases. Check the display menu
 * even when it lists another menu's forms. */
export function columnSearchPlacement(
	doc: BlueprintDoc,
	uuid: Uuid | undefined,
	column: Column,
): ColumnSearchPlacement {
	const menu =
		uuid === undefined ? undefined : menuWithInheritedCaseSettings(doc, uuid);
	return {
		...searchResultPlacement(menu, column),
		activeInlineSearch: !!menu && activeInlineSearch(doc, menu.uuid),
		opensWithoutInlineSearch:
			!!menu && opensWithoutInlineSearch(doc, menu, column),
	};
}

export function useColumnSearchPlacement(
	uuid: Uuid | undefined,
	column: Column,
) {
	return useBlueprintDocShallow((doc) =>
		columnSearchPlacement(doc, uuid, column),
	);
}

export function useModule(uuid: Uuid | undefined): Module | undefined {
	const language = useContext(BlueprintAuthoringLanguageContext);
	return useBlueprintDocEq(
		(doc) =>
			uuid === undefined
				? undefined
				: language === null
					? menuWithInheritedCaseSettings(doc, uuid)
					: menuWithInheritedCaseSettings(
							doc,
							uuid,
							projectLocalizedModule(
								doc,
								resolveAppLanguage(doc.localization, language),
								uuid,
							),
						),
		sameEntity,
	);
}

export function useForm(uuid: Uuid | undefined): Form | undefined {
	const language = useContext(BlueprintAuthoringLanguageContext);
	return useBlueprintDocEq(
		(doc) =>
			uuid === undefined
				? undefined
				: language === null
					? doc.forms[uuid]
					: projectLocalizedForm(
							doc,
							resolveAppLanguage(doc.localization, language),
							uuid,
						),
		sameEntity,
	);
}

export function useField(uuid: Uuid | undefined): Field | undefined {
	const language = useContext(BlueprintAuthoringLanguageContext);
	return useBlueprintDocEq(
		(doc) =>
			uuid === undefined
				? undefined
				: language === null
					? doc.fields[uuid]
					: projectLocalizedField(
							doc,
							resolveAppLanguage(doc.localization, language),
							uuid,
						),
		sameEntity,
	);
}

/** The module as stored, whatever language the Builder shows. An editor of
 *  one language's own files reads the overrides themselves, where the
 *  language's projection (`useModule`) shows the file it resolved to. */
export function useStoredModule(uuid: Uuid | undefined): Module | undefined {
	return useBlueprintDocEq(
		(doc) => (uuid === undefined ? undefined : doc.modules[uuid]),
		sameEntity,
	);
}

/** The form as stored, whatever language the Builder shows (see
 *  {@link useStoredModule}). */
export function useStoredForm(uuid: Uuid | undefined): Form | undefined {
	return useBlueprintDocEq(
		(doc) => (uuid === undefined ? undefined : doc.forms[uuid]),
		sameEntity,
	);
}

/** The field as stored, whatever language the Builder shows. An editor of
 *  one language's own files reads the overrides themselves, which the
 *  language's projection (`useField`) has already resolved away. */
export function useStoredField(uuid: Uuid | undefined): Field | undefined {
	return useBlueprintDocEq(
		(doc) => (uuid === undefined ? undefined : doc.fields[uuid]),
		sameEntity,
	);
}
