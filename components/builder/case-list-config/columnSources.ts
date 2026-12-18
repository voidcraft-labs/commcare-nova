// components/builder/case-list-config/columnSources.ts
//
// The cases a property column can read its information from, for the
// column card's "From" picker: this case, each case above it along the
// catalog's parent chain, and the column's own walk where none of those is
// it. Pure, so the picker's offer is a function of the catalog alone.

import { freeze } from "immer";
import {
	type BlueprintDoc,
	type CaseListOrderProperty,
	type CaseType,
	type Column,
	type ColumnVia,
	columnPropertyCaseType,
	type PropertyColumn,
	plainColumn,
	sameColumnVia,
	USERCASE_CASE_TYPE,
	type UserProperty,
	type Uuid,
} from "@/lib/domain";
import {
	CASE_LIST_LINK_NAME_PATTERN,
	declaredCaseRelations,
} from "@/lib/domain/caseRelations";
import {
	columnRelations,
	commonReachedPropertyType,
} from "@/lib/domain/columnRelation";
import { withStandardCaseProperties } from "@/lib/domain/expression/context";
import {
	columnCaseScopes,
	detailColumnRowScope,
} from "@/lib/domain/expression/detailRowScope";
import { humanizeId } from "@/lib/domain/idSlug";
import { menuRecordTypes } from "@/lib/domain/modules";
import { usercaseCaseType } from "@/lib/domain/usercase";
import type { CaseDisplaySurface } from "./workspaceProjection";

export interface ColumnPropertyRow {
	readonly key: string;
	readonly property: (name: string) => CaseListOrderProperty | undefined;
}

/** A single destination keeps the declared property, including an unknown
 * type. Other links can only supply a common type, never choice labels.
 * Group declarations once so every candidate can check the same scope. */
function propertyRow(
	key: string,
	open: boolean,
	types: readonly string[],
	catalog: ReadonlyMap<string, CaseType>,
): ColumnPropertyRow {
	if (!open && types.length === 1) {
		const properties = new Map<string, CaseListOrderProperty>(
			catalog.get(types[0])?.properties.map((p) => [p.name, p]),
		);
		return { key, property: (name) => properties.get(name) };
	}
	const opinions = new Map<string, CaseListOrderProperty["data_type"][]>();
	if (!open) {
		for (const owner of types) {
			for (const field of catalog.get(owner)?.properties ?? []) {
				const group = opinions.get(field.name) ?? [];
				group.push(field.data_type);
				opinions.set(field.name, group);
			}
		}
	}
	return {
		key,
		property(name) {
			const group = opinions.get(name) ?? [];
			return {
				name,
				data_type: commonReachedPropertyType(
					name,
					open || group.length < types.length,
					group,
				),
			};
		},
	};
}

/** The active row supplies the wording. Resolve the same link independently
 * from every other row that will read the selected property. */
export function columnEditorRows(
	doc: BlueprintDoc,
	moduleUuid: Uuid | undefined,
	listCaseType: string,
	surface: CaseDisplaySurface,
	column: Column,
	caseTypes: readonly CaseType[],
) {
	const menu = moduleUuid && doc.modules[moduleUuid];
	if (!menu) return { currentCaseType: listCaseType };
	const detail = detailColumnRowScope(doc, menu, column);
	// A table tab cannot read a property of the selected case, even
	// when the inspector is open on the Results side of a shared field.
	if (detail && detail.kind !== "case") return { currentCaseType: "" };
	const currentCaseType =
		surface === "list" || !detail ? listCaseType : (detail.caseType ?? "");
	// Ask about a property candidate even when switching from a calculation
	// or case_id. A hidden tile's sort can start reading Results again.
	const candidate = plainColumn(column.uuid, "case_name", "", {
		visibleInDetail: column.visibleInDetail,
		visibleInList: column.visibleInList,
		notOnList: column.notOnList,
		sort: column.sort,
	});
	const others = columnCaseScopes(
		doc,
		menu,
		candidate,
		menuRecordTypes(listCaseType, menu.caseListConfig),
	).filter((name) => name !== currentCaseType);
	if (!others.length) return { currentCaseType };
	// Keep the walk and catalog work outside the loop over properties.
	const catalog = new Map(caseTypes.map((type) => [type.name, type]));
	const scopes = new Map<string, ColumnPropertyRow>();
	let relations: ReturnType<typeof columnRelations> | undefined;
	const reached = (origin: string, via: ColumnVia) => {
		relations ??= columnRelations(caseTypes);
		return relations.reached(origin, via);
	};
	const row = (origin: string, via?: ColumnVia) => {
		const { open, types } = via
			? reached(origin, via)
			: { open: false, types: [origin] };
		const key = JSON.stringify([open, types]);
		let known = scopes.get(key);
		if (!known) {
			known = propertyRow(key, open, types, catalog);
			scopes.set(key, known);
		}
		return known;
	};
	let direct: ColumnPropertyRow[] | undefined;
	const paths = new WeakMap<ColumnVia, ColumnPropertyRow[]>();
	const otherRows = (via: ColumnVia | undefined) => {
		if (!via) {
			direct ??= others.map((origin) => row(origin));
			return direct;
		}
		const known = paths.get(via);
		if (known) return known;
		const rows = others.map((origin) => row(origin, via));
		paths.set(via, rows);
		return rows;
	};
	return { currentCaseType, otherRows };
}

/** Case views may read the worker's own record, including worker information
 * declared in this app. It stays outside the types a menu can manage. */
export function caseViewWorkerRecord(
	properties: readonly UserProperty[],
): CaseType {
	const userProperties = Object.fromEntries(
		properties.map((property) => [property.uuid, property]),
	);
	const [record] = withStandardCaseProperties([
		usercaseCaseType({ userProperties }),
	]);
	if (!record)
		throw new Error("The case-view catalog lost the worker’s record.");
	// This projection owns every declaration and label. Settle them
	// together so the order picker can share the name index across rows.
	freeze(record, true);
	return record;
}

/** One case a column can read from: its walk (none for this case), the case
 *  type it reaches, and what the picker calls it. */
export interface ColumnSource {
	readonly readFrom?: "worker-record";
	readonly key: string;
	readonly via: ColumnVia | undefined;
	readonly caseType: string | undefined;
	readonly label: string;
}

/**
 * The cases a column can read from: this case, each case above it along the
 * catalog's parent chain (nearest first, stopping at a type met before), and
 * the column's own walk where none of those is it, so a walk through another
 * link stays on offer and shown.
 */
export function columnSources(
	currentCaseType: string | undefined,
	caseTypes: readonly CaseType[],
	current: ColumnVia | undefined,
): readonly ColumnSource[] {
	const sources: ColumnSource[] = [
		{
			key: "self",
			via: undefined,
			caseType: currentCaseType,
			label: "This case",
		},
	];
	const seen = new Set<string>(
		currentCaseType === undefined ? [] : [currentCaseType],
	);
	const byName = new Map(caseTypes.map((type) => [type.name, type]));
	const origin =
		currentCaseType === undefined ? undefined : byName.get(currentCaseType);
	let at = origin;
	const steps: ColumnVia[number][] = [];
	for (;;) {
		const parent = at?.parent_type;
		if (parent === undefined || seen.has(parent)) break;
		seen.add(parent);
		steps.push({ identifier: "parent" });
		sources.push({
			key: `parent-${steps.length}`,
			via: [...steps] as ColumnVia,
			caseType: parent,
			label:
				steps.length === 1
					? `The ${parent} above it`
					: `The ${parent}, ${steps.length} steps above it`,
		});
		at = byName.get(parent);
	}
	if (origin !== undefined) {
		// A link HQ's column field can't hold (a dot, a leading underscore) or
		// one called user (HQ reads it as the worker's own information) is
		// never offered: the gate would refuse the column.
		const firstSteps = new Set(
			declaredCaseRelations(origin)
				.map((edge) => edge.identifier)
				.filter(
					(identifier) =>
						identifier !== "user" &&
						CASE_LIST_LINK_NAME_PATTERN.test(identifier),
				),
		);
		if (steps.length) firstSteps.delete("parent");
		// The picker also includes the worker record, so its local catalog
		// may be open. Index its links once for all the choices.
		const relations = firstSteps.size ? columnRelations(caseTypes) : undefined;
		for (const identifier of firstSteps) {
			const via: ColumnVia = [{ identifier }];
			const scope = relations?.reached(origin.name, via);
			const reached =
				scope && !scope.open && scope.types.length === 1
					? scope.types[0]
					: undefined;
			sources.push({
				key: `link-${identifier}`,
				via,
				caseType: reached,
				label:
					reached === undefined
						? `Related case through ${identifier}`
						: `${humanizeId(reached)} through ${identifier}`,
			});
		}
	}
	if (
		current !== undefined &&
		!sources.some((source) => sameColumnVia(source.via, current))
	) {
		const reached = columnPropertyCaseType(
			{ via: current },
			currentCaseType,
			caseTypes,
		);
		const links = current.map((step) => step.identifier).join(", then ");
		sources.push({
			key: "own",
			via: current,
			caseType: reached,
			label:
				reached === undefined
					? `Through ${links}`
					: `The ${reached}, through ${links}`,
		});
	}
	sources.push({
		key: "worker",
		via: undefined,
		readFrom: "worker-record",
		caseType: USERCASE_CASE_TYPE,
		label: "The worker’s record",
	});
	return sources;
}

/** The column reading `field` of the case `via` reaches, every other slot as
 *  it stands; no walk reads this case's own. */
export function columnWithSource<C extends PropertyColumn>(
	column: C,
	via: ColumnVia | undefined,
	field: string,
	readFrom?: "worker-record",
	showOwner?: "name",
): C {
	const {
		via: _previous,
		readFrom: _oldSource,
		showOwner: _oldDisplay,
		...rest
	} = column;
	return {
		...rest,
		field,
		...(via && { via }),
		...(readFrom && { readFrom }),
		...(field === "owner_id" && showOwner && { showOwner }),
	} as C;
}
