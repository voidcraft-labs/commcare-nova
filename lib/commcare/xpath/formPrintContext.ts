import { namedEntrySupplyRead } from "@/lib/domain/advancedEntryDatums";
import {
	readsProjectSearchResults,
	slotContext,
} from "@/lib/domain/expression/context";
import { formFieldPath } from "@/lib/domain/expression/formStructure";
import { EMPTY_LOOKUP_TYPES } from "@/lib/domain/expression/lookupTypes";
import type { FormPrintContext } from "@/lib/domain/expression/print";
import { isSearchChoiceSlot } from "@/lib/domain/expression/types";
import { lookupReadType, lookupReadTypes } from "@/lib/domain/lookupRead";
import {
	locationPropertiesOf,
	organizationLevelsOf,
} from "@/lib/domain/organization";
import { referenceNames } from "@/lib/domain/referenceNames";
import {
	caseListStepDatumId,
	entryDatumIdResolver,
	entryDatumIds,
	formLinkProjectionContext,
} from "../formLinkProjection";
import { lookupInstanceIdForScope } from "../lookup/naming";
import { lookupReadSteps } from "../lookup/read";
import {
	inlineSearchInstance,
	searchInputInstanceForModule,
} from "../suite/case-search/types";
import { itextIdFor } from "../xform/itextIds";
import { formNodeProjection } from "./formNodeProjection";
import type { FormParseScope } from "./formParseScope";
import { w } from "./wire/builders";
import { serializeWire } from "./wire/serialize";

export function formScopeContext(scope: FormParseScope) {
	const context = slotContext(
		scope.doc,
		scope.slot,
		scope.lookup === "unavailable"
			? EMPTY_LOOKUP_TYPES
			: new Map(
					[...scope.lookup].map(([id, table]) => [id, lookupReadTypes(table)]),
				),
		{ form: scope.form },
	);
	if (context === undefined || scope.sourceNode === undefined) return context;
	return {
		...context,
		sourceNode: scope.sourceNode,
		contextNode: scope.sourceNode,
	};
}

/** Parser hints and all human projections use this same identity projection. */
export function formPrintContext(
	scope: FormParseScope,
): FormPrintContext | undefined {
	const context = formScopeContext(scope);
	if (context === undefined) return undefined;
	const form = context.form;
	const names = referenceNames(scope.doc);
	const projection =
		form === undefined
			? undefined
			: formNodeProjection(scope.doc, form, { surface: "authoring" });
	const datums =
		form === undefined
			? []
			: entryDatumIds(
					scope.doc,
					formLinkProjectionContext(scope.doc, { entryMetadataOnly: true }),
					form.moduleUuid,
					form.formUuid,
				);
	const lookupSlot =
		context.slot.entity === "module" &&
		(context.slot.slot === "device_lookup_extra_value" ||
			context.slot.slot === "device_lookup_result_key");
	const datumId = lookupSlot
		? caseListStepDatumId(scope.doc, context.slot.uuid)
		: entryDatumIdResolver(datums);
	return {
		projectSearchResults: readsProjectSearchResults(context),
		...(context.slot.slot === "case_list_column_expression" &&
			context.slot.member.branch === "search-result" && {
				searchResultColumn: true,
			}),
		...names,
		dataRootName: form?.dataRootName,
		...(projection === undefined
			? {}
			: { graph: projection.graph, step: projection.step }),
		sourceNode: context.sourceNode,
		contextNode: context.contextNode,
		...(context.slot.entity === "module" &&
			isSearchChoiceSlot(context.slot.slot) && {
				searchChoiceAnswerInstance: (supplier?: typeof context.slot.uuid) => {
					if (supplier === undefined)
						return searchInputInstanceForModule(
							scope.doc.modules[context.slot.uuid],
						);
					const name = context.searchChoiceSuppliers?.get(supplier);
					return name === undefined
						? undefined
						: `search-input:results:${name}`;
				},
			}),
		fieldPathSegments: (uuid) =>
			form === undefined
				? names.fieldPathSegments(uuid)
				: formFieldPath(form, uuid),
		choiceValues: (field, options) => {
			const choices = form?.fields.get(field)?.choices;
			if (choices?.kind !== "inline") return undefined;
			const values = options.map(
				(uuid) => choices.options.find((option) => option.uuid === uuid)?.value,
			);
			return values.every((value): value is string => value !== undefined)
				? values
				: undefined;
		},
		...(form &&
			!scope.reading && {
				namedEntrySupply: (ref) =>
					namedEntrySupplyRead(scope.doc, form.formUuid, ref),
			}),
		datumId,
		searchResultsId: (supplier) => {
			if (supplier === undefined && context.companionSearchStorage)
				return context.companionSearchStorage;
			const source =
				supplier ?? context.supplies.searchResults?.module ?? form?.moduleUuid;
			if (source === undefined) return undefined;
			const menu = scope.doc.modules[source];
			return menu && inlineSearchInstance(menu.searchResultsName);
		},
		selectedCasesId: (module) =>
			lookupSlot
				? datumId({ kind: "selected-case", module })
				: datums.find(
						(row) =>
							!row.scalar &&
							row.refs.some(
								(ref) => ref.kind === "selected-case" && ref.module === module,
							),
					)?.id,
		tableTag: (table) =>
			scope.lookup === "unavailable" ? undefined : scope.lookup.get(table)?.tag,
		tableColumnName: (table, column) =>
			scope.lookup === "unavailable"
				? undefined
				: scope.lookup.get(table)?.columns.find((value) => value.id === column)
						?.wireName,
		lookupInstanceId: lookupInstanceIdForScope(context.profile.scope),
		tableReadPath: (id, read) => {
			const table =
				scope.lookup === "unavailable" ? undefined : scope.lookup.get(id);
			if (!table || !lookupReadType(lookupReadTypes(table), read))
				return undefined;
			const requiredName = (name: string | undefined) => {
				if (!name)
					throw new Error(
						"The lookup detail is missing from the checked table.",
					);
				return name;
			};
			const steps = lookupReadSteps(
				{
					wireNameFor: (column) =>
						requiredName(
							table.columns.find((item) => item.id === column)?.wireName,
						),
					memberNameFor: (column, id) =>
						requiredName(
							(column === undefined
								? table.attributes
								: table.columns.find((item) => item.id === column)?.properties
							)?.find((member) => member.id === id)?.wireName,
						),
				},
				read,
			);
			return serializeWire(w.context(steps), { target: "suite" }).text;
		},
		locationLevelCode: (level) => organizationLevelsOf(scope.doc)[level]?.code,
		locationPropertySlug: (property) =>
			locationPropertiesOf(scope.doc)[property]?.slug,
		itextId: (unit) => itextIdFor(scope.doc, unit, form),
	};
}
