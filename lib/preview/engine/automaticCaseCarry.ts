import "server-only";
import { sql } from "kysely";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { projectPreviousTask } from "@/lib/commcare";
import {
	entryDatumIds,
	entryFrameDatums,
	formLinkProjectionContext,
	formLinkTargetDatumIds,
	matchFrameToSource,
	targetFrameChildren,
} from "@/lib/commcare/formLinkProjection";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	formLinkEntries,
	resolveFormLinkTarget,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	ownFormChoice,
} from "@/lib/domain/advancedEntryDatums";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { formRouteUuids } from "@/lib/domain/listedForms";
import { effectivePostSubmit, moduleUuidOfForm } from "@/lib/domain/postSubmit";
import type { DeviceReceiptRange } from "./deviceJournal";
import type {
	FormOpeningAudience,
	FormOpeningProjection,
} from "./formOpeningSnapshot";
import {
	type PreviousTaskMenuData,
	previousTaskCaseCarry,
} from "./previousTask";
import { openingCarryScope, previousChoicesDigest } from "./signedFormOpening";

/** A device patch can include many records. Only the primary case of the
 * submitted form names its own selection. Check the tip of this worker's
 * journal before interpreting that ID through the committed link. */
export async function verifiedAutomaticCaseCarry(
	doc: BlueprintDoc,
	audience: FormOpeningAudience,
	range: DeviceReceiptRange,
	previousMenu: PreviousTaskMenuData | undefined,
	initialChoices?: FormOpeningProjection["choices"],
): Promise<
	| {
			readonly bound?: string;
			/** The latest primary may restart a shared list but cannot select a case. */
			readonly recheck?: string;
			readonly choices: ReadonlyMap<Uuid, string>;
	  }
	| undefined
> {
	if (!range.generation || range.last === audience.entry) return;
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
			sql<string | null>`result->>'previousChoicesDigest'`.as(
				"previousChoicesDigest",
			),
			sql<string | null>`result->>'blueprintDigest'`.as("blueprintDigest"),
			sql<boolean>`result->'recordSelection' is null`.as("scalar"),
			sql<
				string | null
			>`case when result->'primaryCaseIds' = jsonb_build_array(result->'primaryCaseIds'->>0)
				then result->'primaryCaseIds'->>0 end`.as("primaryId"),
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
		!receipt?.scalar ||
		receipt.blueprintDigest !== audience.blueprintDigest ||
		receipt.entry_key !== range.last ||
		Number(receipt.app_mutation_seq) !== audience.revision
	)
		return;

	const source = doc.forms[receipt.form_uuid];
	if (!source) return;
	if (receipt.previousChoicesDigest) {
		// Even a form without a primary case can return to a later picker.
		// Only the exact ordered prefix from this form's signed walk on this
		// route can reopen it past the choices already made.
		if (
			audience.device.platform !== "android" ||
			source.uuid !== audience.form ||
			source.formLinks?.length ||
			effectivePostSubmit(doc, source.uuid) !== "previous" ||
			!initialChoices?.length ||
			previousChoicesDigest(audience.module, initialChoices) !==
				receipt.previousChoicesDigest
		)
			return;
		const choices = new Map(
			initialChoices.map(({ selection, caseId }) => [selection, caseId]),
		);
		return choices.size === initialChoices.length ? { choices } : undefined;
	}

	// Only an independent picker can take the submitted primary ID. A
	// registration can prove which new case Web Apps must recheck, but
	// never supplies a selection that can bypass a list.
	const menu = moduleUuidOfForm(doc, receipt.form_uuid);
	const registration =
		source.type === "registration" &&
		source.formLinks?.length &&
		audience.device.platform === "web-apps";
	if (
		!receipt.primaryId ||
		!menu ||
		(!registration && !CASE_LOADING_FORM_TYPES.has(source.type)) ||
		!CASE_LOADING_FORM_TYPES.has(doc.forms[audience.form].type)
	)
		return;
	const own = ownFormChoice(doc, audience.form);
	if (own?.source.kind !== "choose" || own.source.under) return;
	// An ordinary scalar receipt omits the source menu and the results of
	// link conditions. They must follow unambiguously from the submitted form.
	if (formRouteUuids(doc, menu, source.uuid).length !== 1) return;
	if (!source.formLinks?.length) {
		// Previous can keep the form command and pop a later picker. Web
		// Apps still rebuilds the shared choice before that command.
		if (
			audience.device.platform === "web-apps" &&
			source.shadowOf &&
			source.uuid === audience.form &&
			menu === audience.module &&
			effectivePostSubmit(doc, source.uuid) === "previous"
		) {
			const { destination, retainedSelections } = projectPreviousTask(
				doc,
				source.uuid,
			);
			if (destination.kind === "record-selection") {
				const [first] = retainedSelections;
				return destination.formUuid === audience.form &&
					destination.moduleUuid === audience.module &&
					first?.cardinality === "one" &&
					first.selectionUuids?.length === 1 &&
					first.selectionUuids[0] === own.uuid
					? { choices: new Map(), recheck: receipt.primaryId }
					: undefined;
			}
		}
		return previousTaskCaseCarry(
			doc,
			source.uuid,
			audience.module,
			audience.form,
			receipt.primaryId,
			previousMenu,
		);
	}
	const possible = formLinkEntries(source).filter(
		(entry) =>
			entry.role === "otherwise" || entry.link.condition?.kind !== "match-none",
	);
	const [entry] = possible;
	if (
		possible.length !== 1 ||
		entry.link.datums !== undefined ||
		(entry.role === "destination" &&
			entry.link.condition &&
			entry.link.condition.kind !== "match-all")
	)
		// A conditional link cannot authorize a carry. Web Apps can ask
		// again at the common list, but only for this submission's ID.
		return audience.device.platform === "web-apps" &&
			possible.some((candidate) => {
				const route = resolveFormLinkTarget(
					doc,
					source.uuid,
					candidate.link.target,
					menu,
				);
				return route?.type === "form" && route.moduleUuid === audience.module;
			})
			? { choices: new Map(), recheck: receipt.primaryId }
			: undefined;
	const target = resolveFormLinkTarget(
		doc,
		source.uuid,
		entry.link.target,
		menu,
	);
	if (
		target?.type !== "form" ||
		target.moduleUuid !== audience.module ||
		target.formUuid !== audience.form
	)
		return;

	// HQ matches declared case types in physical datum order. Only the
	// submitted selection or a registration's own creation names the primary.
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const submitted = ownFormChoice(doc, source.uuid);
	if (!registration && submitted?.source.kind !== "choose") return;
	const primary = entryDatumIds(doc, ctx, menu, source.uuid).find(
		(row) =>
			row.scalar &&
			row.refs.some((ref) =>
				registration
					? ref.kind === "new-case"
					: ref.kind === "form-selection" && ref.selection === submitted?.uuid,
			),
	);
	if (!primary) return;
	const { matched } = matchFrameToSource(
		targetFrameChildren(doc, ctx, target),
		entryFrameDatums(doc, ctx, menu, source.uuid),
	);
	const ids = new Set(
		matched.filter((row) => row.sourceId === primary.id).map((row) => row.id),
	);
	// The implicit menu case is bound directly. Named choices can each
	// receive the same primary ID, but only where their exact datum matched.
	const implicit =
		entrySelectionSettings(doc.forms[audience.form]) === undefined;
	const destinations = implicit
		? entryDatumIds(doc, ctx, audience.module, audience.form)
		: formLinkTargetDatumIds(doc, ctx, target);
	const allowed = new Set(
		formCaseSelections(doc, audience.form)
			.filter((row) => row.source.kind === "choose" && !row.source.under)
			.map((row) => row.uuid),
	);
	const choices = new Map<Uuid, string>();
	for (const row of destinations) {
		if (!row.scalar || !ids.has(row.id)) continue;
		const ref = row.refs.find((ref) => ref.kind === "form-selection");
		if (!ref || !allowed.has(ref.selection)) continue;
		if (registration) {
			if (!implicit && ref.selection === own.uuid)
				return { choices, recheck: receipt.primaryId };
			continue;
		}
		if (!implicit) choices.set(ref.selection, receipt.primaryId);
		else if (ref.selection === own.uuid)
			return { bound: receipt.primaryId, choices };
	}
	return { choices };
}
