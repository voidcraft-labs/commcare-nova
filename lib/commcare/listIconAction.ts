/**
 * A case list icon that submits a form (CommCare's clickable icon): which
 * entry points an icon may name, the case its tap passes, and the id the wire
 * prints for it.
 *
 * Web Apps binds the tap in the case list only (`menus/views.js::CaseView`,
 * `iconClick`): it reads the endpoint from the field's `endpoint_action`
 * (`detail_screen.py::EnumImage.action`, `background="true"`), passes the
 * tapped row's id as the endpoint's one argument. In a grouped tile the
 * body template uses `.group-row` while the handler checks `.group-rows`.
 * The header cell at the same index supplies the action and Web Apps passes
 * the group key (`CaseTileGroupedView.getFieldIndexFromEvent`).
 */
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type Column,
	columnOnList,
	type EntryPointInventoryItem,
	type EntryPointTarget,
	effectiveCaseTypes,
	entryPointByUuid,
	entryPointInventory,
	groupedTileHeaderForBodyColumn,
	type Module,
	menuOffersRecordType,
	moduleEntriesOffTheMenu,
	orderedColumns,
	tileCellFor,
	type Uuid,
} from "@/lib/domain";
import { relationDestinationCaseType } from "@/lib/domain/expression/rewrite";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { declaredPlatforms } from "@/lib/domain/platforms";
import { type FormCaseWirePlan, planFormCaseWire } from "./casePlacementPlan";
import {
	createEntryPointProjector,
	type EntryPointRequiredSelection,
} from "./entryPointProjection";
import { formSubmitsOnOpenFromAQuestionLabel } from "./xform/behaviorTexts";

type ImageMapColumn = Extract<Column, { kind: "image-map" }>;

/** The declared type of a list row or a case at the end of the group link. */
export function listIconCaseType(
	doc: BlueprintDoc,
	module: Module,
	column: Column,
): string | undefined {
	const layout = module.caseListConfig?.tile;
	const grouping = layout?.grouping;
	if (!grouping || grouping.headerRows < 0) return module.caseType;
	if (grouping.key !== undefined) return undefined;
	const cell = tileCellFor(column, layout);
	if (!cell || cell.y >= grouping.headerRows) return undefined;
	return relationDestinationCaseType(
		{ kind: "ancestor", via: [{ identifier: grouping.identifier }] },
		module.caseType,
		effectiveCaseTypes(doc),
	);
}

function groupedBodyIconHeader(
	module: Module,
	column: ImageMapColumn,
): (ImageMapColumn & { readonly entryPointUuid: Uuid }) | undefined {
	const config = module.caseListConfig;
	const layout = config?.tile;
	const group = layout?.grouping;
	const cell = tileCellFor(column, layout);
	if (
		!config ||
		!group ||
		!cell ||
		group.headerRows < 0 ||
		cell.y < group.headerRows
	)
		return undefined;
	const columns = orderedColumns(config, "list");
	const heading: Uuid[] = [];
	const body: Uuid[] = [];
	for (const field of columns) {
		const placement = columnOnList(field)
			? tileCellFor(field, layout)
			: undefined;
		if (placement)
			(placement.y < group.headerRows ? heading : body).push(field.uuid);
	}
	const headerUuid = groupedTileHeaderForBodyColumn(heading, body, column.uuid);
	const header = columns.find(({ uuid }) => uuid === headerUuid);
	return header?.kind === "image-map" && header.entryPointUuid
		? { ...header, entryPointUuid: header.entryPointUuid }
		: undefined;
}

function groupedIconPosition(
	module: Module,
	column: Column,
): "heading" | "body" | undefined {
	const layout = module.caseListConfig?.tile;
	const grouping = layout?.grouping;
	const cell = tileCellFor(column, layout);
	if (
		!grouping ||
		grouping.headerRows < 0 ||
		grouping.key !== undefined ||
		!cell
	)
		return undefined;
	return cell.y < grouping.headerRows ? "heading" : "body";
}

/** HQ's `Form.requires_case` and `AdvancedForm.requires_case`: whether the
 * form's entry asks for a chosen case. A load the worker's own case supplies
 * asks for none. */
function formRequiresSelectedCase(
	type: BlueprintDoc["forms"][string]["type"],
	plan: FormCaseWirePlan,
): boolean {
	return plan.kind === "basic"
		? CASE_LOADING_FORM_TYPES.has(type)
		: plan.loads.some((load) => !load.worker);
}

/** An entry point an icon may name: what it opens and the one case selection
 * the tapped row fills. */
export interface ListIconDestination {
	readonly target: Extract<EntryPointTarget, { kind: "form" }>;
	readonly entryPointUuid: Uuid;
	/** The external ID the deep link prints. */
	readonly entryPointId: string;
	readonly selection: EntryPointRequiredSelection;
}

/**
 * Resolves whether an entry point can be an icon's destination for a list
 * whose tap passes one case of `caseType`: a form's entry point, on a form
 * that submits on open from a question label and asks for a chosen case,
 * reached from the menu (or ignoring display conditions), whose one argument
 * is a single case of that type. One resolver shares one projection of the
 * document; make a fresh one per document read.
 */
export function createListIconDestination(doc: BlueprintDoc) {
	const project = createEntryPointProjector(doc);
	return (
		caseType: string | undefined,
		item: EntryPointInventoryItem,
		typeComesFromGroup = false,
	): ListIconDestination | undefined => {
		const { target, entryPoint } = item;
		if (
			(caseType === undefined && !typeComesFromGroup) ||
			target.kind !== "form"
		)
			return undefined;
		const form = doc.forms[target.formUuid];
		if (!form) return undefined;
		if (!formSubmitsOnOpenFromAQuestionLabel(doc, form.uuid)) return undefined;
		if (
			(form.hiddenFromMenu === true ||
				moduleEntriesOffTheMenu(doc, target.moduleUuid)) &&
			entryPoint.ignoreDisplayConditions !== true
		)
			return undefined;
		let selections: readonly EntryPointRequiredSelection[];
		try {
			if (
				!formRequiresSelectedCase(form.type, planFormCaseWire(doc, form.uuid))
			)
				return undefined;
			const projection = project(target);
			if (projection.orderedArguments.length !== 1) return undefined;
			selections = projection.requiredSelections;
		} catch {
			// The entry point rule reports a destination that does not project.
			return undefined;
		}
		const [selection] = selections;
		if (
			selections.length !== 1 ||
			selection === undefined ||
			selection.cardinality !== "one" ||
			(caseType !== undefined &&
				!menuOffersRecordType(
					menuWithInheritedCaseSettings(doc, selection.moduleUuid),
					caseType,
				))
		)
			return undefined;
		return {
			target,
			entryPointUuid: entryPoint.uuid,
			entryPointId: entryPoint.id,
			selection,
		};
	};
}

/** Every destination an icon on this column may name, in entry point order:
 * none in an app that runs on Android. */
export function listIconDestinations(
	doc: BlueprintDoc,
	module: Module,
	column: Column,
): readonly ListIconDestination[] {
	if (
		column.kind !== "image-map" ||
		column.visibleInList === false ||
		declaredPlatforms(doc).includes("android")
	)
		return [];
	const position = groupedIconPosition(module, column);
	const caseType = listIconCaseType(doc, module, column);
	const header = position === "body" && groupedBodyIconHeader(module, column);
	if (position === "body" && !header) return [];
	const resolve = createListIconDestination(doc);
	return entryPointInventory(doc).flatMap((item) => {
		const destination = header
			? (resolve(module.caseType, item) ??
				resolve(listIconCaseType(doc, module, header), item, true))
			: resolve(caseType, item, position === "heading");
		return destination ? [destination] : [];
	});
}

/** Why an icon's action is not one a worker can run. */
export type ListIconActionReason =
	| "not-on-results"
	| "grouped-body"
	| "grouped-by-case-type"
	| "no-destination";

/** The sentence each reason reads as, about the column `label` names (when
 * known) and the case type its tap passes. Shared by the validator's message
 * and the Builder's copy (`lib/doc/userFacingErrors.ts`). A missing
 * destination offers another form only where `anotherForm` says the column
 * has one to choose (`listIconDestinations`); otherwise removing the action
 * is the one remedy there is. */
export function listIconActionSentence(
	reason: ListIconActionReason,
	label: string | undefined,
	caseType: string | undefined,
	anotherForm = false,
): string {
	const subject = label ? `"${label}"` : "An image on Results";
	switch (reason) {
		case "not-on-results":
			return `${subject} needs to show on Results for a worker to tap its icon. You can show it on Results or remove the icon's action.`;
		case "grouped-body":
			return `${subject} is in the body of a grouped tile. Web Apps uses the heading icon at the same position and sends the group’s case. You can add the matching heading action or move this icon to the heading.`;
		case "grouped-by-case-type":
			return `${subject} needs a specific case for its action. You can group by connected case and place the icon in the heading, turn off grouping, or remove the icon's action.`;
		case "no-destination":
			return anotherForm
				? `${subject} needs a form that opens with one ${caseType ?? "chosen"} case and submits as soon as it opens. You can choose another form for the icon or remove its action.`
				: `${subject} needs a form that opens with one ${caseType ?? "chosen"} case and submits as soon as it opens, and no form in this app does. You can remove the icon's action.`;
	}
}

/** Why an icon's action is not one a worker can run, or `undefined` when it
 * is. The platform table separately restricts this action to Web Apps. */
export function listIconActionIssue(
	doc: BlueprintDoc,
	module: Module,
	column: ImageMapColumn,
):
	| {
			readonly reason: ListIconActionReason;
			readonly caseType?: string;
			/** For `no-destination`: whether the column has a form to choose. */
			readonly anotherForm?: boolean;
	  }
	| undefined {
	if (column.entryPointUuid === undefined) return undefined;
	if (column.visibleInList === false) return { reason: "not-on-results" };
	if (module.caseListConfig?.tile?.grouping?.key === "case-type")
		return { reason: "grouped-by-case-type" };
	const caseType = listIconCaseType(doc, module, column);
	const position = groupedIconPosition(module, column);
	const item = entryPointByUuid(doc, column.entryPointUuid);
	const resolve = createListIconDestination(doc);
	if (position === "body") {
		const header = groupedBodyIconHeader(module, column);
		const target = header && entryPointByUuid(doc, header.entryPointUuid);
		const groupCaseType = header && listIconCaseType(doc, module, header);
		if (!header || !target || !resolve(groupCaseType, target, true))
			return { reason: "grouped-body" };
		if (
			item &&
			(resolve(module.caseType, item) || resolve(groupCaseType, item, true))
		)
			return undefined;
	}
	if (item === undefined || !resolve(caseType, item, position === "heading"))
		return {
			reason: "no-destination",
			caseType,
			anotherForm: listIconDestinations(doc, module, column).length > 0,
		};
	return undefined;
}

/** The entry point id the wire prints for an icon's destination. The gate
 * admits only icons whose destination resolves. */
export function listIconEndpointId(doc: BlueprintDoc, uuid: Uuid): string {
	const item = entryPointByUuid(doc, uuid);
	if (item === undefined || item.target.kind !== "form")
		throw new Error(
			"A case list icon names a deep link that isn't a form's. The validator refuses such an icon before export, so this is a bug in Nova.",
		);
	return item.entryPoint.id;
}
