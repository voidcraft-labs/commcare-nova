/** A native detail reads its saved index names from the local or Search
 * roster. The menu needs a case, HQ must keep the path in the field editor,
 * and the default parent step carries no per-column type annotation. A field
 * of a Details tab over child cases walks from that child type. */

import {
	type BlueprintDoc,
	type CaseListConfig,
	type CaseListOrderElement,
	type Column,
	type ColumnVia,
	caseListColumnFieldKind,
	casePropertyIn,
	caseTypeIn,
	columnFieldText,
	effectiveCaseSearchConfig,
	hqStoresColumnAsExpression,
	type Module,
	menuRecordTypes,
	type Uuid,
} from "@/lib/domain";
import { partAnswer } from "@/lib/domain/answers";
import { CASE_LIST_LINK_NAME_PATTERN } from "@/lib/domain/caseRelations";
import {
	canBindWorkerColumnField,
	columnPropertyCaseType,
} from "@/lib/domain/columnRelation";
import {
	type DetailChoiceGuards,
	detailChoiceGuards,
} from "@/lib/domain/detailChoiceGuards";
import { detailTabMembership } from "@/lib/domain/detailTabs";
import {
	columnCaseScopes,
	detailTabCaseTypes,
	detailWalkTabs,
	tabOnReveal,
	usesRetainedDetailTab,
} from "@/lib/domain/expression/detailRowScope";
import { moduleCaseListOrderPlan } from "../../../suite/case-list/orderPlanOptions";
import { isHqDetailField } from "../../../suite/wire";
import { type ValidationError, validationError } from "../../errors";
import { caseListColumnLabel, validationContextFor } from "./shared";

type RelationReason =
	| "worker-info"
	| "worker-walk"
	| "owner-field"
	| "unresolved"
	| "parent-type"
	| "worker"
	| "index-name"
	| "property-name"
	| "sort-name"
	| "saved-sort"
	| "search";

// Match namedWorkerColumnProperty's first declaration, including when
// the candidate contains two worker properties with the same slug.
const workerPropertyIds = partAnswer(
	"worker column identities by slug",
	(properties: NonNullable<BlueprintDoc["userProperties"]>) => {
		const ids = new Map<string, Uuid>();
		for (const { slug, uuid } of Object.values(properties))
			if (!ids.has(slug)) ids.set(slug, uuid);
		return ids;
	},
);

export function columnRelation(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (config === undefined) return [];
	let resultTypes: string[] | undefined;
	let offersSearch: boolean | undefined;
	const errors: ValidationError[] = [];
	for (let index = 0; index < config.columns.length; index++) {
		const column = config.columns[index];
		if (column.kind === "calculated") continue;
		const binding =
			column.readFrom &&
			doc.userProperties &&
			canBindWorkerColumnField(column.field)
				? workerPropertyIds(doc.userProperties).get(column.field)
				: undefined;
		const own =
			binding !== column.workerPropertyUuid
				? "worker-info"
				: column.showOwner && column.field !== "owner_id"
					? "owner-field"
					: column.readFrom && column.via
						? "worker-walk"
						: undefined;
		if (own !== undefined) {
			errors.push(relationError(mod, moduleUuid, index, column, own));
			continue;
		}
		if (column.via === undefined) continue;
		resultTypes ??= mod.caseType ? menuRecordTypes(mod.caseType, config) : [];
		offersSearch ??= effectiveCaseSearchConfig(mod) !== undefined;
		const origins = columnCaseScopes(doc, mod, column, resultTypes);
		const reasons = new Set<RelationReason>();
		for (const origin of origins.length ? origins : [undefined]) {
			const reason = relationReason(
				column,
				column.via,
				origin,
				doc,
				offersSearch,
			);
			if (reason !== undefined) reasons.add(reason);
		}
		for (const reason of reasons)
			errors.push(relationError(mod, moduleUuid, index, column, reason));
	}
	return errors;
}

function relationReason(
	column: Exclude<Column, { kind: "calculated" }>,
	via: ColumnVia,
	origin: string | undefined,
	doc: BlueprintDoc,
	offersSearch: boolean,
): RelationReason | undefined {
	if (via[0].identifier === "user") return "worker";
	if (via.some((step) => !CASE_LIST_LINK_NAME_PATTERN.test(step.identifier)))
		return "index-name";
	if (
		via.some(
			(step) =>
				step.identifier === "parent" && step.throughCaseType !== undefined,
		)
	)
		return "parent-type";
	// HQ builds a native case-property path without a type filter. The
	// stored case index determines the reached row, including in Search
	// for a column HQ keeps as a property field.
	if (origin === undefined || !caseTypeIn(doc.caseTypes, origin))
		return "unresolved";
	if (
		via.some(
			(step) =>
				step.throughCaseType !== undefined &&
				!caseTypeIn(doc.caseTypes, step.throughCaseType),
		)
	)
		return "unresolved";
	// HQ stores a link, an interval and a plain column showing option labels
	// as an expression it copies verbatim into the Search results detail,
	// where its walk still starts in the local case database: a related case
	// the worker doesn't hold reads blank for every case Search finds. A
	// property field is re-rooted at the results roster and reads correctly.
	if (offersSearch) {
		// A link written only by a form can still supply the option
		// labels that make HQ keep this column as an expression.
		const types = validationContextFor(doc).augmentedCaseTypes;
		const reached = columnPropertyCaseType(column, origin, types);
		const property =
			reached === undefined
				? undefined
				: casePropertyIn(types, reached, column.field);
		if (hqStoresColumnAsExpression(column, property)) return "search";
	}
	return undefined;
}

/** HQ's Case List editor checks property fields and direct sort keys. The
 * same value can be an expression when shown, a property when hidden and
 * a positional sort. Follow the actual short detail and its order rules,
 * including a saved field sort alongside a positional one. */
export function nativeDetailNames(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	return checkDetailNames(mod, moduleUuid, doc);
}

/** Adding a rule leaves Details in place. Keep the full layout to
 * resolve the row behind each field, even when checking just the
 * competing rules on Results. */
export function orderChoiceNames(mod: Module, doc: BlueprintDoc) {
	const config = mod.caseListConfig;
	const details = config && detailPropertyCheck(config, mod, doc);
	return (candidate: Module, uuid: Uuid) =>
		checkDetailNames(candidate, uuid, doc, details);
}

function checkDetailNames(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	details?: ReturnType<typeof detailPropertyCheck>,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (!config) return [];
	const needsCheck = (column: Column) =>
		column.sort?.savedFieldSort !== undefined ||
		(column.kind !== "calculated" && !isHqDetailField(column.field));
	if (!config.columns.some(needsCheck)) return [];

	const plan = moduleCaseListOrderPlan(mod, doc, true);
	const properties = new Set(
		plan.fields
			.filter((field) => field.wire === "property")
			.map((field) => field.column.uuid),
	);
	// A direct sort can land on another column with the same text. Name
	// the column that owns the rule. An implicit sort uses its field above.
	const badSorts = new Set<Uuid>();
	const positional = new Set<Uuid>();
	const saved = new Set<Uuid>();
	const checkSort = (uuid: Uuid, element: CaseListOrderElement) => {
		if (element.kind === "positional") positional.add(uuid);
		if (element.kind === "property" && !isHqDetailField(element.property))
			badSorts.add(uuid);
	};
	for (const rule of plan.authored)
		if (rule.landsOn !== undefined) checkSort(rule.column, rule.element);
	for (const row of plan.shadowedElements ?? []) {
		checkSort(row.column, row.rule.element);
		if (row.rule.element.kind === "property") saved.add(row.column);
	}

	const errors: ValidationError[] = [];
	const usesProperty = details ?? detailPropertyCheck(config, mod, doc);
	for (const [index, column] of config.columns.entries()) {
		if (!needsCheck(column)) continue;
		const raw =
			column.kind !== "calculated" &&
			!isHqDetailField(column.field) &&
			(properties.has(column.uuid) || usesProperty(column));
		// A displayed calculation can have two distinct sort keys. The
		// direct key must still have a row when the position wins. A raw
		// field, including a hidden tile's sort carrier, can write only one.
		const losesSort =
			column.sort?.savedFieldSort !== undefined &&
			!(positional.has(column.uuid) && saved.has(column.uuid));
		if (raw || badSorts.has(column.uuid) || losesSort)
			errors.push(
				relationError(
					mod,
					moduleUuid,
					index,
					column,
					raw
						? "property-name"
						: badSorts.has(column.uuid)
							? "sort-name"
							: "saved-sort",
				),
			);
	}
	return errors;
}

/** Default order proposes an open layout. Index it once for this walk,
 * including each tab's own raw order fields. A field hidden on both
 * screens needs the row that will supply it when it is shown again. */
function detailPropertyCheck(
	config: CaseListConfig,
	mod: Module,
	doc: BlueprintDoc,
) {
	const membership = config.detailTabs && detailTabMembership(config);
	const ordered = new Set<Uuid>();
	for (const tab of config.detailTabs ?? [])
		for (const uuid of tab.orderFields ?? [])
			if (membership?.get(uuid) === tab) ordered.add(uuid);
	const caseType = detailTabCaseTypes(doc, mod.uuid, mod.caseType);
	const types = validationContextFor(doc).augmentedCaseTypes;
	let restored: ReturnType<typeof detailWalkTabs> | undefined;
	let choices: DetailChoiceGuards | undefined;
	return (column: Exclude<Column, { kind: "calculated" }>) => {
		if (column.visibleInDetail === false && column.visibleInList !== false)
			return false;
		let tab = membership?.get(column.uuid);
		if (membership && !tab && usesRetainedDetailTab(column)) {
			restored ??= detailWalkTabs(config);
			if (doc.localization && column.kind === "plain")
				choices ??= detailChoiceGuards(doc, mod.uuid);
			tab = tabOnReveal(config, column.uuid, choices, restored);
		}
		// Only a unique destination can supply option labels. An open
		// relation has no labels, so it needs no projected property catalog.
		const owner = columnPropertyCaseType(
			column,
			caseType(tab) || mod.caseType,
			types,
		);
		const property =
			owner === undefined
				? undefined
				: casePropertyIn(types, owner, column.field);
		return (
			caseListColumnFieldKind(column, ordered.has(column.uuid), property) ===
			"property"
		);
	};
}

const REASON_SENTENCE: Record<RelationReason, (column: string) => string> = {
	"worker-info": (column) =>
		`"${column}" needs its worker information to match the selected field. Choose that information again.`,
	"worker-walk": (column) =>
		`"${column}" reads the worker’s record. Choose a worker property, or choose a related case instead.`,
	"owner-field": (column) =>
		`"${column}" shows the owner’s name. Choose the owner ID for its information, or show the saved value instead.`,
	unresolved: (column) =>
		`"${column}" reads its value through a link from a case type this app doesn't have: either the menu's own case type, or a case type a step of the link names. You can choose the case above again, or show information of this case itself.`,
	"parent-type": (column) =>
		`"${column}" reads through a parent link that names its case type, but the parent's case type comes from this case type's own parent, and CommCare HQ keeps no type on the column. You can leave the type off the parent step.`,
	worker: (column) =>
		`"${column}" reads through a link called user, but CommCare HQ reads a column starting with user as the worker's own information, not a case above this one. You can rename the link, or show the worker's information another way.`,
	search: (column) =>
		`"${column}" shows a related case's value as a link, a time since or an option label, and this case list offers Search. CommCare HQ reads such a value from the cases on the worker's device, so it would show blank for the cases Search finds. You can show the related value's saved text instead.`,
	"index-name": (column) =>
		`"${column}" reads through a link CommCare HQ can't keep on a case list column: each link name there starts with a letter and holds only letters, numbers, underscores and hyphens, with no dots. You can read it through a link named that way, or use a calculated value that reads the related case.`,
	"property-name": (column) =>
		`CommCare HQ can't save the property name for "${column}" in a case list column. You can show it as a calculated value or choose a property with a name that uses only English letters, digits, underscores and hyphens.`,
	"sort-name": (column) =>
		`CommCare HQ can't save the property name used to sort by "${column}". You can use a calculation to sort by that value or choose another property.`,
	"saved-sort": (column) =>
		`This display can’t keep both saved sort rules for “${column}”. You can keep the calculation or remove the field from Default order first.`,
};

function relationError(
	mod: Module,
	moduleUuid: Uuid,
	index: number,
	column: Column,
	reason: RelationReason,
): ValidationError {
	const fieldText =
		column.kind === "calculated"
			? caseListColumnLabel(column)
			: columnFieldText(column);
	const name = column.header || fieldText;
	return validationError(
		"CASE_LIST_COLUMN_RELATION_INVALID",
		"module",
		`In the case list of "${mod.name}", ${REASON_SENTENCE[reason](name)}`,
		{ moduleUuid, moduleName: mod.name },
		{
			...(column.kind !== "calculated" && { field: column.field }),
			columnUuid: column.uuid,
			index: String(index),
			reason,
			fieldText,
		},
	);
}
