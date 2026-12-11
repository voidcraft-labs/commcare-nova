import type { CaseOperation, Uuid } from "@/lib/domain";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import {
	type OperationSemantics,
	operationSemantics,
} from "../../authoring/operationSemantics";
import { formAnswerWrites } from "../../formAnswerWrites";
import type { ToolInvocationContext } from "../../workspace/types";
import type { ReadToolResult } from "../common";
import { resolveFormAddress } from "../shared/entityAddresses";
import {
	type CasePlacementRead,
	formCasePlacementReads,
	type OperationPath,
	operationAddressSchema,
	projectedCaseOperations,
	readOnlyOperationPaths,
} from "./shared";

export type GetCaseOperationsInput = {
	readonly moduleUuid: Uuid;
	readonly formUuid: Uuid;
};

export type GetCaseOperationsResult =
	| {
			readonly moduleUuid: Uuid;
			readonly formUuid: Uuid;
			/** The form's display name — the address is identity, so the
			 *  result carries the human handle rather than making the caller
			 *  hold a uuid and a name it never asked for. */
			readonly form: string;
			readonly sharedForm?: { readonly formUuid: Uuid; readonly name: string };
			/** Every case change in the order it runs, this form's own case
			 *  first, without the placement a published app holds: the read
			 *  states where each is kept in `placements` instead. */
			readonly operations: readonly CaseOperation[];
			/** Where CommCare HQ keeps each change, by operation uuid, marked
			 *  `placementKept` where a published app keeps it there. The
			 *  authoring projection puts each on its change. */
			readonly placements: Readonly<Record<Uuid, CasePlacementRead>>;
			/** The parts of each change, by operation uuid, that
			 *  `updateCaseOperation`'s input has no place for. The authoring
			 *  projection moves them from the change into its `readOnly`, so
			 *  the change itself is what an edit sends back. */
			readonly readOnly: Readonly<Record<Uuid, readonly OperationPath[]>>;
			/** Where HQ keeps this form's own close, when it has a block of its
			 *  own. */
			readonly ownClose?: CasePlacementRead;
			readonly answerWrites: ReturnType<typeof formAnswerWrites>;
			readonly operationSemantics: OperationSemantics;
	  }
	| { readonly error: string };

export const getCaseOperationsTool = {
	description:
		"Read a form's case changes with its own case listed first. Each change includes where CommCare HQ keeps it. A change's readOnly lists parts it keeps that updateCaseOperation leaves as they are. To edit a change, send it back without uuid, placement, placementKept and readOnly. In a form brought in from HQ, a fixed text write in Save to Case may run before Case Management saves the own case.",
	inputSchema: operationAddressSchema,
	async execute(
		input: GetCaseOperationsInput,
		ctx: ToolInvocationContext,
	): Promise<ReadToolResult<GetCaseOperationsResult>> {
		const doc = ctx.snapshot.doc;
		const address = resolveFormAddress(doc, input);
		if (!address.ok) {
			return { kind: "read", data: { error: address.error } };
		}
		const content = formContentUuid(doc, address.formUuid);
		const placements = formCasePlacementReads(doc, content);
		return {
			kind: "read",
			data: {
				moduleUuid: address.moduleUuid,
				formUuid: address.formUuid,
				form: address.form.name,
				...(address.form.shadowOf && {
					sharedForm: { formUuid: content, name: doc.forms[content].name },
				}),
				operations: projectedCaseOperations(doc, content).map(
					({ placement: _held, ...operation }) => operation as CaseOperation,
				),
				readOnly: Object.fromEntries(
					projectedCaseOperations(doc, content).flatMap((operation) => {
						const paths = readOnlyOperationPaths(operation);
						return paths.length === 0 ? [] : [[operation.uuid, paths]];
					}),
				),
				placements: placements.operations,
				...(placements.ownClose !== undefined && {
					ownClose: placements.ownClose,
				}),
				operationSemantics: operationSemantics(doc, address.formUuid),
				answerWrites: formAnswerWrites(
					doc,
					address.moduleUuid,
					address.formUuid,
				),
			},
		};
	},
};
