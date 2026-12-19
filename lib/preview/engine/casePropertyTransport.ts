import type {
	CaseRowWithCalculated,
	LoadCaseDataResult,
	LoadCasesResult,
	LoadFilterPreviewResult,
	SubmissionResult,
} from "./caseDataBindingTypes";
import type { FormOpeningProjection } from "./formOpeningSnapshot";
import type {
	LoadCaseDatabaseSnapshotResult,
	LoadSearchResultsSnapshotResult,
} from "./xpathInstances";

/** React Flight removes a JSON member named __proto__ at decode. NUL
 * cannot occur in a property name (XML and Postgres jsonb both forbid it).
 * Keep spelling and order even when a value is repeated across snapshots.
 * Never change a signed opening, persisted row or authored expression. */
const reserved = "__proto__";
const escaped = "\0";

function rename<T extends object>(values: T, from: string, to: string): T {
	if (!Object.hasOwn(values, from)) return values;
	if (Object.hasOwn(values, to)) throw new Error("Invalid case property name.");
	return Object.fromEntries(
		Object.entries(values).map(([key, value]) => [
			key === from ? to : key,
			value,
		]),
	) as T;
}

export function encodeCaseProperties<T extends object>(values: T): T {
	return rename(values, reserved, escaped);
}

export function decodeCaseProperties<T extends object>(values: T): T {
	return rename(values, escaped, reserved);
}

type Reply =
	| LoadCaseDataResult
	| LoadCasesResult
	| LoadFilterPreviewResult
	| LoadCaseDatabaseSnapshotResult
	| LoadSearchResultsSnapshotResult
	| SubmissionResult
	| { readonly kind: "opening"; readonly projection: FormOpeningProjection };

type Row = {
	readonly properties: object;
	readonly saved_case_properties?: object;
	readonly legacy_time_tags?: object;
};
type Snapshot = {
	readonly rows: readonly Row[];
	readonly propertyTypes?: Readonly<Record<string, object>>;
};

function mapCaseReply<T extends Reply>(
	reply: T,
	map: typeof encodeCaseProperties,
): T {
	function row<R extends Row>(value: R): R {
		const properties = map(value.properties);
		const saved =
			value.saved_case_properties && map(value.saved_case_properties);
		const tags = value.legacy_time_tags && map(value.legacy_time_tags);
		return properties === value.properties &&
			saved === value.saved_case_properties &&
			tags === value.legacy_time_tags
			? value
			: {
					...value,
					properties,
					...(saved && { saved_case_properties: saved }),
					...(tags && { legacy_time_tags: tags }),
				};
	}

	function rows<R extends Row>(
		values: readonly R[],
		shared?: WeakMap<R, R>,
	): readonly R[] {
		let changed: R[] | undefined;
		for (const [index, value] of values.entries()) {
			let next = shared?.get(value);
			if (!next) {
				next = row(value);
				shared?.set(value, next);
			}
			if (next !== value) {
				changed ??= values.slice();
				changed[index] = next;
			}
		}
		return changed ?? values;
	}

	function snapshot<S extends Snapshot>(value: S): S {
		const propertyTypes = value.propertyTypes;
		return {
			...value,
			rows: rows(value.rows),
			...(propertyTypes && {
				// Both the case type and a name within that type can be
				// exactly __proto__.
				propertyTypes: map(
					Object.fromEntries(
						Object.entries(propertyTypes).map(([type, names]) => [
							type,
							map(names),
						]),
					),
				),
			}),
		};
	}

	switch (reply.kind) {
		case "data":
			return { ...reply, snapshot: snapshot(reply.snapshot) };
		case "rows": {
			if (!("grouped" in reply) || !reply.grouped)
				return { ...reply, rows: rows(reply.rows) };
			// Tiles read the groups. Other consumers read the same cases as
			// a flat page. Preserve that sharing in both directions over Flight.
			const shared = new WeakMap<
				CaseRowWithCalculated,
				CaseRowWithCalculated
			>();
			return {
				...reply,
				rows: rows(reply.rows, shared),
				grouped: {
					...reply.grouped,
					groups: reply.grouped.groups.map((group) => ({
						...group,
						rows: rows(group.rows, shared),
					})),
				},
			};
		}
		case "row":
			return {
				...reply,
				row: row(reply.row),
				ancestors: rows(reply.ancestors),
				...(reply.recordPage?.kind === "cases" && {
					recordPage: {
						...reply.recordPage,
						rows: rows(reply.recordPage.rows),
					},
				}),
			};
		case "opening": {
			const { projection } = reply;
			const { workerIdentity } = projection;
			return {
				...reply,
				projection: {
					...projection,
					cases: snapshot(projection.cases),
					...(workerIdentity && {
						workerIdentity: {
							...workerIdentity,
							usercase: map(workerIdentity.usercase),
							session: {
								...workerIdentity.session,
								user: map(workerIdentity.session.user),
								...(workerIdentity.session.usercase && {
									usercase: map(workerIdentity.session.usercase),
								}),
							},
						},
					}),
					...(projection.endpointSearches && {
						endpointSearches: projection.endpointSearches.map((search) =>
							search.results
								? { ...search, results: snapshot(search.results) }
								: search,
						),
					}),
				},
			};
		}
		default:
			return "caseDatabasePatch" in reply && reply.caseDatabasePatch
				? { ...reply, caseDatabasePatch: snapshot(reply.caseDatabasePatch) }
				: reply;
	}
}

export function encodeCaseReply<T extends Reply>(reply: T): T {
	return mapCaseReply(reply, encodeCaseProperties);
}

export function decodeCaseReply<T extends Reply>(reply: T): T {
	return mapCaseReply(reply, decodeCaseProperties);
}
