import "server-only";
import { sql } from "kysely";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import {
	entryDatumIds,
	entryFrameDatums,
	formLinkProjectionContext,
	matchFrameToSource,
	selectedCaseSessionDatum,
	targetFrameChildren,
} from "@/lib/commcare/formLinkProjection";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	resolveFormLinkTarget,
	type Uuid,
} from "@/lib/domain";
import { formEntryRecord } from "@/lib/domain/advancedEntryDatums";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { formRouteUuids } from "@/lib/domain/listedForms";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import type { DeviceReceiptRange } from "./deviceJournal";
import type { FormOpeningAudience } from "./formOpeningSnapshot";
import { openingCarryScope } from "./signedFormOpening";

/** A device patch can include many records. Only the primary case of the
 * submitted form names its own selection. Check the tip of this worker's
 * journal before interpreting that ID through the committed link. */
export async function verifiedAutomaticCaseCarry(
	doc: BlueprintDoc,
	audience: FormOpeningAudience,
	range: DeviceReceiptRange,
	choice: { readonly selection: Uuid; readonly caseId: string },
): Promise<boolean> {
	const own = formEntryRecord(doc, audience.form).selection;
	if (
		!range.generation ||
		range.last === audience.entry ||
		own?.uuid !== choice.selection ||
		own.source.kind !== "choose" ||
		own.source.under
	)
		return false;
	const scope = openingCarryScope({
		...audience,
		journalGeneration: range.generation,
	});
	const db = await getCaseStoreDatabase();
	const receipt = await db
		.selectFrom("form_submission_intents")
		.select([
			"entry_key",
			"form_uuid",
			"app_mutation_seq",
			sql<boolean>`result->>'blueprintDigest' = ${audience.blueprintDigest}
				and result->'primaryCaseIds' = jsonb_build_array(${choice.caseId}::text)
				and result->'recordSelection' is null`.as("matches"),
		])
		.where("app_id", "=", audience.app)
		.where("project_id", "=", audience.project)
		.where("created_by", "=", audience.actor)
		.where(sql<string>`result->>'openingCarryScope'`, "=", scope)
		.where("device_journal_order", "is not", null)
		.orderBy("device_journal_order", "desc")
		.limit(1)
		.executeTakeFirst();
	if (
		!receipt?.matches ||
		receipt.entry_key !== range.last ||
		Number(receipt.app_mutation_seq) !== audience.revision
	)
		return false;

	// A scalar receipt omits the source menu and the results of link
	// conditions. They must follow unambiguously from the submitted form.
	const source = doc.forms[receipt.form_uuid];
	const menu = moduleUuidOfForm(doc, receipt.form_uuid);
	if (
		!source ||
		!menu ||
		formRouteUuids(doc, menu, source.uuid).length !== 1 ||
		!CASE_LOADING_FORM_TYPES.has(source.type) ||
		entrySelectionSettings(source) !== undefined ||
		source.formLinks?.length !== 1
	)
		return false;
	const [link] = source.formLinks;
	if (
		link.datums !== undefined ||
		(link.condition && link.condition.kind !== "match-all")
	)
		return false;
	const target = resolveFormLinkTarget(doc, source.uuid, link.target, menu);
	if (
		target?.type !== "form" ||
		target.moduleUuid !== audience.module ||
		target.formUuid !== audience.form
	)
		return false;

	// HQ matches declared case types in physical datum order. A different
	// selection or a new case of that type is not the source primary case.
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const primary = selectedCaseSessionDatum(doc, ctx, menu, source.uuid);
	if (!primary || primary.maxSelectValue !== undefined) return false;
	const destination = entryDatumIds(
		doc,
		ctx,
		audience.module,
		audience.form,
	).find(
		(row) =>
			row.scalar &&
			row.refs.some(
				(ref) =>
					ref.kind === "form-selection" && ref.selection === choice.selection,
			),
	);
	if (!destination) return false;
	const { matched } = matchFrameToSource(
		targetFrameChildren(doc, ctx, target),
		entryFrameDatums(doc, ctx, menu, source.uuid),
	);
	return matched.some(
		(row) => row.id === destination.id && row.sourceId === primary.id,
	);
}
