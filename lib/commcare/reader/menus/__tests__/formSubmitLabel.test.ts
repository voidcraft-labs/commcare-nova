import { produce } from "immer";
import { expect, it } from "vitest";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { expandDoc } from "@/lib/commcare/expander";
import { resourcedDocument } from "@/lib/commcare/reader/languages";
import { applyMutations } from "@/lib/doc/mutations";
import {
	formSubmitWording,
	localizeTranslationUnit,
	makeTranslationUnitId,
	snapshotTranslationUnits,
} from "@/lib/domain";
import { formSubmissionConfirmation } from "@/lib/domain/formSubmissionConfirmation";
import { inSpanish, readMenusOf } from "./menuReading";

it.each([
	{ en: "Send visit", es: "" },
	{ es: "Enviar" },
	{ en: "Send visit", es: "Send visit" },
	{ en: "Send visit" },
	{ en: "", es: "" },
	{ es: "" },
])(
	"preserves each configured form button through a source change (%j)",
	async (held) => {
		const doc = inSpanish(
			buildDoc({
				modules: [
					{
						name: "Visits",
						forms: [
							{
								name: "Visit",
								type: "survey",
								fields: [f({ kind: "text", id: "note", label: "Note" })],
							},
						],
					},
				],
			}),
			new Map(),
		);
		const read = await readMenusOf(doc, (app) => {
			const form = app.modules[0]?.forms[0];
			if (!form) throw new Error("Missing visit form");
			form.submit_label = held;
		});
		expect(read.findings).toEqual([]);
		if (!read.doc) throw new Error("The visit form could not be read");
		const form = Object.values(read.doc.forms)[0];
		if (!form) throw new Error("The visit form disappeared");
		const unit = snapshotTranslationUnits(read.doc).get(
			makeTranslationUnitId("form", form.uuid, "submit-label"),
		);
		if (!unit) throw new Error("Missing button translation unit");
		expect(localizeTranslationUnit(read.doc, "spa", unit).effective).toBe(
			held.es ?? "Submit",
		);
		expect(formSubmitWording(read.doc, form.uuid, "spa")).toBe(
			held.es === "" ? (held.en ?? "Submit") : (held.es ?? "Submit"),
		);
		expect(expandDoc(read.doc).modules[0]?.forms[0]?.submit_label).toEqual(
			held,
		);
		const fromRead = resourcedDocument(read.doc, "spa");
		const fromSaved = produce(read.doc, (draft) => {
			applyMutations(draft, [
				{ kind: "rebaseSourceLanguage", from: "eng", to: "spa" },
			]);
		});
		for (const rebased of [fromRead, fromSaved]) {
			expect(rebased.localization?.sourceLanguage).toBe("spa");
			expect(rebased.forms[form.uuid].submitLabel?.text).toBe(held.es);
			for (const language of ["eng", "spa"] as const)
				expect(formSubmitWording(rebased, form.uuid, language)).toBe(
					formSubmitWording(read.doc, form.uuid, language),
				);
			expect(expandDoc(rebased).modules[0]?.forms[0]?.submit_label).toEqual(
				held,
			);
		}
	},
);

it.each<[Record<string, string>, string | undefined]>([
	[{ en: "**Sent.**", es: "" }, "**Sent.**"],
	[{ en: "Sent.", es: "Guardado." }, "Guardado."],
	[{ es: "Guardado.", fra: "Enregistré." }, "Guardado."],
	[{ en: "" }, undefined],
	// HQ shows a worker the text saved under their account language's code,
	// whatever that code is, so codes outside the app languages' grammar are
	// held as saved.
	[
		{ en: "Sent.", es: "Guardado.", EN: "Sent!", pt_BR: "Enviado.", hin2: "" },
		"Guardado.",
	],
])(
	"keeps sparse submission confirmations and resolves the account/default languages (%j)",
	async (held, expected) => {
		const doc = inSpanish(
			buildDoc({
				modules: [
					{
						name: "Visits",
						forms: [
							{
								name: "Visit",
								type: "survey",
								fields: [f({ kind: "text", id: "note", label: "Note" })],
							},
						],
					},
				],
			}),
			new Map(),
		);
		const read = await readMenusOf(doc, (app) => {
			const form = app.modules[0]?.forms[0];
			if (!form) throw new Error("Missing visit form");
			form.submit_notification_label = held;
		});
		expect(read.findings).toEqual([]);
		if (!read.doc) throw new Error("The visit form could not be read");
		const form = Object.values(read.doc.forms)[0];
		if (!form) throw new Error("The visit form disappeared");
		const formUuid = form.uuid;
		expect(formSubmissionConfirmation(read.doc, formUuid, "spa")).toBe(
			expected,
		);
		const fromRead = resourcedDocument(read.doc, "spa");
		const fromSaved = produce(read.doc, (draft) => {
			applyMutations(draft, [
				{ kind: "rebaseSourceLanguage", from: "eng", to: "spa" },
			]);
		});
		const afterRemovingTranslationLanguage = produce(read.doc, (draft) => {
			applyMutations(draft, [{ kind: "removeLanguage", code: "spa" }]);
		});
		const afterRestoringTranslationLanguage = produce(
			afterRemovingTranslationLanguage,
			(draft) => {
				applyMutations(draft, [
					{
						kind: "addLanguage",
						language: { language: "spa" },
						wireCode: "es",
					},
				]);
			},
		);
		expect(
			afterRestoringTranslationLanguage.forms[formUuid].submissionConfirmation
				?.otherAccountLanguages?.es,
		).toBeUndefined();
		expect(
			formSubmissionConfirmation(
				afterRestoringTranslationLanguage,
				formUuid,
				"spa",
			),
		).toBe(expected);
		for (const candidate of [
			read.doc,
			fromRead,
			fromSaved,
			afterRemovingTranslationLanguage,
			afterRestoringTranslationLanguage,
		]) {
			expect(formSubmissionConfirmation(candidate, formUuid, "eng")).toBe(
				held.en || undefined,
			);
			expect(
				expandDoc(candidate).modules[0]?.forms[0]?.submit_notification_label,
			).toEqual(held);
		}
	},
);

it("uses the last shared form's whole receipt for every entry with its submission identity", () => {
	const doc = buildDoc({
		modules: [
			{
				name: "Primary visits",
				forms: [{ name: "Visit", type: "survey", fields: [] }],
			},
			{
				name: "Outreach",
				forms: [{ name: "Outreach visit", type: "survey", fields: [] }],
			},
		],
	});
	const [primary, outreach] = doc.moduleOrder;
	const [source] = doc.formOrder[primary];
	const [shared] = doc.formOrder[outreach];
	const linked = editDoc(doc, (doc) => {
		doc.forms[source].submissionConfirmation = { text: "Visit recorded." };
		doc.forms[shared].shadowOf = { form: source, selections: [] };
	});
	expect(formSubmissionConfirmation(linked, source, "eng")).toBeUndefined();
	expect(formSubmissionConfirmation(linked, shared, "eng")).toBeUndefined();
	const confirmed = editDoc(linked, (doc) => {
		doc.forms[shared].submissionConfirmation = { text: "Outreach recorded." };
	});
	for (const form of [source, shared])
		expect(formSubmissionConfirmation(confirmed, form, "eng")).toBe(
			"Outreach recorded.",
		);
});
