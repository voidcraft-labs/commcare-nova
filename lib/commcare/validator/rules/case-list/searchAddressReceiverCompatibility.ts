import {
	type Module,
	SEARCH_ADDRESS_RECEIVER_MESSAGES,
	searchAddressReceiverProblem,
	type Uuid,
} from "@/lib/domain";
import { validationError } from "../../errors";

export function searchAddressReceiverCompatibility(
	module: Module,
	moduleUuid: Uuid,
) {
	const inputs = module.caseListConfig?.searchInputs ?? [];
	return inputs.flatMap((input, index) => {
		const reason =
			input.kind === "address"
				? input.default !== undefined && input.savedDefault !== undefined
					? "duplicate-default"
					: undefined
				: searchAddressReceiverProblem(input, inputs);
		return reason === undefined
			? []
			: [
					validationError(
						"CASE_LIST_SEARCH_ADDRESS_FIELD",
						"module",
						reason === "duplicate-default"
							? "This address field already has a starting value. You can replace it with one calculation."
							: SEARCH_ADDRESS_RECEIVER_MESSAGES[reason],
						{ moduleUuid, moduleName: module.name },
						{
							reason,
							slot: `caseListConfig.searchInputs[${index}]`,
							inputName: input.name,
							inputUuid: input.uuid,
						},
					),
				];
	});
}
