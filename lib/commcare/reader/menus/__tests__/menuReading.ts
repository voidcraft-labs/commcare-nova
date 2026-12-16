/**
 * A document read back through every stage of the reader: Nova's emission
 * of the document, on CommCare HQ's own app shell, as HQ's source view serves
 * it, read by `readHqApp`. A test may change the emitted JSON first, at the
 * key HQ's page or model writes, as HQ would store it.
 */
import { produce } from "immer";
import {
	type BlueprintDoc,
	type TranslationEntry,
	type TranslationUnitId,
	translationUnitsById,
} from "@/lib/domain";
import type { Finding } from "@/lib/publish/hqFindings";
import { localAppStringTable } from "../../../appStrings";
import { expandDoc } from "../../../expander";
import {
	readContext,
	readerInput,
	retainedSourceBody,
	sourceFromBody,
} from "../../__tests__/readerInput";
import type { ReadContext } from "../../context";
import { heldAppOf } from "../../held";
import { readHqApp, STAGES } from "../../index";
import type { ReadOutcome } from "../../types";

export type JsonObject = Record<string, unknown>;
export type AppJson = JsonObject & {
	modules: Array<JsonObject & { forms: JsonObject[] }>;
};

export interface MenuReading {
	readonly outcome: ReadOutcome;
	/** The read document, where the reading holds no finding. */
	readonly doc: BlueprintDoc | undefined;
	readonly findings: readonly Finding[];
	/** The source as the test stored it. */
	readonly app: AppJson;
}

/** `doc` emitted, `edit` applied to the stored JSON, and read back: as a
 *  re-read of `doc` where Nova holds it, or as a first reading of the app
 *  (`reading: "first"`), which is told nothing it held. */
export async function readMenusOf(
	doc: BlueprintDoc,
	edit: (app: AppJson) => void = () => {},
	caseListActionsApplied = true,
	reading: "held" | "first" = "held",
): Promise<MenuReading> {
	const emitted = expandDoc(doc);
	const app = JSON.parse(
		JSON.stringify({
			...retainedSourceBody("shell/app-source"),
			langs: emitted.langs,
			modules: emitted.modules,
			_attachments: emitted._attachments,
		}),
	) as AppJson;
	edit(app);
	const input = readerInput(await sourceFromBody(app));
	// A read-back of a document Nova holds is told all it holds that no export
	// carries, where it runs among it, as production's re-reads are.
	const outcome = readHqApp({
		...input,
		caseListActionsApplied,
		appStrings: (read) => localAppStringTable(read, []),
		recordDialect: () => undefined,
		...(reading === "held" && { held: heldAppOf(doc) }),
	});
	return {
		outcome,
		doc: outcome.kind === "read" ? outcome.draft.doc : undefined,
		findings: outcome.kind === "account" ? outcome.findings : [],
		app,
	};
}

/** The codes of a reading's findings, `unrecognized` with its surface key. */
export function codesOf(reading: MenuReading): string[] {
	return reading.findings.map((finding) =>
		finding.code === "unrecognized"
			? `unrecognized:${(finding.detail as { name?: string }).name ?? ""}`
			: finding.code,
	);
}

/** The read document of a reading that holds one. */
export function readDoc(
	reading: Pick<MenuReading, "doc" | "findings">,
): BlueprintDoc {
	if (reading.doc === undefined)
		throw new Error(
			`The reading holds no document: ${JSON.stringify(reading.findings)}`,
		);
	return reading.doc;
}

/** The read document's module of `name`. */
export function moduleNamed(doc: BlueprintDoc, name: string) {
	const module = Object.values(doc.modules).find((one) => one.name === name);
	if (module === undefined)
		throw new Error(`The read document holds no menu named ${name}.`);
	return module;
}

/** The read document's form of `name`. */
export function formNamed(doc: BlueprintDoc, name: string) {
	const form = Object.values(doc.forms).find((one) => one.name === name);
	if (form === undefined)
		throw new Error(`The read document holds no form named ${name}.`);
	return form;
}

/** `doc` emitted, `edit` applied, and the reader's stages run on it up to `count`, or all. */
export async function stagesOver(
	doc: BlueprintDoc,
	edit: (app: AppJson) => void,
	count = STAGES.length,
): Promise<ReadContext> {
	const emitted = expandDoc(doc);
	const app = JSON.parse(
		JSON.stringify({
			...retainedSourceBody("shell/app-source"),
			langs: emitted.langs,
			modules: emitted.modules,
			_attachments: emitted._attachments,
		}),
	) as AppJson;
	edit(app);
	const ctx = readContext({
		...readerInput(await sourceFromBody(app)),
		caseListActionsApplied: true,
		recordDialect: () => undefined,
	});
	for (const stage of STAGES.slice(0, count)) stage(ctx);
	return ctx;
}

/** `doc` with a second language, Spanish, and the given texts translated into it. */
export function inSpanish(
	doc: BlueprintDoc,
	texts: ReadonlyMap<TranslationUnitId, string>,
): BlueprintDoc {
	const units = translationUnitsById(doc);
	const entries: Record<TranslationUnitId, TranslationEntry> = {};
	for (const [unitId, value] of texts) {
		const unit = units.get(unitId);
		if (unit === undefined) throw new Error(`The document has no ${unitId}.`);
		entries[unitId] = {
			value,
			sourceFingerprint: unit.sourceFingerprint,
			origin: "human",
			review: "reviewed",
			translatedFrom: "eng",
		};
	}
	return produce(doc, (draft) => {
		draft.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			translations: { spa: entries },
		};
	});
}
