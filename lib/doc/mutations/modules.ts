import { current, type Draft, isDraft } from "immer";
import {
	moveMembers,
	spliceAfter,
	spliceEntryAfter,
	withoutEntry,
} from "@/lib/doc/mutations/sequence";
import type { BlueprintDocShape, Mutation } from "@/lib/doc/types";
import { registerFilesAfterChange } from "@/lib/doc/unusedRegisterFiles";
import {
	type CaseListConfig,
	caseSearchConfigAfterFinalInputRemoval,
	caseSearchConfigHasAuthoredSettings,
	defaultPostSubmitOf,
	effectivePostSubmit,
	emptyCaseListConfig,
	type FirstMenuCaseRead,
	firstMenuCaseRead,
	isOwnerOnlyCaseSearchConfig,
	type Module,
	normalizeSharedSearchHeadingKeys,
	type OtherwiseDestination,
	otherwiseDestinationsOffered,
	type PostSubmitDestination,
	postSubmitDestinationsOffered,
	type Uuid,
	withCanonicalSearchInputOptions,
} from "@/lib/domain";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { firstMenuOpensOneCase } from "@/lib/domain/menuScreens";
import { replaceMediaLanguageEntry } from "@/lib/domain/multimedia";
import {
	editNavigationDefaultFiles,
	editNavigationInLanguage,
} from "@/lib/domain/navigationMedia";
import {
	replaceCaseConditions,
	searchContentWithoutInputs,
} from "@/lib/domain/searchConditions";
import { canonicalSearchAnswerColumn } from "@/lib/domain/searchResultDetail";
import { cascadeDeleteForm, dropCaseListRegistrationsNaming } from "./helpers";

type ModuleParent = Uuid | null;

function moduleParentOf(
	draft: Draft<BlueprintDocShape>,
	uuid: Uuid,
): ModuleParent | undefined {
	const module = draft.modules[uuid];
	if (module === undefined) return undefined;
	return module.parentModuleUuid ?? null;
}

function moduleSiblings(
	draft: Draft<BlueprintDocShape>,
	parentModuleUuid: ModuleParent,
	excluding?: Uuid,
): Uuid[] {
	return draft.moduleOrder.filter(
		(uuid) =>
			uuid !== excluding && moduleParentOf(draft, uuid) === parentModuleUuid,
	);
}

function moduleChildren(
	draft: Draft<BlueprintDocShape>,
	parentModuleUuid: Uuid,
): Uuid[] {
	return moduleSiblings(draft, parentModuleUuid);
}

/**
 * Compute one complete module placement without mutating the draft. Invalid
 * replay input returns undefined so parentage and preorder remain unchanged.
 */
function placedModuleOrder(
	draft: Draft<BlueprintDocShape>,
	uuid: Uuid,
	destinationParent: ModuleParent,
	after: Uuid | null | undefined,
	moving: readonly Uuid[],
): Uuid[] | undefined {
	if (destinationParent !== null) {
		if (destinationParent === uuid) return undefined;
		if (moduleParentOf(draft, destinationParent) !== null) return undefined;
		if (moving.length > 1) return undefined;
	}

	/* `after` must be one of the destination's siblings: a module the order
	 * holds, other than the one placed, under the destination parent. Asked of
	 * the anchor alone, since a scan of every module's parent opens a draft of
	 * each and a whole-app batch adds every module. */
	if (
		after !== undefined &&
		after !== null &&
		(after === uuid ||
			!draft.moduleOrder.includes(after) ||
			moduleParentOf(draft, after) !== destinationParent)
	) {
		return undefined;
	}

	const movingSet = new Set(moving);
	/* The order itself where it holds none of `moving`, as a birth's does:
	 * read, never written, so a batch of births copies the order once each
	 * rather than twice. */
	const order = draft.moduleOrder;
	const without = moving.some((uuid) => order.includes(uuid))
		? order.filter((entry) => !movingSet.has(entry))
		: order;
	let insertionIndex: number;
	if (destinationParent === null) {
		if (after === undefined) insertionIndex = without.length;
		else if (after === null) insertionIndex = 0;
		else {
			const anchorIndex = without.indexOf(after);
			if (anchorIndex < 0) return undefined;
			insertionIndex = anchorIndex + 1;
			while (insertionIndex < without.length) {
				const candidate = without[insertionIndex];
				if (
					candidate === undefined ||
					moduleParentOf(draft, candidate) !== after
				) {
					break;
				}
				insertionIndex++;
			}
		}
	} else {
		const parentIndex = without.indexOf(destinationParent);
		if (parentIndex < 0) return undefined;
		if (after === null) insertionIndex = parentIndex + 1;
		else if (after !== undefined) {
			const anchorIndex = without.indexOf(after);
			if (anchorIndex < 0) return undefined;
			insertionIndex = anchorIndex + 1;
		} else {
			insertionIndex = parentIndex + 1;
			while (insertionIndex < without.length) {
				const candidate = without[insertionIndex];
				if (
					candidate === undefined ||
					moduleParentOf(draft, candidate) !== destinationParent
				) {
					break;
				}
				insertionIndex++;
			}
		}
	}
	const placed = without.slice();
	placed.splice(insertionIndex, 0, ...moving);
	return placed;
}

/** Apply a placement to an imported worker order without moving other routes. */
function updateRetainedMenuOrder(
	draft: Draft<BlueprintDocShape>,
	moved: readonly Uuid[],
): void {
	const held = draft.appSettings.retainedMenuOrder;
	if (held === undefined) return;
	const placed = new Set(moved);
	const next = held.filter(
		(uuid) =>
			(Object.hasOwn(draft.modules, uuid) ||
				Object.hasOwn(draft.forms, uuid)) &&
			!placed.has(uuid),
	);
	const menu = moved[0];
	if (menu !== undefined) {
		const parent = moduleParentOf(draft, menu) ?? null;
		const siblings = moduleSiblings(draft, parent);
		const position = siblings.indexOf(menu);
		const successor = siblings[position + 1];
		const predecessor = siblings[position - 1];
		const anchor = predecessor ?? parent;
		const insertion =
			successor === undefined
				? anchor === null
					? next.length
					: next.indexOf(anchor) + 1
				: next.indexOf(successor);
		next.splice(insertion, 0, ...moved);
	}
	if (next.every((uuid, index) => draft.moduleOrder[index] === uuid))
		delete draft.appSettings.retainedMenuOrder;
	else draft.appSettings.retainedMenuOrder = next;
}

/**
 * Module mutations operate on the `modules`, `moduleOrder`, and `formOrder`
 * maps, plus the per-module `caseListConfig` collections (`columns`,
 * `searchInputs`) and its non-array metadata (`filter`, selection, tile),
 * and the case list menu entry (`setCaseListMenuItem`). Removal cascades: dropping a module drops its forms
 * (which drop their fields via `cascadeDeleteForm`).
 *
 * `renameModule` maps to the module's `name` field — modules have no
 * dedicated slug in the blueprint schema; `name` is the user-visible
 * identifier. The mutation's `newId` is the target display name.
 *
 * `moveModule` splices `moduleOrder`, because that array IS the sequence.
 *
 * The collection reducers key on the item uuid so two members editing different
 * columns / inputs merge. `add` is idempotent on uuid. A column `update` does
 * not have to protect the column's position: place lives in the config's two
 * ordering arrays, which a content edit never touches — so `preserve*` flags
 * are needed only for visibility, which does live on the column.
 *
 * Case-list columns are the one collection whose sequence is not its membership
 * array. Results and Details are two sequences over the same columns, so the
 * config carries `listColumnOrder` and `detailColumnOrder`, and a `moveColumn`
 * names which surface it reorders. The other is untouched, which is what lets
 * one author reorder Results while another reorders Details.
 */
type ModuleMutation = Extract<
	Mutation,
	{
		kind:
			| "addModule"
			| "removeModule"
			| "moveModule"
			| "renameModule"
			| "updateModule"
			| "setModuleMedia"
			| "addCalculatedSort"
			| "updateCalculatedSort"
			| "removeCalculatedSort"
			| "addColumn"
			| "updateColumn"
			| "removeColumn"
			| "moveColumn"
			| "addSearchInput"
			| "updateSearchInput"
			| "removeSearchInput"
			| "moveSearchInput"
			| "setCaseListMeta"
			| "setCaseListMenuItem";
	}
>;

export function applyModuleMutation(
	draft: Draft<BlueprintDocShape>,
	mut: ModuleMutation,
): void {
	reduceModuleMutation(draft, mut);
	const written = writtenListModule(mut);
	if (written !== undefined) holdSearchAnswerColumns(draft, written);
}

/** Returning a tile to Rows can take many hidden properties off the
 * list and move their saved Details positions together. Index only a
 * consecutive run on one menu and screen, never across a membership
 * change or an intervening edit. A single edit takes the ordinary path. */
export function applyColumnRun(
	draft: Draft<BlueprintDocShape>,
	batch: readonly Mutation[],
	start: number,
	check?: (doc: Draft<BlueprintDocShape>, mutation: Mutation) => void,
): number {
	const first = batch[start];
	const second = batch[start + 1];
	if (
		first.kind === "updateColumn" &&
		first.visibilityPatch?.surface === "list" &&
		second?.kind === "updateColumn" &&
		second.visibilityPatch?.surface === "list" &&
		second.moduleUuid === first.moduleUuid
	) {
		const config = draft.modules[first.moduleUuid]?.caseListConfig;
		if (!config) return 0;
		const positions = new Map(
			config.columns.map((column, i) => [column.uuid, i]),
		);
		if (positions.size !== config.columns.length) return 0;
		let end = start;
		for (; end < batch.length; end++) {
			const m = batch[end];
			if (
				m.kind !== "updateColumn" ||
				m.visibilityPatch?.surface !== "list" ||
				m.moduleUuid !== first.moduleUuid
			)
				break;
			check?.(draft, m);
			reduceModuleMutation(draft, m, positions);
			// A property column's Results visibility changes neither Details
			// membership nor another calculation's Search eligibility. Settle
			// on entry and on a calculation's own change. Settling replaces
			// calculated columns in place with their identities intact.
			const i = positions.get(m.uuid);
			if (
				end === start ||
				(i !== undefined && config.columns[i].kind === "calculated")
			)
				holdSearchAnswerColumns(draft, m.moduleUuid);
		}
		return end - start;
	}
	if (
		first.kind !== "moveColumn" ||
		second?.kind !== "moveColumn" ||
		second.moduleUuid !== first.moduleUuid ||
		second.surface !== first.surface
	)
		return 0;
	const config = draft.modules[first.moduleUuid]?.caseListConfig;
	const key =
		first.surface === "list" ? "listColumnOrder" : "detailColumnOrder";
	if (!config?.[key]) return 0;
	const members = new Set(config.columns.map((column) => column.uuid));
	const moves: Extract<Mutation, { kind: "moveColumn" }>[] = [];
	let end = start;
	for (; end < batch.length; end++) {
		const m = batch[end];
		if (
			m.kind !== "moveColumn" ||
			m.moduleUuid !== first.moduleUuid ||
			m.surface !== first.surface
		)
			break;
		check?.(draft, m);
		if (members.has(m.uuid)) moves.push(m);
	}
	if (moves.length) config[key] = moveMembers(config[key], moves);
	return end - start;
}

/** The menu whose list or Search a write can change a column's stored shape on. */
function writtenListModule(mut: ModuleMutation): Uuid | undefined {
	switch (mut.kind) {
		case "addModule":
			return mut.module.uuid;
		case "updateModule":
		case "setCaseListMeta":
		case "setCaseListMenuItem":
			return mut.uuid;
		case "addColumn":
		case "updateColumn":
		case "addSearchInput":
		case "updateSearchInput":
		case "removeSearchInput":
			return mut.moduleUuid;
		default:
			return undefined;
	}
}

/**
 * On a menu whose forms read its Search, a calculated column over the
 * Search's answers alone holds the one shape the menu gives it
 * (`canonicalSearchAnswerColumn`), whichever editor wrote it: the
 * search-only result calculation where that can run, the ordinary
 * calculation where a sort, a tile or a case list menu item keeps it from
 * running. Every module write that can change either side settles it here,
 * so a batch settles to what the same writes reach one commit at a time.
 */
function holdSearchAnswerColumns(
	draft: Draft<BlueprintDocShape>,
	uuid: Uuid,
): void {
	const module = draft.modules[uuid] as Module | undefined;
	const config = module?.caseListConfig;
	if (module === undefined || config === undefined) return;
	const settled = isDraft(module) ? current(module) : module;
	config.columns.forEach((column, index) => {
		const held = canonicalSearchAnswerColumn(
			settled,
			isDraft(column) ? current(column) : column,
		);
		if (held !== undefined) config.columns[index] = structuredClone(held);
	});
}

function reduceModuleMutation(
	draft: Draft<BlueprintDocShape>,
	mut: ModuleMutation,
	positions?: ReadonlyMap<Uuid, number>,
): void {
	switch (mut.kind) {
		case "addModule": {
			const { uuid } = mut.module;
			const destinationParent = mut.module.parentModuleUuid ?? null;
			const nextOrder = placedModuleOrder(
				draft,
				uuid,
				destinationParent,
				mut.after,
				[uuid],
			);
			if (nextOrder === undefined) return;
			const module = structuredClone(mut.module);
			draft.modules[uuid] = module;
			draft.formOrder[uuid] = [];
			draft.moduleOrder = nextOrder;
			updateRetainedMenuOrder(draft, [uuid]);
			return;
		}
		case "removeModule": {
			const { uuid } = mut;
			if (draft.modules[uuid] === undefined) return;
			// Child modules are independent authored entities. A parent cannot be
			// removed until an earlier command has moved or removed each child.
			if (moduleChildren(draft, uuid).length > 0) return;
			// Cascade: delete each form and its field subtree before clearing the
			// module. Another module's case list that offered one of them stops
			// offering it in the same step.
			const removedForms = [...(draft.formOrder[uuid] ?? [])];
			for (const formUuid of removedForms) {
				cascadeDeleteForm(draft, formUuid);
			}
			dropCaseListRegistrationsNaming(draft, new Set(removedForms));
			// An automatic load keeps a details menu only in HQ's configuration.
			// Removing that menu also removes its dormant use on those loads.
			for (const form of Object.values(draft.forms)) {
				for (const choice of form.shadowOf?.selections ??
					form.caseSelections ??
					[]) {
					if (
						choice.automaticDetailsMenu?.kind === "menu" &&
						choice.automaticDetailsMenu.module === uuid
					)
						delete choice.automaticDetailsMenu;
				}
			}
			delete draft.formOrder[uuid];
			delete draft.modules[uuid];
			const orderIndex = draft.moduleOrder.indexOf(uuid);
			if (orderIndex !== -1) draft.moduleOrder.splice(orderIndex, 1);
			updateRetainedMenuOrder(draft, []);
			return;
		}
		case "moveModule": {
			// A move of a module a peer removed is a no-op — replay must not
			// resurrect it. `spliceAfter` inserts unconditionally, which is right
			// for an add and wrong for a move.
			if (
				draft.modules[mut.uuid] === undefined ||
				!draft.moduleOrder.includes(mut.uuid)
			) {
				return;
			}
			const currentParent = moduleParentOf(draft, mut.uuid);
			if (currentParent === undefined) return;
			const destinationParent = Object.hasOwn(mut, "parentModuleUuid")
				? (mut.parentModuleUuid ?? null)
				: currentParent;
			const moving =
				currentParent === null
					? [mut.uuid, ...moduleChildren(draft, mut.uuid)]
					: [mut.uuid];
			const nextOrder = placedModuleOrder(
				draft,
				mut.uuid,
				destinationParent,
				mut.after,
				moving,
			);
			if (nextOrder === undefined) return;
			if (
				destinationParent === currentParent &&
				nextOrder.every((id, index) => id === draft.moduleOrder[index])
			)
				return;
			const module = draft.modules[mut.uuid];
			// The module's parent is a fact its forms' destinations read.
			const before = postSubmitBefore(draft, draft.formOrder[mut.uuid] ?? []);
			if (destinationParent === null) delete module.parentModuleUuid;
			else module.parentModuleUuid = destinationParent;
			draft.moduleOrder = nextOrder;
			updateRetainedMenuOrder(draft, moving);
			reconcilePostSubmitWithMenuShape(draft, before);
			return;
		}
		case "renameModule": {
			// `name` is the sole user-visible identifier on a module entity.
			const mod = draft.modules[mut.uuid];
			if (mod) mod.name = mut.newId;
			return;
		}
		case "updateModule": {
			const mod = draft.modules[mut.uuid];
			if (!mod) return;
			if (mut.expectNoSavedRegister && mod.dormantRegistrationMedia) return;
			if (mut.unusedRegisterFiles) {
				const files = registerFilesAfterChange(
					draft,
					mut.uuid,
					mut.unusedRegisterFiles,
				);
				if (files && mod.dormantRegistrationMedia)
					mod.dormantRegistrationMedia.filesByCode = files;
				return;
			}
			if (mut.listedForm) {
				const { sourceUuid, formUuid, included } = mut.listedForm;
				const source = mod.formsFromMenu;
				if (
					source?.menuUuid !== sourceUuid ||
					!draft.formOrder[sourceUuid]?.includes(formUuid)
				)
					return;
				const excluded = new Set(source.excludedFormUuids);
				if (included) excluded.delete(formUuid);
				else excluded.add(formUuid);
				if (excluded.size > 0)
					source.excludedFormUuids = (draft.formOrder[sourceUuid] ?? []).filter(
						(uuid) => excluded.has(uuid),
					);
				else delete source.excludedFormUuids;
				return;
			}
			const before = postSubmitBefore(
				draft,
				formsOfModuleAndChildren(draft, mut.uuid),
			);
			// Apply the patch key-by-key: a `null` (the wire representation of a
			// clear — JSON drops `undefined`, so a cleared optional slot crosses
			// the persistence wire as `null`) or `undefined` (an in-memory clear)
			// DELETES the slot; any other value sets it. The patch schema admits
			// `null` only on the clearable (optional) slots, so a required slot
			// can never reach here as `null`.
			const target = mod as unknown as Record<string, unknown>;
			const entries: [string, unknown][] = Object.entries(mut.patch);
			if (
				mut.ensureCaseListConfig &&
				!Object.hasOwn(mut.patch, "caseListConfig")
			) {
				entries.push(["caseListConfig", undefined]);
			}
			if (
				(mut.caseSearchConfigPatch !== undefined ||
					mut.caseSearchConfigOperation !== undefined) &&
				!Object.hasOwn(mut.patch, "caseSearchConfig")
			) {
				entries.push(["caseSearchConfig", undefined]);
			}
			for (const [key, value] of entries) {
				// Repeating the current source preserves all separately authored route settings.
				if (
					key === "formsFromMenu" &&
					mod.formsFromMenu?.menuUuid === mut.patch.formsFromMenu?.menuUuid
				)
					continue;
				if (key === "caseListConfig" && mut.ensureCaseListConfig) {
					ensureCaseListConfig(draft, mut.uuid);
					continue;
				}
				if (key === "caseListConfig" && value !== null && value !== undefined) {
					target[key] = structuredClone(value) as CaseListConfig;
					continue;
				}
				if (key === "caseSearchConfig" && mut.caseSearchConfigPatch) {
					const searchPatch = mut.caseSearchConfigPatch;
					if (
						Object.hasOwn(searchPatch, "formsReadSearch") ||
						Object.hasOwn(searchPatch, "inactiveFormsReadSearch")
					)
						delete mod.heldInactiveSearchInline;
					const entries = Object.entries(searchPatch);
					const clearOnly = entries.every(
						([, next]) => next === null || next === undefined,
					);
					if (mod.caseSearchConfig === undefined && clearOnly) continue;
					const fresh =
						mod.caseSearchConfig === undefined
							? {}
							: isOwnerOnlyCaseSearchConfig(mod.caseSearchConfig)
								? {
										excludedOwnerIds: mod.caseSearchConfig.excludedOwnerIds,
									}
								: mod.caseSearchConfig;
					const targetSearch = fresh as unknown as Record<string, unknown>;
					for (const [slot, value] of entries) {
						const next =
							slot === "projectSearch"
								? mut.caseSearchConfigPatch.projectSearch?.after
								: value;
						if (next === null || next === undefined) delete targetSearch[slot];
						else targetSearch[slot] = structuredClone(next);
					}
					if (!caseSearchConfigHasAuthoredSettings(fresh)) {
						delete mod.caseSearchConfig;
					} else {
						mod.caseSearchConfig = fresh;
					}
					continue;
				}
				if (key === "caseSearchConfig" && mut.caseSearchConfigOperation) {
					const operation = mut.caseSearchConfigOperation;
					if (operation === "set-owner-only") {
						const desiredOwnerIds = mut.caseSearchConfigValue?.excludedOwnerIds;
						if (desiredOwnerIds === undefined) continue;
						const fresh = mod.caseSearchConfig;
						const searchIsFreshlyEnabled =
							(mod.caseListConfig?.searchInputs.length ?? 0) > 0 ||
							(fresh !== undefined && !isOwnerOnlyCaseSearchConfig(fresh));
						if (searchIsFreshlyEnabled) {
							// Same-slot owner edits are last-writer-wins, while every peer Search
							// setting and the peer's enabled action state survive this stale edit.
							const enabled =
								fresh === undefined
									? {}
									: isOwnerOnlyCaseSearchConfig(fresh)
										? { excludedOwnerIds: fresh.excludedOwnerIds }
										: fresh;
							mod.caseSearchConfig = {
								...enabled,
								excludedOwnerIds: desiredOwnerIds,
							};
						} else {
							mod.caseSearchConfig = {
								searchActionEnabled: false,
								excludedOwnerIds: desiredOwnerIds,
							};
						}
						continue;
					}
					if (operation === "enable") {
						// Enabling is an idempotent presence edit. Preserve authored peer
						// settings; clear only Nova's owner-only no-action provenance bit.
						if (mod.caseSearchConfig === undefined) {
							mod.caseSearchConfig = {};
						} else if (isOwnerOnlyCaseSearchConfig(mod.caseSearchConfig)) {
							mod.caseSearchConfig = {
								excludedOwnerIds: mod.caseSearchConfig.excludedOwnerIds,
							};
						}
						continue;
					}
					if (operation === "disable-if-unused") {
						// A stale disable may arrive after a peer authored settings, added
						// another input, or added a Cases available condition. Only the
						// synthetic unused marker is safe to remove.
						if (
							mod.caseSearchConfig !== undefined &&
							!isOwnerOnlyCaseSearchConfig(mod.caseSearchConfig) &&
							!caseSearchConfigHasAuthoredSettings(mod.caseSearchConfig) &&
							(mod.caseListConfig?.searchInputs.length ?? 0) === 0 &&
							!searchContentWithoutInputs(mod.caseListConfig)
						) {
							delete mod.caseSearchConfig;
						}
						continue;
					}
					if (operation === "remove-if-no-authored-settings") {
						// Intentional config-to-absent edit. Apply it against fresh state:
						// delete an empty marker even while inputs survive, but never erase a
						// title/action/owner setting authored by a peer while this was stale.
						if (
							mod.caseSearchConfig !== undefined &&
							!caseSearchConfigHasAuthoredSettings(mod.caseSearchConfig)
						) {
							delete mod.caseSearchConfig;
						}
						continue;
					}

					// Final-input cleanup is conditional on the fresh input set. Screen
					// copy disappears with the prompt screen; action and owner settings
					// are then canonicalized from fresh replay-time state.
					if ((mod.caseListConfig?.searchInputs.length ?? 0) > 0) continue;
					if (
						mod.caseSearchConfig !== undefined &&
						isOwnerOnlyCaseSearchConfig(mod.caseSearchConfig)
					) {
						continue;
					}
					const config = mod.caseSearchConfig;
					if (config === undefined) continue;
					const nextConfig = caseSearchConfigAfterFinalInputRemoval(
						config,
						searchContentWithoutInputs(mod.caseListConfig),
					);
					if (nextConfig === undefined) delete mod.caseSearchConfig;
					else mod.caseSearchConfig = nextConfig;
					continue;
				}
				if (value === null || value === undefined) delete target[key];
				else target[key] = value;
			}
			if (
				mod.parentCaseLink !== undefined &&
				mod.parentCaseLink.parentUuid !== mod.parentCaseModuleUuid
			)
				delete mod.parentCaseLink;
			reconcilePostSubmitWithMenuShape(draft, before);
			return;
		}
		case "setModuleMedia": {
			const mod = draft.modules[mut.uuid];
			const carrier = mut.caseListItem ? mod?.caseListMenuItem : mod;
			if (!carrier) return;
			if (mut.useDefaultFile !== undefined)
				editNavigationDefaultFiles(carrier, mut.useDefaultFile);
			if (mut.languageEntry !== undefined && mut.language) {
				replaceMediaLanguageEntry(carrier, mut.language, mut.languageEntry);
				return;
			}
			if (mut.language !== undefined)
				editNavigationInLanguage(
					carrier,
					mut,
					mut.language,
					effectiveAppLocalization(draft.localization),
				);
			else {
				if (mut.icon === null) delete carrier.icon;
				else if (mut.icon !== undefined) carrier.icon = mut.icon;
				if (mut.audioLabel === null) delete carrier.audioLabel;
				else if (mut.audioLabel !== undefined)
					carrier.audioLabel = mut.audioLabel;
			}
			return;
		}
		case "addCalculatedSort": {
			const config = ensureCaseListConfig(draft, mut.moduleUuid);
			if (
				!config ||
				config.calculatedSorts?.some((sort) => sort.uuid === mut.sort.uuid)
			)
				return;
			config.calculatedSorts ??= [];
			config.calculatedSorts.push(structuredClone(mut.sort));
			return;
		}
		case "updateCalculatedSort": {
			const sort = draft.modules[
				mut.moduleUuid
			]?.caseListConfig?.calculatedSorts?.find(
				(rule) => rule.uuid === mut.uuid,
			);
			if (!sort) return;
			const {
				comparator,
				blanks,
				label,
				inactiveLabel,
				savedLabelTexts,
				...values
			} = structuredClone(mut.patch);
			Object.assign(sort, values);
			if (comparator === null) delete sort.comparator;
			else if (comparator !== undefined) sort.comparator = comparator;
			if (blanks === null) delete sort.blanks;
			else if (blanks !== undefined) sort.blanks = blanks;
			if (label === null) {
				if (sort.label !== undefined) sort.inactiveLabel = sort.label;
				delete sort.label;
			} else if (label !== undefined) {
				delete sort.inactiveLabel;
				sort.label = label;
			}
			if (inactiveLabel === null) delete sort.inactiveLabel;
			else if (inactiveLabel !== undefined) sort.inactiveLabel = inactiveLabel;
			if (savedLabelTexts === null) delete sort.savedLabelTexts;
			else if (savedLabelTexts !== undefined)
				sort.savedLabelTexts = savedLabelTexts;
			if (mut.after !== undefined) {
				const config = draft.modules[mut.moduleUuid]?.caseListConfig;
				if (config?.calculatedSorts)
					config.calculatedSorts = spliceEntryAfter(
						config.calculatedSorts,
						sort,
						mut.after,
					);
			}
			return;
		}
		case "removeCalculatedSort": {
			const config = draft.modules[mut.moduleUuid]?.caseListConfig;
			if (!config?.calculatedSorts) return;
			const kept = config.calculatedSorts.filter(
				(sort) => sort.uuid !== mut.uuid,
			);
			if (kept.length) config.calculatedSorts = kept;
			else delete config.calculatedSorts;
			return;
		}
		case "addColumn": {
			const config = ensureCaseListConfig(draft, mut.moduleUuid);
			if (!config) return;
			// Idempotent on uuid (a re-applied add is a no-op).
			if (config.columns.some((c) => c.uuid === mut.column.uuid)) return;
			// A DEEP copy, not a spread: the payload must not become part of a
			// produced (frozen) state that a later apply of the same batch edits in
			// place. A spread leaves `tile`, `sort`, and any expression aliased.
			const column = structuredClone(mut.column);
			config.columns.push(column);
			// The column joins BOTH sequences, at the placement each one named.
			config.listColumnOrder = spliceAfter(
				config.listColumnOrder,
				mut.column.uuid,
				mut.afterInList,
			);
			config.detailColumnOrder = spliceAfter(
				config.detailColumnOrder,
				mut.column.uuid,
				mut.afterInDetail,
			);
			return;
		}
		case "updateColumn": {
			const config = draft.modules[mut.moduleUuid]?.caseListConfig;
			if (!config) return;
			const idx = positions
				? (positions.get(mut.uuid) ?? -1)
				: config.columns.findIndex((c) => c.uuid === mut.uuid);
			if (idx === -1) return;
			const current = config.columns[idx];
			if (mut.visibilityPatch) {
				const { surface, visible, notOnList } = mut.visibilityPatch;
				if (surface === "detail") {
					if (visible) delete current.visibleInDetail;
					else current.visibleInDetail = false;
					return;
				}
				// Results is the column's list state: shown puts it back on the
				// list too, since a shown column is always on it.
				if (visible) {
					delete current.visibleInList;
					delete current.notOnList;
					return;
				}
				current.visibleInList = false;
				if (notOnList === true) current.notOnList = true;
				else if (notOnList === false) delete current.notOnList;
				return;
			}
			if (mut.sortPatch !== undefined) {
				if (mut.sortPatch === null) delete current.sort;
				else current.sort = structuredClone(mut.sortPatch);
				return;
			}
			if (mut.tilePatch !== undefined) {
				if (mut.tilePatch === null) delete current.tile;
				else current.tile = structuredClone(mut.tilePatch);
				return;
			}
			if (mut.column === undefined) return;
			const replacement = {
				...structuredClone(mut.column),
				uuid: mut.uuid,
				...(current.sort === undefined ? {} : { sort: { ...current.sort } }),
				...(current.tile === undefined ? {} : { tile: { ...current.tile } }),
				...(current.visibleInList === undefined
					? {}
					: { visibleInList: current.visibleInList }),
				...(current.visibleInDetail === undefined
					? {}
					: { visibleInDetail: current.visibleInDetail }),
				...(current.notOnList === undefined
					? {}
					: { notOnList: current.notOnList }),
			};
			config.columns[idx] = replacement;
			return;
		}
		case "removeColumn": {
			const config = draft.modules[mut.moduleUuid]?.caseListConfig;
			if (!config) return;
			const idx = config.columns.findIndex((c) => c.uuid === mut.uuid);
			if (idx !== -1) config.columns.splice(idx, 1);
			// The column leaves BOTH sequences with the set. A uuid left behind is
			// a member of neither screen and a member of both orders — `assemble`
			// refuses that document, and a later add naming the ghost as its anchor
			// would land somewhere nobody asked for.
			config.listColumnOrder = withoutEntry(config.listColumnOrder, mut.uuid);
			config.detailColumnOrder = withoutEntry(
				config.detailColumnOrder,
				mut.uuid,
			);
			return;
		}
		case "moveColumn": {
			const config = draft.modules[mut.moduleUuid]?.caseListConfig;
			if (!config) return;
			// A column a peer removed cannot be moved back into a sequence.
			if (!config.columns.some((column) => column.uuid === mut.uuid)) return;
			// Only the named surface moves. The other keeps its sequence, which is
			// what lets one author reorder Results while another reorders Details.
			if (mut.surface === "list") {
				config.listColumnOrder = spliceAfter(
					config.listColumnOrder,
					mut.uuid,
					mut.after,
				);
			} else {
				config.detailColumnOrder = spliceAfter(
					config.detailColumnOrder,
					mut.uuid,
					mut.after,
				);
			}
			return;
		}
		case "addSearchInput": {
			const config = ensureCaseListConfig(draft, mut.moduleUuid);
			if (!config) return;
			if (config.searchInputs.some((s) => s.uuid === mut.searchInput.uuid)) {
				return;
			}
			config.searchInputs = spliceEntryAfter(
				config.searchInputs,
				withCanonicalSearchInputOptions(structuredClone(mut.searchInput)),
				mut.after,
			);
			return;
		}
		case "updateSearchInput": {
			const config = draft.modules[mut.moduleUuid]?.caseListConfig;
			if (!config) return;
			const idx = config.searchInputs.findIndex((s) => s.uuid === mut.uuid);
			if (idx === -1) return;
			config.searchInputs[idx] = withCanonicalSearchInputOptions({
				...structuredClone(mut.searchInput),
				uuid: mut.uuid,
			});
			return;
		}
		case "removeSearchInput": {
			const config = draft.modules[mut.moduleUuid]?.caseListConfig;
			if (!config) return;
			const idx = config.searchInputs.findIndex((s) => s.uuid === mut.uuid);
			if (idx !== -1) {
				config.searchInputs.splice(idx, 1);
				for (const group of config.searchInputGroups ?? []) {
					if (group.sharedLabelWith === mut.uuid) delete group.sharedLabelWith;
					if (group.validationCaptionInput === mut.uuid)
						delete group.validationCaptionInput;
					if (group.afterInput === mut.uuid)
						group.afterInput = config.searchInputs[idx - 1]?.uuid ?? null;
				}
			}
			return;
		}
		case "moveSearchInput": {
			const config = draft.modules[mut.moduleUuid]?.caseListConfig;
			if (!config) return;
			// `searchInputs` is the sequence, so the move reorders the array itself.
			// An input a peer removed cannot be moved back into it.
			const input = config.searchInputs.find((s) => s.uuid === mut.uuid);
			if (input === undefined) return;
			config.searchInputs = spliceEntryAfter(
				config.searchInputs,
				input,
				mut.after,
			);
			return;
		}
		case "setCaseListMeta": {
			// Edit the metadata of an EXISTING config — never births one. A
			// module whose config a peer concurrently cleared is a MISSING target
			// (the guarded commit's `mutationTargetsInvalid` turns this into a 409
			// reload), not a config to resurrect empty: reading the config directly
			// (not the semantic config ensure) leaves this a no-op if the guard is ever
			// bypassed, so a removed case list can't reappear as `{columns:[],
			// searchInputs:[]}` with a peer's filter stranded on it.
			const config = draft.modules[mut.uuid]?.caseListConfig;
			if (!config) return;
			// The selection mode rides this patch, and the module's forms and
			// its child modules' forms read it.
			const before = postSubmitBefore(
				draft,
				formsOfModuleAndChildren(draft, mut.uuid),
			);
			// Apply the patch key-by-key: a `null` (wire spelling of a clear —
			// JSON drops `undefined`) DELETES the slot, any other value sets it.
			const target = config as unknown as Record<string, unknown>;
			const {
				filter,
				listCondition,
				searchCondition,
				searchGroupAssignments,
				searchInputGroups,
				searchFilterEdit,
				...rest
			} = mut.patch;
			if (searchInputGroups === null) delete config.searchInputGroups;
			else if (searchInputGroups !== undefined)
				config.searchInputGroups =
					normalizeSharedSearchHeadingKeys(searchInputGroups);
			if (searchGroupAssignments !== undefined) {
				const assignments = new Map(
					searchGroupAssignments.map(({ input, group }) => [input, group]),
				);
				for (const input of config.searchInputs) {
					const group = assignments.get(input.uuid);
					if (group === undefined) continue;
					delete input.savedGroupKey;
					if (group === null) delete input.group;
					else input.group = group;
				}
			}
			if (searchFilterEdit !== undefined) {
				const edit = searchFilterEdit;
				const rows = config.searchFilters ?? [];
				if (edit.operation === "add")
					config.searchFilters = spliceEntryAfter(
						rows,
						edit.filter,
						edit.after,
					);
				else {
					const row = rows.find((r) => r.uuid === edit.uuid);
					if (row !== undefined) {
						if (edit.operation === "edit") Object.assign(row, edit.patch);
						else if (edit.operation === "replace")
							config.searchFilters = rows.map((r) =>
								r.uuid === edit.uuid ? edit.filter : r,
							);
						else if (edit.operation === "move")
							config.searchFilters = spliceEntryAfter(rows, row, edit.after);
						else {
							const remaining = rows.filter((r) => r.uuid !== row.uuid);
							if (remaining.length) config.searchFilters = remaining;
							else delete config.searchFilters;
						}
					}
				}
			}
			if (
				filter !== undefined ||
				listCondition !== undefined ||
				searchCondition !== undefined
			)
				replaceCaseConditions(config, {
					filter,
					listCondition,
					searchCondition,
				});
			for (const [key, value] of Object.entries(rest)) {
				if (value === null || value === undefined) delete target[key];
				else target[key] = value;
			}
			reconcilePostSubmitWithMenuShape(draft, before);
			return;
		}
		case "setCaseListMenuItem": {
			// Set or take off the module's case list menu entry, whole. Whether
			// the menu is a bare case list reads it, and a form's offered
			// destinations read that (`menu-is-bare-case-list`).
			const mod = draft.modules[mut.uuid];
			if (!mod) return;
			const before = postSubmitBefore(
				draft,
				formsOfModuleAndChildren(draft, mut.uuid),
			);
			if (mut.item === null) delete mod.caseListMenuItem;
			else mod.caseListMenuItem = structuredClone(mut.item);
			reconcilePostSubmitWithMenuShape(draft, before);
			return;
		}
	}
}

/** Each form's after-submit destination, as a reducer arm reads it before
 * its own write: `before` for `reconcilePostSubmitWithMenuShape`. A form
 * with destinations maps to `undefined`: it has no after-submit destination,
 * and only its built-in otherwise is reconciled. */
export function postSubmitBefore(
	draft: Draft<BlueprintDocShape>,
	formUuids: readonly Uuid[],
	firstMenuCase: FirstMenuCaseRead = firstMenuCaseRead(draft),
): ReadonlyMap<Uuid, PostSubmitDestination | undefined> {
	const before = new Map<Uuid, PostSubmitDestination | undefined>();
	for (const formUuid of formUuids) {
		if (draft.forms[formUuid] === undefined) continue;
		before.set(formUuid, effectivePostSubmit(draft, formUuid, firstMenuCase));
	}
	return before;
}

/** The forms whose offered set reads whether every form listed from a menu
 *  above opens one chosen case (`menu-opens-with-first-menu-case`): the
 *  forms of each menu that keeps its screen under a menu above. */
function formsReadingFirstMenuCase(draft: Draft<BlueprintDocShape>): Uuid[] {
	const forms: Uuid[] = [];
	for (const moduleUuid of draft.moduleOrder) {
		const mod = draft.modules[moduleUuid];
		if (mod === undefined || mod.formsInMenuAbove === true) continue;
		const parentUuid = mod.parentModuleUuid;
		if (
			parentUuid === undefined ||
			draft.modules[parentUuid]?.formsInMenuAbove !== true
		)
			continue;
		forms.push(...(draft.formOrder[moduleUuid] ?? []));
	}
	return forms;
}

/**
 * One batch's care for the forms whose offered set reads whether every form
 * listed from a menu above opens one chosen case
 * (`menuScreens.ts::firstMenuOpensOneCase`, `menu-opens-with-first-menu-case`):
 * the forms of each menu that keeps its screen under a menu above. The fact
 * reads the menus, the forms' types and which menu holds which form, so any
 * write of a menu or a form can turn it. A batch reads it at its start and
 * at its end, and besides only where it writes a destination the fact
 * decides, never once per mutation.
 *
 * At the batch's end every such form holds destinations it is offered, as
 * `reconcilePostSubmitWithMenuShape` keeps them, each carried from the fact
 * it was last set under:
 *
 *   - a slot the batch leaves alone, from the fact as the batch found it, so
 *     a batch that turns the fact and turns it back changes no destination;
 *   - a destination the batch writes (a form it adds, `updateForm`'s
 *     `postSubmit`, `setFormOtherwise`), from the fact as that write found
 *     it. Written ahead of the turn that withholds it, it moves to the
 *     nearest offered, as it does where each step is a batch of its own.
 *     Written where the form is not offered it, it stays, and the gate
 *     refuses it.
 *
 * A slot the batch writes is never pinned: left absent it takes the default
 * the batch ends with.
 */
export class FirstMenuCaseBatch {
	/** The fact as the batch found it; `undefined` where no mutation of the
	 *  batch writes a menu or a form, the only writes that can turn it. */
	private readonly found: boolean | undefined;
	/** The fact now, while no write since it was read can have turned it. */
	private now: boolean | undefined;
	private readonly wrotePostSubmit = new Set<Uuid>();
	private readonly wroteOtherwise = new Set<Uuid>();
	/** The fact each destination the batch wrote was written under, where the
	 *  fact decides whether the form is offered it. */
	private readonly postSubmitUnder = new Map<Uuid, boolean>();
	private readonly otherwiseUnder = new Map<Uuid, boolean>();

	/** Read before the batch's first write. */
	constructor(
		draft: Draft<BlueprintDocShape>,
		muts: readonly Mutation[],
		previous?: FirstMenuCaseBatch,
	) {
		if (previous?.found !== undefined) {
			this.found = previous.found;
			this.now = previous.now;
			this.wrotePostSubmit = new Set(previous.wrotePostSubmit);
			this.wroteOtherwise = new Set(previous.wroteOtherwise);
			this.postSubmitUnder = new Map(previous.postSubmitUnder);
			this.otherwiseUnder = new Map(previous.otherwiseUnder);
			return;
		}
		this.found = muts.some((mut) => MENU_AND_FORM_WRITES.has(mut.kind))
			? firstMenuOpensOneCase(draft)
			: undefined;
		this.now = this.found;
	}

	/** Called with the draft after `mut`'s reducer ran. */
	after(draft: Draft<BlueprintDocShape>, mut: Mutation): void {
		if (this.found === undefined || !MENU_AND_FORM_WRITES.has(mut.kind)) return;
		const postSubmitOnly =
			mut.kind === "updateForm" &&
			mut.entryChange === undefined &&
			mut.caseOperationChange === undefined &&
			mut.caseOperationPatch === undefined &&
			Object.keys(mut.patch).every((key) => key === "postSubmit");
		// A form's after-submit slots are nothing the fact reads. Which case
		// the form opens and what it does to cases are.
		if (!postSubmitOnly && mut.kind !== "setFormOtherwise")
			this.now = undefined;
		const formUuid =
			mut.kind === "addForm"
				? mut.form.uuid
				: mut.kind === "setFormOtherwise"
					? mut.formUuid
					: mut.kind === "updateForm" && Object.hasOwn(mut.patch, "postSubmit")
						? mut.uuid
						: undefined;
		if (formUuid === undefined) return;
		const form = draft.forms[formUuid];
		if (form === undefined) return;
		if (mut.kind !== "setFormOtherwise") {
			this.wrotePostSubmit.add(formUuid);
			this.postSubmitUnder.delete(formUuid);
			const written = form.postSubmit;
			if (
				written !== undefined &&
				postSubmitDestinationsOffered(draft, formUuid, () => true).includes(
					written,
				) !==
					postSubmitDestinationsOffered(draft, formUuid, () => false).includes(
						written,
					)
			)
				this.postSubmitUnder.set(formUuid, this.read(draft));
		}
		if (mut.kind !== "updateForm") {
			this.wroteOtherwise.add(formUuid);
			this.otherwiseUnder.delete(formUuid);
			const written =
				form.otherwise?.kind === "destination"
					? form.otherwise.destination
					: undefined;
			if (
				written !== undefined &&
				otherwiseDestinationsOffered(draft, formUuid, () => true).includes(
					written,
				) !==
					otherwiseDestinationsOffered(draft, formUuid, () => false).includes(
						written,
					)
			)
				this.otherwiseUnder.set(formUuid, this.read(draft));
		}
	}

	private read(draft: Draft<BlueprintDocShape>): boolean {
		this.now ??= firstMenuOpensOneCase(draft);
		return this.now;
	}

	/** Called once, after the batch's last mutation. */
	end(draft: Draft<BlueprintDocShape>): void {
		const found = this.found;
		if (found === undefined) return;
		const forms = formsReadingFirstMenuCase(draft);
		if (forms.length === 0) return;
		const left = this.read(draft);
		const asLeft: FirstMenuCaseRead = () => left;
		const before = new Map<Uuid, PostSubmitDestination | undefined>();
		for (const formUuid of forms) {
			const form = draft.forms[formUuid];
			if (form === undefined) continue;
			const otherwise = form.otherwise;
			if (
				this.wroteOtherwise.has(formUuid) &&
				otherwise?.kind === "destination" &&
				this.otherwiseUnder.get(formUuid) === !left
			) {
				const offered = otherwiseDestinationsOffered(draft, formUuid, asLeft);
				if (
					!offered.includes(otherwise.destination) &&
					otherwiseDestinationsOffered(draft, formUuid, () => !left).includes(
						otherwise.destination,
					)
				)
					otherwise.destination = nearestOfferedOtherwise(
						otherwise.destination,
						offered,
					);
			}
			if (!this.wrotePostSubmit.has(formUuid)) {
				before.set(
					formUuid,
					effectivePostSubmit(draft, formUuid, () => found),
				);
				continue;
			}
			before.set(formUuid, undefined);
			if (
				form.postSubmit === undefined ||
				form.formLinks !== undefined ||
				this.postSubmitUnder.get(formUuid) !== !left
			)
				continue;
			const offered = postSubmitDestinationsOffered(draft, formUuid, asLeft);
			if (
				!offered.includes(form.postSubmit) &&
				postSubmitDestinationsOffered(draft, formUuid, () => !left).includes(
					form.postSubmit,
				)
			)
				form.postSubmit = nearestOffered(form.postSubmit, offered);
		}
		reconcilePostSubmitWithMenuShape(
			draft,
			before,
			asLeft,
			this.wroteOtherwise,
		);
	}
}

/** The mutations that write a menu or a form: the writes that can turn
 *  whether every form listed from a menu above opens one chosen case. */
const MENU_AND_FORM_WRITES: ReadonlySet<Mutation["kind"]> = new Set([
	"addModule",
	"removeModule",
	"moveModule",
	"renameModule",
	"updateModule",
	"setModuleMedia",
	"addCalculatedSort",
	"updateCalculatedSort",
	"removeCalculatedSort",
	"addColumn",
	"updateColumn",
	"removeColumn",
	"moveColumn",
	"addSearchInput",
	"updateSearchInput",
	"removeSearchInput",
	"moveSearchInput",
	"setCaseListMeta",
	"setCaseListMenuItem",
	"addForm",
	"removeForm",
	"moveForm",
	"renameForm",
	"updateForm",
	"addFormLink",
	"updateFormLink",
	"removeFormLink",
	"moveFormLink",
	"setFormOtherwise",
	"setFormMedia",
]);

/** The forms of a module and of each of its child modules: the forms whose
 * offered destinations read the module's selection mode and its flag. */
export function formsOfModuleAndChildren(
	draft: Draft<BlueprintDocShape>,
	moduleUuid: Uuid,
): Uuid[] {
	return [moduleUuid, ...moduleChildren(draft, moduleUuid)].flatMap(
		(uuid) => draft.formOrder[uuid] ?? [],
	);
}

/** Where an explicit destination moves when its form is no longer offered
 * it. */
function nearestOffered(
	stored: PostSubmitDestination,
	offered: readonly PostSubmitDestination[],
): PostSubmitDestination {
	if (stored === "previous" && offered.includes("module")) return "module";
	return "firstMenu";
}

/** The built-in otherwise each one falls back to, nearest first. `firstMenu`
 * is always offered, so every chain ends there. */
const OTHERWISE_FALLBACKS: Readonly<
	Record<OtherwiseDestination, readonly OtherwiseDestination[]>
> = {
	previous: ["module", "parentMenu", "firstMenu"],
	module: ["parentMenu", "firstMenu"],
	parentMenu: ["firstMenu"],
	firstMenu: [],
};

/** Where a built-in otherwise moves when its form is no longer offered it. */
function nearestOfferedOtherwise(
	stored: OtherwiseDestination,
	offered: readonly OtherwiseDestination[],
): OtherwiseDestination {
	return (
		OTHERWISE_FALLBACKS[stored].find((destination) =>
			offered.includes(destination),
		) ?? "firstMenu"
	);
}

/**
 * Keep every form's after-submit destination and built-in otherwise ones the
 * form is offered, and meaning what they meant, when a write changes a fact
 * the offered set or the default reads (`lib/domain/postSubmit.ts`): whether
 * the menu's forms read the search, the selection mode, the module's
 * `hiddenFromMenu`, whether the menu is a bare case list, the module's parent,
 * the form's module, or whether every form listed from a menu above opens
 * one chosen case (`reconcileFirstMenuCaseAtBatchEnd`). So a change of menu
 * shape never dead-ends at the gate. A pass reads that last fact once,
 * `firstMenuCase`, since its own writes are after-submit slots alone.
 * `before` maps each form to reconcile to its effective after-submit
 * destination ahead of the write (`undefined` for a form with destinations);
 * `keepOtherwise` names the forms whose built-in otherwise the batch wrote
 * itself. After the write, for each:
 *
 *   - a built-in otherwise that left `otherwiseDestinationsOffered` moves to
 *     the nearest offered (`previous` to `module`, `parentMenu`, then
 *     `firstMenu`; `module` to `parentMenu`, then `firstMenu`; `parentMenu`
 *     to `firstMenu`);
 *   - a form with destinations has no after-submit destination to keep;
 *   - an explicit destination that left the offered set moves to the nearest
 *     offered (`previous` to `module`, else `firstMenu`; `module` and
 *     `parentMenu` to `firstMenu`);
 *   - an absent slot whose destination left the offered set stays absent
 *     and takes the new default;
 *   - an absent slot whose destination is still offered while the default
 *     now names another is pinned to it, so the author's destination holds;
 *   - an explicit destination still offered is kept.
 *
 * A write that changes a form's destinations reconciles nothing here: the
 * planners (`lib/doc/formLinkMutations.ts`) pair it with the after-submit and
 * otherwise it needs.
 */
export function reconcilePostSubmitWithMenuShape(
	draft: Draft<BlueprintDocShape>,
	before: ReadonlyMap<Uuid, PostSubmitDestination | undefined>,
	firstMenuCase: FirstMenuCaseRead = firstMenuCaseRead(draft),
	keepOtherwise: ReadonlySet<Uuid> = new Set(),
): void {
	for (const [formUuid, destination] of before) {
		const form = draft.forms[formUuid];
		if (!form) continue;
		const otherwise = form.otherwise;
		if (otherwise?.kind === "destination" && !keepOtherwise.has(formUuid)) {
			const offered = otherwiseDestinationsOffered(
				draft,
				formUuid,
				firstMenuCase,
			);
			if (!offered.includes(otherwise.destination)) {
				otherwise.destination = nearestOfferedOtherwise(
					otherwise.destination,
					offered,
				);
			}
		}
		if (destination === undefined || form.formLinks !== undefined) continue;
		const offered = postSubmitDestinationsOffered(
			draft,
			formUuid,
			firstMenuCase,
		);
		if (form.postSubmit !== undefined) {
			if (!offered.includes(form.postSubmit)) {
				form.postSubmit = nearestOffered(form.postSubmit, offered);
			}
			continue;
		}
		if (!offered.includes(destination)) continue;
		if (defaultPostSubmitOf(draft, formUuid, firstMenuCase) !== destination) {
			form.postSubmit = destination;
		}
	}
}

/**
 * Resolve a module's `caseListConfig`, seeding an empty one (`columns: []`,
 * `searchInputs: []`) when absent so the semantic `updateModule` ensure and
 * membership-adding reducers are total. An `addColumn` / `addSearchInput`
 * against a config-less module still births it (a module's first case-list
 * item is a legitimate config-birth). Returns `undefined` only when the module
 * itself is missing.
 *
 * `setCaseListMeta` deliberately does NOT route through here: patching an
 * always-on config's metadata (`filter` / `selection` / `tile`) is an EDIT of
 * an existing config, and birthing one to hold a peer's filter would resurrect
 * a case list another member concurrently removed. It reads the config directly
 * and no-ops when absent; the guarded commit rejects that case as a conflict.
 */
function ensureCaseListConfig(
	draft: Draft<BlueprintDocShape>,
	moduleUuid: string,
): Draft<CaseListConfig> | undefined {
	const mod = draft.modules[moduleUuid];
	if (!mod) return undefined;
	mod.caseListConfig ??= emptyCaseListConfig();
	return mod.caseListConfig;
}
