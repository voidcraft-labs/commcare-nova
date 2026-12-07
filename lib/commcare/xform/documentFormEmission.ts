import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { afterEmptySearchRegistrationFormOf } from "@/lib/domain/menuForms";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { NO_ENTRIES } from "@/lib/domain/records";
import { userPropertySlugsByUuid } from "@/lib/domain/users";
import { caseTypeHopMap } from "../caseTypeDepths";
import { searchAnswersOf } from "../emissionPlan";
import type { RewriteControl } from "../emissionRewrites";
import {
	entryDatumIdResolver,
	entryDatumIds,
	type FormLinkProjectionContext,
	formLinkProjectionContext,
	selectedCaseSessionDatum,
	sessionDataRef,
} from "../formLinkProjection";
import type { LookupWireNaming } from "../lookup/naming";
import type { FormNodeProjection } from "../xpath/formNodeProjection";
import type { WireTermBindings } from "../xpath/wire/fromExpression";
import type { AttachmentUrlTarget } from "./captureUrlNode";
import { formCasePropertyRead } from "./formCaseRead";
import {
	type FormExpressionEmission,
	formExpressionEmission,
} from "./formExpressions";

/** The entry projection the emitter reads datum ids and links through. */
const linkContexts = new WeakMap<
	BlueprintDoc,
	WeakMap<LookupWireNaming, FormLinkProjectionContext>
>();
export function linkContextOf(
	doc: BlueprintDoc,
	naming: LookupWireNaming,
): FormLinkProjectionContext {
	let byNaming = linkContexts.get(doc);
	if (byNaming === undefined) {
		byNaming = new WeakMap();
		linkContexts.set(doc, byNaming);
	}
	let context = byNaming.get(naming);
	if (context === undefined) {
		context = formLinkProjectionContext(doc, {
			entryMetadataOnly: true,
			attachmentTarget: null,
			lookupNaming: naming,
		});
		byNaming.set(naming, context);
	}
	return context;
}

/** A form's expression emission as the XForm builder builds it for the
 *  form's source: the form's case reads from its own case, the worker
 *  property slugs, the levels, the tables, the Search answers its forms
 *  read and the ids its entry prints datums under. */
export function formEmission(
	doc: BlueprintDoc,
	formUuid: Uuid,
	naming: LookupWireNaming,
	print: {
		readonly projection?: FormNodeProjection;
		readonly rewrites?: RewriteControl;
		readonly attachmentTarget?: AttachmentUrlTarget;
	} = {},
): {
	readonly emission: FormExpressionEmission;
	readonly bindings: WireTermBindings;
} {
	const form = doc.forms[formUuid];
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	if (form === undefined || moduleUuid === undefined)
		throw new Error(
			`The form ${formUuid} has no menu to print its expressions in. An expression needs a form with an owning menu.`,
		);
	const mod = doc.modules[moduleUuid];
	const links = linkContextOf(doc, naming);
	const own = selectedCaseSessionDatum(doc, links, moduleUuid, formUuid);
	const searchAnswers = searchAnswersOf(
		doc,
		moduleUuid,
		afterEmptySearchRegistrationFormOf(doc, moduleUuid) === formUuid
			? undefined
			: formUuid,
	);
	let datumId: WireTermBindings["datumId"];
	const bindings: WireTermBindings = {
		attachmentTarget: print.attachmentTarget,
		formCaseProperty: formCasePropertyRead({
			formType: form.type,
			caseTypeHops: caseTypeHopMap(doc, mod?.caseType),
			moduleCaseType: mod?.caseType,
			...(own !== undefined && own.maxSelectValue === undefined
				? { selectedCaseId: sessionDataRef(own.id) }
				: {}),
		}),
		userPropertySlugs: userPropertySlugsByUuid(doc),
		organizationLevels: doc.organizationLevels ?? NO_ENTRIES,
		lookup: { naming, instanceScope: "xform" },
		...(searchAnswers === undefined
			? {}
			: {
					searchInputInstanceId: searchAnswers.instanceId,
					searchAnswerInstances: searchAnswers.answers,
					searchResultInstances: searchAnswers.instances,
					searchResultInstance: searchAnswers.resultsInstanceId,
					searchInputNames: searchAnswers.names,
				}),
		datumId: (ref) => {
			datumId ??= entryDatumIdResolver(
				entryDatumIds(doc, links, moduleUuid, formUuid),
			);
			return datumId(ref);
		},
	};
	return {
		emission: formExpressionEmission(
			doc,
			formUuid,
			naming,
			bindings,
			doc,
			print,
		),
		bindings,
	};
}
