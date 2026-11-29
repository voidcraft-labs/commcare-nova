import { expect, it } from "vitest";
import { exportedBody } from "../../__tests__/novaExport";
import { linkedExamples, readLinkedExample } from "./linkedRecordExamples";

it.each(linkedExamples)(
	"imports and re-emits %s",
	async (id, menu, form, identifier, property, path) => {
		const doc = await readLinkedExample(id, "linked-example");
		const moduleUuid = doc.moduleOrder[menu];
		const formUuid = doc.formOrder[moduleUuid][form];
		expect(
			doc.forms[formUuid].caseOperations?.flatMap((op) => op.writes ?? []),
		).toContainEqual(
			expect.objectContaining({
				property,
				fromLinkedRecord: true,
				via: [{ identifier }],
			}),
		);
		const emitted = exportedBody(doc);
		const modules = emitted.modules as {
			forms: {
				actions: {
					load_update_cases?: { case_properties: Record<string, unknown> }[];
					update_case?: { update: Record<string, unknown> };
				};
			}[];
		}[];
		const actions = modules[menu].forms[form].actions;
		const updates = id.startsWith("hq-advanced/")
			? actions.load_update_cases?.[0].case_properties
			: actions.update_case?.update;
		expect(updates?.[`${identifier}/${property}`]).toMatchObject({
			question_path: path,
			update_mode: "always",
		});
	},
);
