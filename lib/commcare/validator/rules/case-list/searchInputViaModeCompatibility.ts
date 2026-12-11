/**
 * Rule: reject simple-arm `(mode, via, name vs property)`
 * combinations that no CCHQ wire shape can carry faithfully.
 *
 * `range` mode requires self-walk AND `name === property`.
 *     CCHQ's `daterange` widget serializes one encoded
 *     `__range__<start>__<end>` answer, and CCHQ's special runtime matcher
 *     applies that pair to the current-case property named by the prompt key
 *     (the prompt key IS the property name on the wire). Two shapes break
 *     that:
 *
 *       - **Non-self via** — the single `<prompt key="X">` element
 *         binds one runtime value and carries no relation-walk
 *         metadata; the encoded pair's matcher has no equivalent wire form
 *         on a related case.
 *
 *       - **`name !== property`** — the auto-match queries the case
 *         property named by `name`, not the authored target
 *         `property`, and the `_xpath_query` route has no range arm
 *         (`match` only carries text-mode arms; the `between`
 *         predicate would need two synthetic per-bound input refs
 *         the wire layer doesn't synthesize for `range`).
 *
 * Modes that ride cleanly on the wire — `exact` (bare prompt for
 * self-walk; predicate in `_xpath_query` for cross-walk) and
 * `fuzzy` / `starts-with` / `phonetic` / `fuzzy-date` (always
 * predicate in `_xpath_query`, regardless of via) — pass through
 * without firing the rule. The wire-emission pipeline in
 * `lib/commcare/suite/case-search/simpleArmDerivation.ts` routes
 * those modes accordingly.
 *
 * Advanced-arm inputs already author the predicate by hand and run
 * through their own type checker; the rule short-circuits on them.
 * Short-circuits cleanly on absent `caseListConfig` or empty
 * `searchInputs`.
 */

import {
	type BlueprintDoc,
	effectiveSimpleSearchModeKind,
	hiddenSearchFieldBlankPickers,
	type Module,
	multiSelectSearchInputRefusal,
	OWNER_BLANK_REFUSAL,
	projectParameterBlankRefusal,
	type SearchInputDef,
	type SimpleSearchInputDef,
	searchForBlankRefusal,
	type Uuid,
} from "@/lib/domain";
import { takesMultipleSearchChoices } from "@/lib/domain/modules";
import { type ValidationError, validationError } from "../../errors";

export function searchInputViaModeCompatibility(
	mod: Module,
	moduleUuid: Uuid,
	_doc: BlueprintDoc,
): ValidationError[] {
	const inputs = mod.caseListConfig?.searchInputs ?? [];
	if (inputs.length === 0) return [];

	const errors: ValidationError[] = [];
	for (let i = 0; i < inputs.length; i++) {
		const input = inputs[i];
		// A project search's field sends its answer under its own name, so only
		// the owner's search for blank is refused there.
		if (input.kind === "parameter" && input.allowBlank === true) {
			const reason = projectParameterBlankRefusal(input, inputs);
			if (reason !== undefined)
				errors.push(searchForBlankError(mod, moduleUuid, inputs, i, reason));
		}
		if (input.kind !== "simple") continue;
		// Resolve the effective mode kind, applying the same default
		// the runtime preview applies. The `date-range` type's default
		// resolves to `range`, which trips the cross-walk rejection;
		// gate by the resolved mode kind, not just the authored `mode`
		// slot.
		const modeKind = effectiveSimpleSearchModeKind(input);

		// `range` rejects on two shapes: a non-self via (the two-value
		// wire form can't ride on a single prompt binding when the
		// property lives on a related case) and `name !== property` on
		// any via (CCHQ's auto-match keys on the prompt key, not the
		// authored target; the `_xpath_query` route has no range arm
		// to fall back to). Self-walk + `name === property` is the
		// only `range` shape the bare prompt slot carries faithfully.
		const via = input.via;
		const viaIsCrossWalk = via !== undefined && via.kind !== "self";
		const nameDiverges = input.name !== input.property;
		// Searching for blank sends a blank value beside the answer under the
		// prompt's own key, which only CommCare HQ's match of that key reads
		// as "the property is blank". `searchForBlankRefusal` is the one home of
		// which shapes ride the bare prompt that match runs on.
		const blankRefusal =
			input.allowBlank === true
				? searchForBlankRefusal(input, inputs)
				: undefined;
		if (blankRefusal !== undefined)
			errors.push(
				searchForBlankError(mod, moduleUuid, inputs, i, blankRefusal),
			);
		// HQ splits a joined choice answer on the bare-prompt route, including a
		// physical parent path. An authored XPath condition sees one string.
		const multiSelectRefusal = takesMultipleSearchChoices(input.type)
			? multiSelectSearchInputRefusal(input)
			: undefined;
		if (multiSelectRefusal !== undefined) {
			errors.push(
				validationError(
					"CASE_LIST_MULTI_SELECT_INPUT_NEEDS_DIRECT_MATCH",
					"module",
					`Search input "${input.label || input.name}" (input #${i + 1}, name "${input.name}") on module "${mod.name}" lets workers pick several values. ${multiSelectRefusal}`,
					{ moduleUuid, moduleName: mod.name },
					{
						slot: `caseListConfig.searchInputs[${i}]`,
						inputName: input.name,
						inputUuid: input.uuid,
						viaKind: via?.kind ?? "absent",
						nameDiverges: nameDiverges ? "true" : "false",
						reason: multiSelectRefusal,
					},
				),
			);
			continue;
		}
		if (modeKind === "range" && (viaIsCrossWalk || nameDiverges)) {
			errors.push(
				validationError(
					"CASE_LIST_SIMPLE_INPUT_VIA_INCOMPATIBLE_MODE",
					"module",
					buildRangeRejectionMessage({
						mod,
						input,
						index: i,
						viaIsCrossWalk,
						nameDiverges,
						via,
					}),
					{ moduleUuid, moduleName: mod.name },
					{
						slot: `caseListConfig.searchInputs[${i}]`,
						inputName: input.name,
						inputUuid: input.uuid,
						modeKind,
						viaKind: via?.kind ?? "absent",
						nameDiverges: nameDiverges ? "true" : "false",
					},
				),
			);
		}
	}
	return errors;
}

/**
 * The finding for a Search field that lets workers search for blank where the
 * blank can't ride (`searchForBlankRefusal`, `projectParameterBlankRefusal`).
 * A hidden field searches for blank only because a shown address picker's box
 * ticks it (`hiddenSearchFieldBlankPickers`), so its finding names that box,
 * the true cause, and the detail `blankPicker` carries the picker's label.
 */
function searchForBlankError(
	mod: Module,
	moduleUuid: Uuid,
	inputs: readonly SearchInputDef[],
	index: number,
	reason: string,
): ValidationError {
	const input = inputs[index];
	if (input.kind !== "simple" && input.kind !== "parameter")
		throw new Error(
			"Only a simple or project search field searches for blank.",
		);
	const picker =
		input.hidden === true
			? hiddenSearchFieldBlankPickers(input, inputs)[0]
			: undefined;
	const pickerLabel =
		picker === undefined ? undefined : picker.label || picker.name;
	const owner = reason === OWNER_BLANK_REFUSAL;
	const descriptor = `Search input "${input.label || input.name}" (input #${index + 1}, name "${input.name}") on module "${mod.name}"`;
	const lowered = `${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
	const message =
		pickerLabel !== undefined
			? `${descriptor} is hidden and lets workers search for blank, and in Web Apps the blank checkbox of address field "${pickerLabel}" ticks it once its choices refresh, but ${lowered} Turn off \`allowBlank\` on this field, or turn off \`allowBlank\` on address field "${pickerLabel}" or hide that field.`
			: owner
				? `${descriptor} lets workers search for blank, but ${lowered} Turn off \`allowBlank\` on this field.`
				: `${descriptor} lets workers search for blank, but ${lowered} The blank rides beside the answer under the prompt's own key, and only CommCare HQ's match of that key against the property it names reads it as "the property is blank"; a field matched through \`_xpath_query\` reads the blank as part of its answer and finds nothing. Turn off \`allowBlank\`, or make the field search its own property by its own name with exact matching or a date range.`;
	return validationError(
		"CASE_LIST_SEARCH_FOR_BLANK_NEEDS_OWN_PROPERTY",
		"module",
		message,
		{ moduleUuid, moduleName: mod.name },
		{
			slot: `caseListConfig.searchInputs[${index}].allowBlank`,
			inputName: input.name,
			inputUuid: input.uuid,
			reason,
			...(pickerLabel !== undefined && { blankPicker: pickerLabel }),
			...(owner && { ownerFilter: "true" }),
		},
	);
}

/**
 * Compose the per-rejection message body for `range`-mode rejections.
 * Two `(viaIsCrossWalk, nameDiverges)` flag combinations produce
 * three message shapes:
 *
 *   - Cross-walk via only — daterange's two-bound semantic has no
 *     wire form on a related case.
 *   - `name !== property` only — CCHQ's auto-match keys on the
 *     prompt key, so the typed range queries the wrong case property.
 *   - Both — list both reasons.
 *
 * Every arm threads the same three-part Elm-voice shape: what was
 * tried + went wrong, the expected condition, what to look at to
 * resolve the issue.
 */
function buildRangeRejectionMessage(args: {
	readonly mod: Module;
	readonly input: SimpleSearchInputDef;
	readonly index: number;
	readonly viaIsCrossWalk: boolean;
	readonly nameDiverges: boolean;
	readonly via: SimpleSearchInputDef["via"];
}): string {
	const { mod, input, index, viaIsCrossWalk, nameDiverges, via } = args;
	const inputLabel = input.label || input.name;
	const moduleName = mod.name;
	const inputDescriptor = `Search input "${inputLabel}" (input #${index + 1}, name "${input.name}") on module "${moduleName}"`;
	const fixHints = `Either drop the input back to a single \`range\`-compatible shape (current-case property with \`name\` matching \`property\`), pick a single-value mode like \`exact\` or \`fuzzy-date\`, or convert the input to the advanced arm so the predicate is fully authored.`;

	// `viaIsCrossWalk` already guarantees `via.kind !== "self"`. The
	// guard here narrows the type for `relationDirectionLabel`'s
	// exhaustive switch over the cross-walk kinds (`ancestor`,
	// `subcase`, `any-relation`).
	if (viaIsCrossWalk && via !== undefined && via.kind !== "self") {
		const directionLabel = relationDirectionLabel(via.kind);
		if (nameDiverges) {
			return `${inputDescriptor} uses the \`range\` mode, walks ${directionLabel}, AND names the prompt "${input.name}" against a different case property "${input.property}". CCHQ's \`daterange\` widget stores one encoded start/end answer, and CCHQ's special runtime matcher applies that pair to the current-case property named by the prompt key; neither half works here, the prompt carries no relation walk, and the prompt key doesn't name the targeted property. ${fixHints}`;
		}
		return `${inputDescriptor} walks ${directionLabel} but uses the \`range\` mode. CCHQ's \`daterange\` widget stores one encoded start/end answer, and its special matcher can apply that pair only to the current-case property named by the prompt key; a \`<prompt>\` carries no relation-walk metadata. ${fixHints}`;
	}
	return `${inputDescriptor} uses the \`range\` mode and names the prompt "${input.name}" against a different case property "${input.property}". CCHQ's runtime auto-matches the typed range against the case property named by the prompt key (the prompt key IS the property name on the wire), and the simple-arm \`_xpath_query\` route has no range arm to fall back to. Rename the prompt to match its targeted property (so the prompt key and the property name agree), pick a single-value mode the explicit-predicate route covers (\`exact\` / \`fuzzy-date\`), or convert the input to the advanced arm so the predicate is fully authored.`;
}

/**
 * Resolve the effective mode kind from a simple-arm input, applying
 * the same default the runtime preview and the wire-emission
 * simple-arm derivation apply. All three surfaces consume the
 * canonical `DEFAULT_SEARCH_MODE_KIND` table at `lib/domain/modules.ts`.
 */
function relationDirectionLabel(
	viaKind: "ancestor" | "subcase" | "any-relation",
): string {
	switch (viaKind) {
		case "ancestor":
			return "up to an ancestor case";
		case "subcase":
			return "down to a child case";
		case "any-relation":
			return "across a related case";
		default: {
			const _exhaustive: never = viaKind;
			throw new Error(
				`searchInputViaModeCompatibility: unhandled via kind ${String(_exhaustive)}`,
			);
		}
	}
}
