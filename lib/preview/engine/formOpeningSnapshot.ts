import { z } from "zod";
import { withSnapshotDecimals } from "@/lib/case-store/restoredCaseValue";
import type { CaseRow } from "@/lib/case-store/store";
import {
	type BlueprintDoc,
	type CaseOperation,
	type CaseOperationLink,
	formContentUuid,
	operationSavesOnlyChanged,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { walkExpression } from "@/lib/domain/expression/walk";
import { lookupTableIdSchema } from "@/lib/domain/lookupIds";
import { afterEmptySearchRegistrationFormOf } from "@/lib/domain/menuForms";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import type {
	WebFormActivityEntry,
	WebFormActivityNotice,
} from "@/lib/domain/webFormActivity";
import { needsAuthoredCaseReadyIds } from "./deviceInstanceTemplate";
import type { DeviceReceiptRange } from "./deviceJournal";
import type { EntrySessionData } from "./entrySessionData";
import { expressionReadsCaseDatabase } from "./expressionCaseReads";
import { formNeedsWorkerHistory } from "./formWorkerHistory";
import type { LookupFixtureDataWire } from "./lookupDataBinding";
import {
	formLogicLookupExpressions,
	previewLookupData,
} from "./lookupEvaluation";
import {
	caseOperationProgramLookupTableIds,
	collectConfigLookupTableIds,
} from "./lookupTableReferences";
import type { PreviewDevice } from "./previewDevice";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

export const formSearchFrameReferencesSchema = z
	.array(
		z.strictObject({
			menu: uuidSchema,
			submission: z.uuid(),
			resultReceipt: z.string().regex(/^[a-f0-9]{64}$/),
		}),
	)
	.max(64);
export type FormSearchFrameReference = z.infer<
	typeof formSearchFrameReferencesSchema
>[number];

type TimestampKey = "opened_on" | "modified_on" | "closed_on";
type StoredOpeningRow = Omit<CaseRow, TimestampKey> &
	Record<TimestampKey, string | null>;

export interface FormOpeningCaseData
	extends Omit<CaseDatabaseSnapshot, "rows"> {
	readonly rows: readonly StoredOpeningRow[];
}

/** Dates cross the signature and SQL boundaries as ISO instants. Map and
 * Date object representations never enter the content digest. */
export function openingCaseData(
	snapshot: CaseDatabaseSnapshot,
): FormOpeningCaseData {
	return {
		...snapshot,
		rows: snapshot.rows.map((row) => ({
			...row,
			opened_on: row.opened_on?.toISOString() ?? null,
			modified_on: row.modified_on?.toISOString() ?? null,
			closed_on: row.closed_on?.toISOString() ?? null,
		})),
	};
}

export function restoreOpeningCases(
	restored: FormOpeningCaseData,
): CaseDatabaseSnapshot {
	return {
		...restored,
		rows: withSnapshotDecimals(restored.rows, restored.propertyTypes).map(
			(row) => ({
				...row,
				opened_on: row.opened_on === null ? null : new Date(row.opened_on),
				modified_on:
					row.modified_on === null ? null : new Date(row.modified_on),
				closed_on: row.closed_on === null ? null : new Date(row.closed_on),
			}),
		),
	};
}

export function restoreOpeningLookup(lookup: LookupFixtureDataWire) {
	return previewLookupData({
		...lookup,
		rowsByTable: new Map(
			Object.entries(lookup.rowsByTable).map(([table, rows]) => [
				lookupTableIdSchema.parse(table),
				rows,
			]),
		),
	});
}
export interface FormOpeningAudience {
	readonly app: string;
	readonly project: string;
	readonly actor: string;
	readonly session: string;
	readonly worker: string;
	readonly persona: string | null;
	readonly device: PreviewDevice;
	readonly run: string;
	readonly module: Uuid;
	readonly form: Uuid;
	readonly entry: string;
	readonly revision: number;
	readonly blueprintDigest: string;
}

/** An authorized move between two client-owned runs within one device scope. */
export interface ReceiptRunTransition {
	readonly from: string;
	readonly to: string;
	readonly entry?: string;
	readonly signature: string;
}

export const androidEntryPointOpeningSchema = z.strictObject({
	entryPoint: uuidSchema,
	blankCaseIds: z.array(z.string().min(1)),
	signature: z.string().regex(/^[0-9a-f]{64}$/),
});

export type AndroidEntryPointOpening = z.infer<
	typeof androidEntryPointOpeningSchema
>;

export const sealedPreviewSelectionSchema = z.strictObject({
	id: uuidSchema,
	revision: uuidSchema,
	sourceModule: uuidSchema.optional(),
	endpoint: uuidSchema.optional(),
	fixtureDigest: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
	linkedFrom: z
		.strictObject({
			entry: z.string().min(1),
			form: uuidSchema,
			module: uuidSchema.optional(),
		})
		.optional(),
});

export type SealedPreviewSelection = z.infer<
	typeof sealedPreviewSelectionSchema
>;

export interface FormOpeningProjection {
	/** The moment the worker reached the form, carried by its signed entry. */
	readonly startedAt?: string;
	readonly aliasLinks?: import("@/lib/case-store/aliasLinkWitness").AliasLinkWitnesses;
	readonly recordSelection?: SealedPreviewSelection;
	readonly endpointSearches?: readonly import("./xpathInstances").CompletedFormSearch[];
	readonly webActivity?: WebFormActivityEntry;
	/** A bound restore's start is the conservative proof of when the
	 * worker could first see the rows. Held through the choice walk. */
	readonly webActivityRestoreStartedAt?: number;
	readonly cases: FormOpeningCaseData;
	readonly lookup: LookupFixtureDataWire;
	/** Stable supplying identities in the order the physical route reached them. */
	readonly choices: readonly {
		readonly selection: Uuid;
		readonly caseId: string;
	}[];
	/** Values a link supplied before an earlier manual prompt. Verify each
	 * choice against its actual list as soon as execution reaches it. */
	readonly carried?: readonly {
		readonly selection: Uuid;
		readonly caseId: string;
	}[];
	/** Android endpoint arguments unavailable on the phone at opening. */
	readonly androidEndpointBlankCases?: readonly string[];
	/** The entry's own cases and its automatically reached values are signed
	 * separately: a blank text value is distinct from an absent selection. */
	readonly primaryCaseIds: readonly string[];
	/** Source of a verified selection carried across the first menu. */
	readonly firstMenuSupplier?: Uuid;
	/** The list whose Register button launched this entry and supplies
	 * its return. An ordinary opening of the same form has no host. */
	readonly registrationHost?: Uuid;
	/** This exact ordered selection was opened without a full device restore. */
	readonly boundedFlatClose?: { readonly expiresAt: number };
	readonly parentChoices?: Readonly<Record<string, readonly string[]>>;
	/** The cases the submissions before this entry left on the device
	 * (`receiptRange`), held there until sync though a restore may omit
	 * them (a case it closed). */
	readonly submittedCaseIds?: readonly string[];
	/** The receipts kept in the sealed opening for the next manual choice. */
	readonly submittedReceiptRange?: DeviceReceiptRange;
	readonly datums: Readonly<Record<string, string>>;
	readonly resolvedEntries: Readonly<Record<string, string>>;
	readonly sessionData: Readonly<Record<string, string>>;
	readonly selectedCases?: Readonly<Record<string, readonly string[]>>;
	/** The next list that may use the signed entry's earlier datums. */
	readonly pendingSelectionModule?: Uuid;
	readonly caseListLookupCounts?: readonly number[];
	/** Includes automatic, related and worker-record selections used for opening assignments. */
	readonly reachedCaseIds?: readonly (readonly [Uuid, string])[];
	/** The completed searches that supplied this opening. An empty list signs
	 * a route which opened with the Search screen's starting answers. */
	readonly calculationSearches?: readonly FormSearchFrameReference[];
	/** Kept prompt answers per Search on this signed entry's route. */
	readonly completedSearchAnswers?: Readonly<
		Record<string, readonly (readonly [string, string])[]>
	>;
	/** The query manager's initial instance when no completed Search supplied it. */
	readonly startingSearchAnswers?: readonly (readonly [string, string])[];
	/** Case IDs set by the form's root ready actions at its first opening. */
	readonly caseCreateIds?: Readonly<Record<string, string>>;
	/** The same initial values used by ready actions that assigned signed IDs. */
	readonly openingCheckpoint?: import("./formEngine").FormEngineEntryCheckpoint;
	/** Values available to expressions for the worker that opened this entry. */
	readonly workerIdentity?: import("./identity").ResolvedPreviewIdentity;
	readonly caseListSearchText?: string;
	readonly entrySupplies?: import("@/lib/domain").CaseCreationLaunch;
	readonly complete: boolean;
}

export const signedOpeningSchema = z.strictObject({
	/* Any version parses so that an opening signed in an earlier shape is
	 * refused by its verification, which asks for the form to be reopened. */
	version: z.number().int(),
	content: z.string(),
	signature: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SignedFormOpening = z.infer<typeof signedOpeningSchema>;

export const androidLookupOpeningSchema = z.strictObject({
	entry: z.uuid(),
	blueprintDigest: z.string().regex(/^[0-9a-f]{64}$/),
	evidence: signedOpeningSchema,
});
export type AndroidLookupOpening = z.infer<typeof androidLookupOpeningSchema>;
export const formOpeningBindingSchema = z.strictObject({
	module: uuidSchema,
	run: z.uuid(),
	evidence: signedOpeningSchema,
});
export type FormOpeningBinding = z.infer<typeof formOpeningBindingSchema>;

export interface FormOpeningState {
	readonly activityNotice?: WebFormActivityNotice;
	readonly binding: FormOpeningBinding;
	readonly projection: FormOpeningProjection;
	readonly blueprintDigest: string;
	readonly entry: string;
	readonly next?: EntrySessionData["nextSelection"];
}

/** The form reads the moment it started (`now` on the form-start clock),
 * which only the signed opening records. */
export function formReadsStartingTime(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	const content = formContentUuid(doc, formUuid);
	return expressionSlotValues(doc, { entity: "form", uuid: content }).some(
		({ expression }) => {
			let observed = false;
			walkExpression(expression, {
				visitExpression(node) {
					observed ||= node.kind === "now" && node.clock === "form-start";
				},
			});
			return observed;
		},
	);
}

/** These inputs first exist when this form entry opens. A missing binding
 * would otherwise let submission reinterpret the worker's choices, accept
 * a numeric Hidden Value without the history that replays it, or save the
 * registration a menu offers only after its Search found nothing without
 * that empty Search, which the opening alone signs. */
export function formNeedsOpeningEvidence(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	const menu = moduleUuidOfForm(doc, formUuid);
	return (
		formNeedsWorkerHistory(doc, formUuid) ||
		formOpeningHoldsEntryInputs(doc, formUuid) ||
		(menu !== undefined &&
			afterEmptySearchRegistrationFormOf(doc, menu) === formUuid)
	);
}

/** A link can read the case database even when a Text answer supplies
 * the entire ID. Keep the opening even when the worker had no cases. */
function linkReadsOpeningCases(link: CaseOperationLink): boolean {
	return (
		link.target?.kind === "worker-record" ||
		(link.target?.kind === "expression" && !link.keepTargetId)
	);
}

/** Preview and App Tests must resolve a typed selector against the
 * records the worker had on opening, even when the search value comes
 * entirely from the form. */
export function operationNeedsOpeningRecords(
	operation: CaseOperation,
): boolean {
	return (
		operation.ownerAfterCreate !== undefined ||
		operationSavesOnlyChanged(operation) ||
		operation.links?.some(linkReadsOpeningCases) === true ||
		(operation.action !== "own" &&
			(operation.target.kind === "expression" ||
				operation.target.kind === "worker-record" ||
				(operation.target.kind === "new" &&
					operation.target.expr !== undefined)))
	);
}

/** The entry's own choices, records, lookups and session values the opening
 * signs, apart from the worker history a numeric Hidden Value needs. */
export function formOpeningHoldsEntryInputs(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	const form = doc.forms[formUuid];
	if (!form) return false;
	if (
		form.shadowOf !== undefined ||
		form.activityKeyText !== undefined ||
		form.caseSelections !== undefined ||
		form.computedDatums?.length ||
		form.openingAssignments?.length ||
		formReadsStartingTime(doc, formUuid) ||
		needsAuthoredCaseReadyIds(doc, formUuid)
	)
		return true;
	const operations = form.caseOperations ?? [];
	if (
		operations.some(
			(operation) =>
				operationNeedsOpeningRecords(operation) ||
				operation.writes?.some((write) => write.via),
		)
	)
		return true;
	const fields = [...(formStructure(doc, formUuid)?.fields.keys() ?? [])];
	const owners = [
		{ entity: "form" as const, uuid: formUuid },
		...fields.map((uuid) => ({ entity: "field" as const, uuid })),
	];
	return (
		owners.some((owner) =>
			expressionSlotValues(doc, owner).some(({ expression }) => {
				if (expressionReadsCaseDatabase(expression, doc)) return true;
				let observed = false;
				walkExpression(expression, {
					visitExpression(node) {
						const kind: string = node.kind;
						observed ||=
							kind === "case-list-lookup-count" ||
							kind === "case-list-lookup-counts";
					},
				});
				return observed;
			}),
		) ||
		collectConfigLookupTableIds(
			undefined,
			formLogicLookupExpressions(doc, formUuid),
		).length > 0 ||
		caseOperationProgramLookupTableIds(doc, [
			formUuid,
			...fields,
			...operations.map((operation) => operation.uuid),
		]).length > 0
	);
}
