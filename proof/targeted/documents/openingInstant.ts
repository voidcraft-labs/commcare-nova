/**
 * An older save of a Hidden Value's clock to Date opened. The original
 * write has no reserved-name mark. A separate update already has a Save
 * to Case block. For the form's own case, Nova must choose that placement
 * itself. Both keep the full timestamp through a question label edit.
 * HQ's handling of that instant and the device's first read after sync
 * are exercised in proof/editors/test_case_date_writers.py.
 */

import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { plainColumn, proseText } from "@/lib/domain";
import { formField, now, term } from "@/lib/domain/expression";
import { caseListOf, targetedDocument, targetedUuid } from "../build";
import { restoreXml } from "../restore";

export function openingInstant() {
	return openingInstantDocument("additional");
}

export function ownOpeningInstant() {
	return openingInstantDocument("own");
}

function openingInstantDocument(route: "additional" | "own") {
	const own = route === "own";
	const id = own ? "targeted-own-opening-instant" : "targeted-opening-instant";
	const block = own ? "patient" : "review";
	const uuid = (name: string) => targetedUuid(id, name);
	const patient = "targeted-patient";
	const form = uuid("review-patient");
	const phone = uuid("phone");
	const stamp = uuid("stamp");
	const doc = buildDoc(
		{
			appId: id,
			appName: "Patient visits",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "phone", label: proseText("Phone"), data_type: "text" },
					],
				},
			],
			modules: [
				{
					uuid: uuid("patients"),
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListOf([
						plainColumn(uuid("phone-column"), "phone", "Phone"),
					]),
					forms: [
						{
							uuid: form,
							name: "Review patient",
							type: "followup",
							fields: [
								f({
									uuid: phone,
									kind: "text",
									id: "contact_number",
									label: proseText("Phone"),
								}),
								f({
									uuid: uuid("time"),
									kind: "time",
									id: "time",
									label: proseText("Time"),
								}),
								f({
									uuid: stamp,
									kind: "hidden",
									id: "stamp",
									answerType: "datetime",
									calculate: now(),
								}),
							],
						},
					],
				},
			],
		},
		(built) => {
			const contact = { property: "phone", value: term(formField(phone)) };
			const opened = { property: "date_opened", value: term(formField(stamp)) };
			built.forms[form].caseOperations = [
				{
					uuid: uuid("own"),
					id: "patient",
					action: "own",
					writes: own ? [contact, opened] : [contact],
				},
			];
			if (!own) {
				built.forms[form].caseOperations.push({
					uuid: uuid("review"),
					id: "review",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "review"],
					},
					writes: [opened],
				});
			}
		},
	);
	const edit = editDoc(doc, (draft) => {
		const question = draft.fields[phone];
		if (question.kind !== "text")
			throw new Error("The phone number is a text question.");
		question.label = proseText("Current phone");
	});
	return targetedDocument({
		id,
		rows: [
			own
				? "an opening timestamp saved with a follow-up's own case in Save to Case"
				: "a saved unmarked opening timestamp after a later question edit",
		],
		doc,
		edit,
		files: {
			"restore.xml": restoreXml({
				cases: [
					{
						id: patient,
						type: "patient",
						name: "Patient",
						properties: { phone: "100" },
					},
				],
			}),
		},
		expected: {
			intent: (["local", "A", "B"] as const).map((source) => ({
				id: `${own ? "own-" : ""}opening-instant-${source.toLowerCase()}`,
				export: source,
				form,
				restore: "restore.xml",
				request: {
					session: { command: "m0-f0", data: { case_id: patient } },
					clock: "2025-04-05T23:24:47.125Z",
					expressions: [
						`/data/nova_operations/${block}/case/update/date_opened`,
					],
				},
				expect: [
					// Core marks the fixed clock's date even inside the stored instant.
					{
						pointer: "/values/0/value",
						value: "@clock:todayT23:24:47.125000Z",
					},
				],
			})),
		},
	});
}
