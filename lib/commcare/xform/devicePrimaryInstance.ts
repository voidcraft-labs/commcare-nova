import type { Element } from "domhandler";
import { isTag, isText } from "domhandler";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { capturesDeviceLocation } from "@/lib/domain/locationCapture";
import { afterEmptySearchRegistrationFormOf } from "@/lib/domain/menuForms";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { type FormCaseWirePlan, planFormCaseWire } from "../casePlacementPlan";
import { searchAnswersOf } from "../emissionPlan";
import {
	entryDatumIdResolver,
	entryDatumIds,
	entrySessionDatums,
	moduleCaseTypeForActions,
	selectedCaseSessionDatum,
	sessionDataRef,
} from "../formLinkProjection";
import type { LookupWireNaming } from "../lookup/naming";
import type { SessionDatum } from "../session";
import { derivedFormXmlns } from "../wireIdentity";
import { splitName } from "../xmlNamespaces";
import { addAdvancedCaseBlocksTo } from "./advancedCaseBlocks";
import { buildXForm } from "./builder";
import type { AttachmentUrlTarget } from "./captureUrlNode";
import { addCaseBlocksTo } from "./caseBlocks";
import { linkContextOf } from "./documentFormEmission";
import { findDataElement, findModelElement, parseXForm } from "./domSplice";
import { addMetaBlockTo } from "./metaBlock";

export interface DevicePrimaryNode {
	readonly name: string;
	readonly attributes: Readonly<Record<string, string>>;
	readonly repeat: boolean;
	readonly children: readonly DevicePrimaryNode[];
	readonly initialText: string;
}

export interface DevicePrimaryInstance {
	readonly root: DevicePrimaryNode;
	readonly binds: ReadonlyMap<string, Readonly<Record<string, string>>>;
	readonly setvalues: readonly Readonly<Record<string, string>>[];
}

/** The last datum of the tag wins when a form receives copied parent datums
 * before its own. This is the mapping HQ's build uses for the advanced loads. */
export function advancedLoadDatumIds(
	plan: FormCaseWirePlan,
	entryDatums: readonly SessionDatum[],
): ReadonlyMap<string, string> {
	const ids = new Map<string, string>();
	if (plan.kind !== "advanced") return ids;
	for (const load of plan.loads) {
		const datum = entryDatums.findLast((d) => d.advancedLoadTag === load.tag);
		if (datum !== undefined) ids.set(load.tag, datum.id);
	}
	return ids;
}

/** The primary instance and its rules come from the same builders as the
 * installed app, including the case changes and metadata HQ adds at build. */
export function devicePrimaryInstance(
	doc: BlueprintDoc,
	formUuid: Uuid,
	naming: LookupWireNaming,
	attachmentTarget?: AttachmentUrlTarget,
): DevicePrimaryInstance {
	const form = doc.forms[formUuid];
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	if (form === undefined || moduleUuid === undefined)
		throw new Error(`Form ${formUuid} has no owning menu.`);
	const module = doc.modules[moduleUuid];
	const links = linkContextOf(doc, naming);
	const datums = entryDatumIds(doc, links, moduleUuid, formUuid);
	const selected = selectedCaseSessionDatum(doc, links, moduleUuid, formUuid);
	const selectedRef =
		selected?.maxSelectValue === undefined && selected !== undefined
			? sessionDataRef(selected.id)
			: undefined;
	const search = searchAnswersOf(
		doc,
		moduleUuid,
		afterEmptySearchRegistrationFormOf(doc, moduleUuid) === formUuid
			? undefined
			: formUuid,
	);
	const parsed = parseXForm(
		buildXForm(doc, formUuid, {
			xmlns: derivedFormXmlns(formUuid),
			moduleCaseType: module?.caseType,
			selectedCaseIdRef: selectedRef,
			selectedCasesInstanceId:
				selected?.maxSelectValue !== undefined ? selected.id : undefined,
			searchAnswers: search,
			datumId: entryDatumIdResolver(datums),
			lookupNaming: naming,
			attachmentTarget,
		}),
	);
	const plan = planFormCaseWire(doc, formUuid, { attachmentTarget });
	if (plan.kind === "advanced") {
		addAdvancedCaseBlocksTo(parsed, plan, {
			caseSharing: doc.appSettings.caseSharing,
			loadDatumIds: advancedLoadDatumIds(
				plan,
				entrySessionDatums(doc, links, moduleUuid, formUuid),
			),
		});
	} else {
		addCaseBlocksTo(
			parsed,
			plan.actions,
			moduleCaseTypeForActions(doc, moduleUuid) || undefined,
			selectedRef,
			selected?.maxSelectValue === undefined,
			doc.appSettings.caseSharing,
		);
	}
	addMetaBlockTo(parsed, {
		captureLocation: capturesDeviceLocation(doc, form),
	});
	const data = findDataElement(parsed, "devicePrimaryInstance");
	const model = findModelElement(parsed, "devicePrimaryInstance");
	const binds = new Map<string, Readonly<Record<string, string>>>();
	const setvalues: Readonly<Record<string, string>>[] = [];
	for (const node of model.children) {
		if (!isTag(node)) continue;
		if (node.name === "bind" && node.attribs.nodeset) {
			const path = node.attribs.nodeset;
			binds.set(path, { ...binds.get(path), ...node.attribs });
		} else if (node.name === "setvalue") setvalues.push(node.attribs);
	}
	return { root: primaryNode(data), binds, setvalues };
}

function primaryNode(element: Element): DevicePrimaryNode {
	return {
		name: splitName(element.name).local,
		attributes: Object.fromEntries(
			Object.entries(element.attribs).filter(
				([name]) =>
					name !== "xmlns" &&
					name !== "jr:template" &&
					!name.startsWith("xmlns:") &&
					!name.startsWith("vellum:"),
			),
		),
		repeat: Object.hasOwn(element.attribs, "jr:template"),
		children: element.children.filter(isTag).map(primaryNode),
		initialText: element.children
			.filter(isText)
			.map((node) => node.data)
			.join(""),
	};
}
