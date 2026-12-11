import { type ChildNode, isTag } from "domhandler";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { workerModuleOrder } from "@/lib/domain/moduleHierarchy";
import { uuidSchema } from "@/lib/domain/uuid";
import { compileSuiteNavigation } from "../../../compileParts";
import { el } from "../../../elementBuilders";
import { emissionPlan } from "../../../emissionPlan";
import { expandDoc } from "../../../expander";
import {
	caseListLookupDetails,
	caseListLookupScopes,
	lookupArgumentsReadSession,
	lookupSessionUnloaded,
} from "../../../hq/lookupArgumentSession";
import { readSuiteDetailSources } from "../../../hq/suiteDetailSources";
import type { LookupWireNaming } from "../../../lookup/naming";
import { serializeXml } from "../../../serializeXml";
import { rethrowWorkStop } from "../../../workMeter";
import { type ValidationError, validationError } from "../../errors";

/** A domain no legacy lookup rule applies to: Nova's own build evaluates
 *  every argument it writes. */
const BUILD_DOMAIN = "nova-lookup-validation";

/** What Nova's own build says of one list's lookup: `unloaded` where a value
 *  it sends reads the worker's session and no route into the list loads it,
 *  `unbuildable` where the build stopped on the document, and `admitted`
 *  otherwise. */
export type LookupSessionVerdict =
	| { readonly kind: "admitted" }
	| { readonly kind: "unloaded" }
	| { readonly kind: "unbuildable"; readonly error: Error };

/**
 * An Android case list lookup whose evaluated value reads the worker's
 * session on a list no route into which loads it: CommCare HQ's build
 * declares no session for a lookup value, and Android then stops opening the
 * list (`hq/lookupArgumentSession.ts`). The same question the reader asks of
 * HQ's built suite, asked of the suite Nova's own build gives for each
 * installation profile, so the gate and a bring-in refuse the same lists.
 */
export function validateCaseListDeviceLookupSession(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	naming: () => LookupWireNaming,
): ValidationError[] {
	// A document Nova cannot build has its own findings.
	if (caseListLookupSessionVerdict(doc, moduleUuid, naming).kind !== "unloaded")
		return [];
	return [
		validationError(
			"CASE_LIST_DEVICE_LOOKUP_INVALID",
			"module",
			"Android can't open this list: a value the lookup sends reads the worker's details, and nothing else on the list loads them.",
			{ moduleUuid, moduleName: doc.modules[moduleUuid]?.name },
			{ reason: "session-unloaded" },
		),
	];
}

/** The verdict the gate rule acts on, with a build that stops told apart from
 *  a list that loads the session, for a scan of saved apps. */
export function caseListLookupSessionVerdict(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	naming: () => LookupWireNaming,
): LookupSessionVerdict {
	const mod = doc.modules[moduleUuid];
	const lookup = mod?.caseListConfig?.deviceLookup;
	// Only a calculated value or a worker's detail can read the session.
	if (
		lookup === undefined ||
		!lookup.extras.some(
			(extra) =>
				"formula" in extra ||
				("expression" in extra && extra.expression.kind === "term"),
		)
	)
		return { kind: "admitted" };
	let unloaded = false;
	try {
		const index = workerModuleOrder(emissionPlan(doc).doc).indexOf(moduleUuid);
		const scopes = caseListLookupScopes(index);
		const reads = new Map(
			scopes.map((scope) => [scope, new Set(["commcaresession"])]),
		);
		const profiles = Object.keys(
			doc.appSettings.installationProfiles ?? {},
		).map((id) => uuidSchema.parse(id));
		for (const installationProfileUuid of [undefined, ...profiles]) {
			const options = {
				runtimeTarget: {
					server: "production",
					appId: doc.appId,
					domain: BUILD_DOMAIN,
				} as const,
				lookupNaming: naming(),
				installationProfileUuid,
				entryMetadataOnly: true as const,
			};
			const app = expandDoc(doc, options);
			const short = (
				app.modules[index] as
					| { case_details?: { short?: { lookup_extras?: unknown } } }
					| undefined
			)?.case_details?.short;
			if (!lookupArgumentsReadSession(short?.lookup_extras, BUILD_DOMAIN))
				return { kind: "admitted" };
			// The navigation carries every route into the list; each list a
			// route asks for stands in as its detail, which the reading of
			// routes keys them by.
			const navigation = compileSuiteNavigation(app, doc, options);
			const asked = new Set<string>();
			const walk = (nodes: readonly ChildNode[]) => {
				for (const node of nodes) {
					if (!isTag(node)) continue;
					const detail = node.attribs["detail-select"];
					if (detail !== undefined) asked.add(detail);
					walk(node.children);
				}
			};
			walk(navigation);
			const details = caseListLookupDetails(index).flatMap((id) =>
				asked.has(id) ? [el("detail", { id })] : [],
			);
			const sources = readSuiteDetailSources(
				serializeXml(el("suite", {}, [...details, ...navigation])),
				reads,
				undefined,
				true,
			);
			if (lookupSessionUnloaded(sources, index)) {
				unloaded = true;
				break;
			}
		}
	} catch (error) {
		rethrowWorkStop(error);
		if (!(error instanceof Error)) throw error;
		return { kind: "unbuildable", error };
	}
	return { kind: unloaded ? "unloaded" : "admitted" };
}
