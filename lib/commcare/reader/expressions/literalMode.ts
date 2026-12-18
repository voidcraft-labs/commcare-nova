import type { ExpressionContext } from "@/lib/domain/expression/context";
import { CASE_LOADING_FORM_TYPES } from "@/lib/domain/forms";
import type { WireMode } from "../../xpath/wire/tree";

/** The mode the slot prints in, from its context: a validation condition,
 *  another XForm attribute, or an HQ JSON slot under its interpolation. */
export function literalMode(context: ExpressionContext): WireMode {
	const slot = context.slot;
	if (slot.entity === "field")
		return { target: "xform", constraint: slot.slot === "validate" };
	if (slot.entity === "form") {
		if (slot.slot === "form_display_condition")
			return {
				target: "hq-json",
				interpolation:
					context.form !== undefined &&
					CASE_LOADING_FORM_TYPES.has(context.form.type)
						? "case"
						: "no-case",
			};
		if (
			slot.slot === "form_badge" ||
			slot.slot === "form_link_condition" ||
			slot.slot === "form_link_datum_xpath"
		)
			return { target: "hq-json", interpolation: "none" };
		return { target: "xform", constraint: false };
	}
	switch (slot.slot) {
		case "module_display_condition":
		case "search_input_required_when":
		case "case_detail_tab_filter":
			return { target: "hq-json", interpolation: "no-case" };
		case "case_list_filter":
			return { target: "hq-json", interpolation: "case" };
		case "search_input_validation_rule":
			return { target: "hq-json", interpolation: "no-dots" };
		default:
			return { target: "hq-json", interpolation: "none" };
	}
}
