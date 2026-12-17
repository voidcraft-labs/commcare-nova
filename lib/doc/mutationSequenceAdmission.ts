import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc } from "@/lib/domain";
import { isContainer } from "@/lib/domain";
import { assertNever } from "@/lib/utils/assertNever";
import { admissionIndex } from "./admissionIndex";
import { AdmissionOwners, AutomationMembers } from "./admissionOwners";
import { caseWriteIdOf, caseWriteKeyId } from "./caseWriteKeys";
import { convertedOptionsIn } from "./convertedOptions";

export interface MutationSequenceAdmissionIssue {
	readonly mutationIndex: number;
	readonly mutationKind: Mutation["kind"];
	readonly collection: string;
	readonly anchor: string;
}

/** The reducer owns actual order. Only membership at each step determines
 * whether an anchor is legal, even for moves within the same collection. */
interface SequenceState {
	moduleParent: Map<string, string | null>;
	moduleSiblingOrder: Map<string, Set<string>>;
	formOrder: Map<string, Set<string>>;
	formOwner: Map<string, string>;
	fieldOrder: Map<string, Set<string>>;
	fieldOwner: Map<string, string>;
	userPropertyOrder: Set<string>;
	userTypeOrder: Set<string>;
	personaOrder: Set<string>;
	organizationLevelOrder: Set<string>;
	locationPropertyOrder: Set<string>;
	automationOrder: Set<string>;
	automationItemOrder: AutomationMembers;
	casePropertyOrder: Map<string, Set<string>>;
	columnListOrder: Map<string, Set<string>>;
	columnDetailOrder: Map<string, Set<string>>;
	columnOwner: AdmissionOwners;
	searchInputOrder: Map<string, Set<string>>;
	optionOrder: Map<string, Set<string>>;
	operationOrder: Map<string, Set<string>>;
	operationWrites: Map<string, Set<string>>;
	operationLinks: Map<string, Set<string>>;
	/** After-submit links per form, by membership. */
	formLinkOrder: Map<string, Set<string>>;
}

const operationKey = (formUuid: string, operationUuid: string): string =>
	`${formUuid}\0${operationUuid}`;

function stateFromDoc(doc: BlueprintDoc): SequenceState {
	const moduleParent = new Map<string, string | null>();
	const moduleSiblingOrder = new Map<string, Set<string>>();
	for (const uuid of doc.moduleOrder) {
		const parent = doc.modules[uuid]?.parentModuleUuid ?? null;
		moduleParent.set(uuid, parent);
		const key = moduleGroupKey(parent);
		const siblings = moduleSiblingOrder.get(key) ?? new Set<string>();
		siblings.add(uuid);
		moduleSiblingOrder.set(key, siblings);
	}
	const formOrder = new Map<string, Set<string>>();
	const formOwner = new Map<string, string>();
	for (const [moduleUuid, order] of Object.entries(doc.formOrder)) {
		formOrder.set(moduleUuid, new Set<string>(order));
		for (const formUuid of order) formOwner.set(formUuid, moduleUuid);
	}

	const fieldOrder = new Map<string, Set<string>>();
	const fieldOwner = new Map<string, string>();
	for (const [parentUuid, order] of Object.entries(doc.fieldOrder)) {
		fieldOrder.set(parentUuid, new Set<string>(order));
		for (const fieldUuid of order) fieldOwner.set(fieldUuid, parentUuid);
	}

	const columnListOrder = new Map<string, Set<string>>();
	const columnDetailOrder = new Map<string, Set<string>>();
	const columnOwner = new AdmissionOwners();
	const searchInputOrder = new Map<string, Set<string>>();
	for (const module of Object.values(doc.modules)) {
		const config = module.caseListConfig;
		if (config === undefined) continue;
		columnListOrder.set(module.uuid, new Set<string>(config.listColumnOrder));
		columnDetailOrder.set(
			module.uuid,
			new Set<string>(config.detailColumnOrder),
		);
		for (const column of config.columns)
			columnOwner.set(column.uuid, module.uuid);
		searchInputOrder.set(
			module.uuid,
			new Set<string>(config.searchInputs.map((input) => input.uuid)),
		);
	}

	const optionOrder = new Map<string, Set<string>>();
	for (const field of Object.values(doc.fields)) {
		if ("optionsSource" in field && field.optionsSource.kind === "inline") {
			optionOrder.set(
				field.uuid,
				new Set<string>(
					field.optionsSource.options.map((option) => option.uuid),
				),
			);
		}
	}

	const casePropertyOrder = new Map<string, Set<string>>(
		(doc.caseTypes ?? []).map((caseType) => [
			caseType.name,
			new Set<string>(caseType.properties.map((property) => property.name)),
		]),
	);

	const operationOrder = new Map<string, Set<string>>();
	const operationWrites = new Map<string, Set<string>>();
	const operationLinks = new Map<string, Set<string>>();
	const formLinkOrder = new Map<string, Set<string>>();
	for (const form of Object.values(doc.forms)) {
		formLinkOrder.set(
			form.uuid,
			new Set<string>((form.formLinks ?? []).map((link) => link.uuid)),
		);
		const operations = form.caseOperations ?? [];
		operationOrder.set(
			form.uuid,
			new Set<string>(operations.map((operation) => operation.uuid)),
		);
		for (const operation of operations) {
			const key = operationKey(form.uuid, operation.uuid);
			operationWrites.set(
				key,
				new Set<string>((operation.writes ?? []).map(caseWriteIdOf)),
			);
			operationLinks.set(
				key,
				new Set<string>((operation.links ?? []).map((link) => link.identifier)),
			);
		}
	}
	return {
		moduleParent,
		moduleSiblingOrder,
		formOrder,
		formOwner,
		fieldOrder,
		fieldOwner,
		userPropertyOrder: new Set<string>(doc.userPropertyOrder ?? []),
		userTypeOrder: new Set<string>(doc.userTypeOrder ?? []),
		personaOrder: new Set<string>(doc.personaOrder ?? []),
		organizationLevelOrder: new Set<string>(doc.organizationLevelOrder ?? []),
		locationPropertyOrder: new Set<string>(doc.locationPropertyOrder ?? []),
		automationOrder: new Set<string>(doc.automationOrder ?? []),
		automationItemOrder: new AutomationMembers(doc),
		casePropertyOrder,
		columnListOrder,
		columnDetailOrder,
		columnOwner,
		searchInputOrder,
		optionOrder,
		operationOrder,
		operationWrites,
		operationLinks,
		formLinkOrder,
	};
}

const moduleGroupKey = (parent: string | null): string => parent ?? "";

function placeModule(
	state: SequenceState,
	member: string,
	destinationParent: string | null,
	after: string | null | undefined,
	requireExisting = false,
): boolean {
	const currentParent = state.moduleParent.get(member);
	if (requireExisting && currentParent === undefined) return false;
	const destinationKey = moduleGroupKey(destinationParent);
	const destination =
		state.moduleSiblingOrder.get(destinationKey) ?? new Set<string>();
	if (!place(destination, member, after)) return false;
	if (currentParent !== undefined && currentParent !== destinationParent) {
		state.moduleSiblingOrder.get(moduleGroupKey(currentParent))?.delete(member);
	}
	state.moduleSiblingOrder.set(destinationKey, destination);
	state.moduleParent.set(member, destinationParent);
	return true;
}

function place(
	sequence: Set<string>,
	member: string,
	after: string | null | undefined,
	requireExisting = false,
): boolean {
	if (requireExisting && !sequence.has(member)) return false;
	if (after === member || (after != null && !sequence.has(after))) return false;
	sequence.add(member);
	return true;
}

function removeMember(sequence: Set<string> | undefined, member: string): void {
	sequence?.delete(member);
}

function seedOperation(
	state: SequenceState,
	formUuid: string,
	operation: NonNullable<
		BlueprintDoc["forms"][string]["caseOperations"]
	>[number],
): void {
	const key = operationKey(formUuid, operation.uuid);
	state.operationWrites.set(
		key,
		new Set<string>((operation.writes ?? []).map(caseWriteIdOf)),
	);
	state.operationLinks.set(
		key,
		new Set<string>((operation.links ?? []).map((link) => link.identifier)),
	);
}

/** Submission layout gives a child list to the form and each reachable
 * field with a control-order slot. Placing an answer changes none of those
 * slots. Follow the live screen parents, including earlier moves. */
function containingForm(
	state: SequenceState,
	uuid: string,
): string | undefined {
	let owner: string | undefined = uuid;
	const seen = new Set<string>();
	while (owner !== undefined && !seen.has(owner)) {
		if (state.formOwner.has(owner)) return owner;
		seen.add(owner);
		owner = state.fieldOwner.get(owner);
	}
	return undefined;
}

function removeFieldTree(state: SequenceState, fieldUuid: string): void {
	for (const child of state.fieldOrder.get(fieldUuid) ?? []) {
		removeFieldTree(state, child);
	}
	removeMember(
		state.fieldOrder.get(state.fieldOwner.get(fieldUuid) ?? ""),
		fieldUuid,
	);
	state.fieldOwner.delete(fieldUuid);
	state.fieldOrder.delete(fieldUuid);
	state.optionOrder.delete(fieldUuid);
}

function removeFormTree(state: SequenceState, formUuid: string): void {
	for (const fieldUuid of state.fieldOrder.get(formUuid) ?? []) {
		removeFieldTree(state, fieldUuid);
	}
	removeMember(
		state.formOrder.get(state.formOwner.get(formUuid) ?? ""),
		formUuid,
	);
	state.formOwner.delete(formUuid);
	state.fieldOrder.delete(formUuid);
	for (const operationUuid of state.operationOrder.get(formUuid) ??
		new Set<string>()) {
		const key = operationKey(formUuid, operationUuid);
		state.operationWrites.delete(key);
		state.operationLinks.delete(key);
	}
	state.operationOrder.delete(formUuid);
	state.formLinkOrder.delete(formUuid);
}

function removeModuleTree(state: SequenceState, moduleUuid: string): void {
	if (
		(state.moduleSiblingOrder.get(moduleGroupKey(moduleUuid))?.size ?? 0) > 0
	) {
		return;
	}
	for (const formUuid of state.formOrder.get(moduleUuid) ?? []) {
		removeFormTree(state, formUuid);
	}
	const parent = state.moduleParent.get(moduleUuid);
	if (parent !== undefined) {
		const key = moduleGroupKey(parent);
		state.moduleSiblingOrder.get(key)?.delete(moduleUuid);
	}
	state.moduleParent.delete(moduleUuid);
	state.moduleSiblingOrder.delete(moduleGroupKey(moduleUuid));
	state.formOrder.delete(moduleUuid);
	state.columnListOrder.delete(moduleUuid);
	state.columnDetailOrder.delete(moduleUuid);
	state.searchInputOrder.delete(moduleUuid);
	state.columnOwner.clearOwner(moduleUuid);
}

function issue(
	mutation: Mutation,
	mutationIndex: number,
	collection: string,
	anchor: string | null | undefined,
): MutationSequenceAdmissionIssue {
	return {
		mutationIndex,
		mutationKind: mutation.kind,
		collection,
		anchor: anchor ?? "(first)",
	};
}

/**
 * Simulate every sequence membership over the complete batch and return the
 * first declared neighbor that is missing, self-referential, or belongs to a
 * different collection. Omitted optional anchors are intentional append.
 */
export function mutationSequenceAdmissionIssue(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): MutationSequenceAdmissionIssue | undefined {
	return sequenceAdmissionIndex(doc)(mutations);
}

export function sequenceAdmissionIndex(doc: BlueprintDoc) {
	const state = stateFromDoc(doc);
	const convertedOptions = convertedOptionsIn(doc);
	function check(
		mutation: Mutation,
		mutationIndex: number,
	): MutationSequenceAdmissionIssue | undefined {
		const converted = convertedOptions(mutation);
		switch (mutation.kind) {
			case "addModule":
				if (
					!placeModule(
						state,
						mutation.module.uuid,
						mutation.module.parentModuleUuid ?? null,
						mutation.after,
					)
				) {
					return issue(mutation, mutationIndex, "modules", mutation.after);
				}
				state.formOrder.set(mutation.module.uuid, new Set());
				if (mutation.module.caseListConfig !== undefined) {
					const config = mutation.module.caseListConfig;
					state.columnListOrder.set(
						mutation.module.uuid,
						new Set<string>(config.listColumnOrder),
					);
					state.columnDetailOrder.set(
						mutation.module.uuid,
						new Set<string>(config.detailColumnOrder),
					);
					state.searchInputOrder.set(
						mutation.module.uuid,
						new Set<string>(config.searchInputs.map((input) => input.uuid)),
					);
					for (const column of config.columns) {
						state.columnOwner.set(column.uuid, mutation.module.uuid);
					}
				}
				break;
			case "removeModule":
				removeModuleTree(state, mutation.uuid);
				break;
			case "moveModule":
				if (
					!placeModule(
						state,
						mutation.uuid,
						Object.hasOwn(mutation, "parentModuleUuid")
							? (mutation.parentModuleUuid ?? null)
							: (state.moduleParent.get(mutation.uuid) ?? null),
						mutation.after,
						true,
					)
				) {
					return issue(mutation, mutationIndex, "modules", mutation.after);
				}
				break;
			case "renameModule":
			case "setModuleMedia":
			case "setCaseListMenuItem":
			case "addCalculatedSort":
			case "updateCalculatedSort":
			case "removeCalculatedSort":
			case "setCaseListMeta":
				break;
			case "updateModule":
				if (mutation.patch.caseListConfig === null) {
					state.columnListOrder.delete(mutation.uuid);
					state.columnDetailOrder.delete(mutation.uuid);
					state.searchInputOrder.delete(mutation.uuid);
					state.columnOwner.clearOwner(mutation.uuid);
				}
				if (mutation.ensureCaseListConfig) {
					state.columnListOrder.set(
						mutation.uuid,
						state.columnListOrder.get(mutation.uuid) ?? new Set<string>(),
					);
					state.columnDetailOrder.set(
						mutation.uuid,
						state.columnDetailOrder.get(mutation.uuid) ?? new Set<string>(),
					);
					state.searchInputOrder.set(
						mutation.uuid,
						state.searchInputOrder.get(mutation.uuid) ?? new Set<string>(),
					);
				}
				break;
			case "addForm": {
				const order =
					state.formOrder.get(mutation.moduleUuid) ?? new Set<string>();
				if (!place(order, mutation.form.uuid, mutation.after)) {
					return issue(
						mutation,
						mutationIndex,
						`module ${mutation.moduleUuid} forms`,
						mutation.after,
					);
				}
				state.formOrder.set(mutation.moduleUuid, order);
				state.formOwner.set(mutation.form.uuid, mutation.moduleUuid);
				state.fieldOrder.set(mutation.form.uuid, new Set());
				const operations = mutation.form.caseOperations ?? [];
				state.operationOrder.set(
					mutation.form.uuid,
					new Set<string>(operations.map((operation) => operation.uuid)),
				);
				for (const operation of operations) {
					seedOperation(state, mutation.form.uuid, operation);
				}
				state.formLinkOrder.set(
					mutation.form.uuid,
					new Set<string>(
						(mutation.form.formLinks ?? []).map((link) => link.uuid),
					),
				);
				break;
			}
			case "removeForm":
				removeFormTree(state, mutation.uuid);
				break;
			case "moveForm": {
				const currentOwner = state.formOwner.get(mutation.uuid);
				const target =
					state.formOrder.get(mutation.toModuleUuid) ?? new Set<string>();
				if (!place(target, mutation.uuid, mutation.after)) {
					return issue(
						mutation,
						mutationIndex,
						`module ${mutation.toModuleUuid} forms`,
						mutation.after,
					);
				}
				if (
					currentOwner !== undefined &&
					currentOwner !== mutation.toModuleUuid
				) {
					removeMember(state.formOrder.get(currentOwner), mutation.uuid);
				}
				state.formOrder.set(mutation.toModuleUuid, target);
				state.formOwner.set(mutation.uuid, mutation.toModuleUuid);
				break;
			}
			case "renameForm":
			case "setFormMedia":
			case "holdPlacements":
				break;
			case "updateForm": {
				const change = mutation.caseOperationChange;
				if (change !== undefined) {
					const order =
						state.operationOrder.get(mutation.uuid) ?? new Set<string>();
					state.operationOrder.set(mutation.uuid, order);
					if (change.operation === "add") {
						order.add(change.value.uuid);
						seedOperation(state, mutation.uuid, change.value);
					} else {
						removeMember(order, change.uuid);
						const key = operationKey(mutation.uuid, change.uuid);
						state.operationWrites.delete(key);
						state.operationLinks.delete(key);
					}
				}
				const patch = mutation.caseOperationPatch;
				if (patch === undefined) break;
				const key = operationKey(mutation.uuid, patch.uuid);
				switch (patch.operation) {
					case "update":
						break;
					case "add-write": {
						const order = state.operationWrites.get(key) ?? new Set<string>();
						if (
							!place(
								order,
								caseWriteIdOf(patch.value),
								patch.after == null ? patch.after : caseWriteKeyId(patch.after),
							)
						) {
							return issue(
								mutation,
								mutationIndex,
								`case operation ${patch.uuid} writes`,
								patch.after?.property,
							);
						}
						state.operationWrites.set(key, order);
						break;
					}
					case "update-write":
						break;
					case "remove-write":
						removeMember(
							state.operationWrites.get(key),
							caseWriteKeyId(patch.key),
						);
						break;
					case "move-write": {
						const order = state.operationWrites.get(key) ?? new Set<string>();
						if (
							!place(
								order,
								caseWriteKeyId(patch.key),
								patch.after === null ? null : caseWriteKeyId(patch.after),
								true,
							)
						) {
							return issue(
								mutation,
								mutationIndex,
								`case operation ${patch.uuid} writes`,
								patch.after?.property,
							);
						}
						state.operationWrites.set(key, order);
						break;
					}
					case "add-link": {
						const order = state.operationLinks.get(key) ?? new Set<string>();
						if (!place(order, patch.value.identifier, patch.after)) {
							return issue(
								mutation,
								mutationIndex,
								`case operation ${patch.uuid} links`,
								patch.after,
							);
						}
						state.operationLinks.set(key, order);
						break;
					}
					case "update-link":
						break;
					case "remove-link":
						removeMember(state.operationLinks.get(key), patch.identifier);
						break;
					case "move-link": {
						const order = state.operationLinks.get(key) ?? new Set<string>();
						if (!place(order, patch.identifier, patch.after, true)) {
							return issue(
								mutation,
								mutationIndex,
								`case operation ${patch.uuid} links`,
								patch.after,
							);
						}
						state.operationLinks.set(key, order);
						break;
					}
					case "move": {
						const order =
							state.operationOrder.get(mutation.uuid) ?? new Set<string>();
						if (!place(order, patch.uuid, patch.after, true)) {
							return issue(
								mutation,
								mutationIndex,
								`form ${mutation.uuid} case operations`,
								patch.after,
							);
						}
						state.operationOrder.set(mutation.uuid, order);
						break;
					}
				}
				break;
			}
			case "addField": {
				const order =
					state.fieldOrder.get(mutation.parentUuid) ?? new Set<string>();
				if (!place(order, mutation.field.uuid, mutation.after)) {
					return issue(
						mutation,
						mutationIndex,
						`parent ${mutation.parentUuid} fields`,
						mutation.after,
					);
				}
				state.fieldOrder.set(mutation.parentUuid, order);
				state.fieldOwner.set(mutation.field.uuid, mutation.parentUuid);
				if (isContainer(mutation.field)) {
					state.fieldOrder.set(mutation.field.uuid, new Set());
				}
				if (
					"optionsSource" in mutation.field &&
					mutation.field.optionsSource.kind === "inline"
				) {
					state.optionOrder.set(
						mutation.field.uuid,
						new Set<string>(
							mutation.field.optionsSource.options.map((option) => option.uuid),
						),
					);
				}
				break;
			}
			case "removeField":
				removeFieldTree(state, mutation.uuid);
				break;
			case "moveField": {
				if (mutation.where === "submission") {
					const form = containingForm(state, mutation.uuid);
					if (
						mutation.after !== null ||
						form === undefined ||
						!state.fieldOwner.has(mutation.uuid) ||
						(mutation.toParentUuid !== form &&
							(!state.fieldOrder.has(mutation.toParentUuid) ||
								containingForm(state, mutation.toParentUuid) !== form))
					)
						return issue(
							mutation,
							mutationIndex,
							`submitted values of ${mutation.toParentUuid}`,
							mutation.after,
						);
					break;
				}
				const currentOwner = state.fieldOwner.get(mutation.uuid);
				const target =
					state.fieldOrder.get(mutation.toParentUuid) ?? new Set<string>();
				if (!place(target, mutation.uuid, mutation.after)) {
					return issue(
						mutation,
						mutationIndex,
						`parent ${mutation.toParentUuid} fields`,
						mutation.after,
					);
				}
				if (
					currentOwner !== undefined &&
					currentOwner !== mutation.toParentUuid
				) {
					removeMember(state.fieldOrder.get(currentOwner), mutation.uuid);
				}
				state.fieldOrder.set(mutation.toParentUuid, target);
				state.fieldOwner.set(mutation.uuid, mutation.toParentUuid);
				break;
			}
			case "updateField":
				if ("optionsSource" in mutation.patch) {
					const source = mutation.patch.optionsSource;
					if (source?.kind === "inline") {
						state.optionOrder.set(
							mutation.uuid,
							new Set<string>(source.options.map((option) => option.uuid)),
						);
					} else {
						state.optionOrder.delete(mutation.uuid);
					}
				}
				break;
			case "convertField":
				if (converted?.kind === "inline") {
					state.optionOrder.set(
						mutation.uuid,
						new Set<string>(converted.options.map((option) => option.uuid)),
					);
				} else if (converted !== undefined) {
					state.optionOrder.delete(mutation.uuid);
				}
				break;
			case "setFieldMedia":
				break;
			case "addOption": {
				const order =
					state.optionOrder.get(mutation.fieldUuid) ?? new Set<string>();
				if (!place(order, mutation.option.uuid, mutation.after)) {
					return issue(
						mutation,
						mutationIndex,
						`field ${mutation.fieldUuid} options`,
						mutation.after,
					);
				}
				state.optionOrder.set(mutation.fieldUuid, order);
				break;
			}
			case "removeOption":
				removeMember(state.optionOrder.get(mutation.fieldUuid), mutation.uuid);
				break;
			case "moveOption": {
				const order =
					state.optionOrder.get(mutation.fieldUuid) ?? new Set<string>();
				if (!place(order, mutation.uuid, mutation.after, true)) {
					return issue(
						mutation,
						mutationIndex,
						`field ${mutation.fieldUuid} options`,
						mutation.after,
					);
				}
				state.optionOrder.set(mutation.fieldUuid, order);
				break;
			}
			case "updateOption":
				break;
			case "addColumn": {
				const list =
					state.columnListOrder.get(mutation.moduleUuid) ?? new Set<string>();
				if (!place(list, mutation.column.uuid, mutation.afterInList)) {
					return issue(
						mutation,
						mutationIndex,
						`module ${mutation.moduleUuid} results columns`,
						mutation.afterInList,
					);
				}
				const detail =
					state.columnDetailOrder.get(mutation.moduleUuid) ?? new Set<string>();
				if (!place(detail, mutation.column.uuid, mutation.afterInDetail)) {
					return issue(
						mutation,
						mutationIndex,
						`module ${mutation.moduleUuid} details columns`,
						mutation.afterInDetail,
					);
				}
				state.columnListOrder.set(mutation.moduleUuid, list);
				state.columnDetailOrder.set(mutation.moduleUuid, detail);
				state.columnOwner.set(mutation.column.uuid, mutation.moduleUuid);
				break;
			}
			case "removeColumn": {
				const owner = state.columnOwner.get(mutation.uuid);
				if (owner !== undefined) {
					removeMember(state.columnListOrder.get(owner), mutation.uuid);
					removeMember(state.columnDetailOrder.get(owner), mutation.uuid);
				}
				state.columnOwner.delete(mutation.uuid);
				break;
			}
			case "moveColumn": {
				const order =
					mutation.surface === "list"
						? (state.columnListOrder.get(mutation.moduleUuid) ??
							new Set<string>())
						: (state.columnDetailOrder.get(mutation.moduleUuid) ??
							new Set<string>());
				if (!place(order, mutation.uuid, mutation.after, true)) {
					return issue(
						mutation,
						mutationIndex,
						`module ${mutation.moduleUuid} ${mutation.surface} columns`,
						mutation.after,
					);
				}
				if (mutation.surface === "list") {
					state.columnListOrder.set(mutation.moduleUuid, order);
				} else {
					state.columnDetailOrder.set(mutation.moduleUuid, order);
				}
				break;
			}
			case "updateColumn":
				break;
			case "addSearchInput": {
				const order =
					state.searchInputOrder.get(mutation.moduleUuid) ?? new Set<string>();
				if (!place(order, mutation.searchInput.uuid, mutation.after)) {
					return issue(
						mutation,
						mutationIndex,
						`module ${mutation.moduleUuid} Search inputs`,
						mutation.after,
					);
				}
				state.searchInputOrder.set(mutation.moduleUuid, order);
				break;
			}
			case "removeSearchInput":
				removeMember(
					state.searchInputOrder.get(mutation.moduleUuid),
					mutation.uuid,
				);
				break;
			case "moveSearchInput": {
				const order =
					state.searchInputOrder.get(mutation.moduleUuid) ?? new Set<string>();
				if (!place(order, mutation.uuid, mutation.after, true)) {
					return issue(
						mutation,
						mutationIndex,
						`module ${mutation.moduleUuid} Search inputs`,
						mutation.after,
					);
				}
				state.searchInputOrder.set(mutation.moduleUuid, order);
				break;
			}
			case "updateSearchInput":
				break;
			case "addFormLink": {
				const order =
					state.formLinkOrder.get(mutation.formUuid) ?? new Set<string>();
				if (!place(order, mutation.link.uuid, mutation.after)) {
					return issue(
						mutation,
						mutationIndex,
						`form ${mutation.formUuid} links`,
						mutation.after,
					);
				}
				state.formLinkOrder.set(mutation.formUuid, order);
				break;
			}
			case "removeFormLink":
				removeMember(state.formLinkOrder.get(mutation.formUuid), mutation.uuid);
				break;
			case "moveFormLink": {
				const order =
					state.formLinkOrder.get(mutation.formUuid) ?? new Set<string>();
				if (!place(order, mutation.uuid, mutation.after, true)) {
					return issue(
						mutation,
						mutationIndex,
						`form ${mutation.formUuid} links`,
						mutation.after,
					);
				}
				state.formLinkOrder.set(mutation.formUuid, order);
				break;
			}
			case "updateFormLink":
			// The otherwise is one slot, in no sequence. A conversion keeps the
			// link's uuid: the destination's `removeFormLink` takes it out of
			// the form's links before the `setFormOtherwise` that holds it, and
			// an otherwise's link is in no order, so an `addFormLink` of its
			// uuid after the slot is cleared places it like any new link.
			case "setFormOtherwise":
				break;
			case "addUserProperty":
				if (
					!place(
						state.userPropertyOrder,
						mutation.property.uuid,
						mutation.after,
					)
				) {
					return issue(
						mutation,
						mutationIndex,
						"worker information",
						mutation.after,
					);
				}
				break;
			case "removeUserProperty":
				removeMember(state.userPropertyOrder, mutation.uuid);
				break;
			case "updateUserProperty":
				break;
			case "addUserType":
				if (
					!place(state.userTypeOrder, mutation.userType.uuid, mutation.after)
				) {
					return issue(mutation, mutationIndex, "user types", mutation.after);
				}
				break;
			case "removeUserType":
				removeMember(state.userTypeOrder, mutation.uuid);
				break;
			case "updateUserType":
				break;
			case "addPersona":
				if (!place(state.personaOrder, mutation.persona.uuid, mutation.after)) {
					return issue(mutation, mutationIndex, "personas", mutation.after);
				}
				break;
			case "removePersona":
				removeMember(state.personaOrder, mutation.uuid);
				break;
			case "updatePersona":
				break;
			case "addOrganizationLevel":
				if (
					!place(
						state.organizationLevelOrder,
						mutation.level.uuid,
						mutation.after,
					)
				) {
					return issue(
						mutation,
						mutationIndex,
						"organization levels",
						mutation.after,
					);
				}
				break;
			case "removeOrganizationLevel":
				removeMember(state.organizationLevelOrder, mutation.uuid);
				break;
			case "updateOrganizationLevel":
				break;
			case "addLocationProperty":
				if (
					!place(
						state.locationPropertyOrder,
						mutation.property.uuid,
						mutation.after,
					)
				) {
					return issue(
						mutation,
						mutationIndex,
						"place information",
						mutation.after,
					);
				}
				break;
			case "removeLocationProperty":
				removeMember(state.locationPropertyOrder, mutation.uuid);
				break;
			case "updateLocationProperty":
				break;
			case "addAutomation": {
				if (
					!place(
						state.automationOrder,
						mutation.automation.uuid,
						mutation.after,
					)
				) {
					return issue(mutation, mutationIndex, "automations", mutation.after);
				}
				state.automationItemOrder.add(mutation.automation);
				break;
			}
			case "removeAutomation":
				removeMember(state.automationOrder, mutation.uuid);
				state.automationItemOrder.delete(mutation.uuid);
				break;
			case "moveAutomation":
				if (
					!place(state.automationOrder, mutation.uuid, mutation.after, true)
				) {
					return issue(mutation, mutationIndex, "automations", mutation.after);
				}
				break;
			case "setAutomationSchedule":
				state.automationItemOrder.schedule(mutation.uuid, mutation.schedule);
				break;
			case "editAutomationItem": {
				const edit = mutation.edit;
				const order = state.automationItemOrder.get(
					mutation.automationUuid,
					edit.collection,
				);
				if (order === undefined) {
					return issue(
						mutation,
						mutationIndex,
						`automation ${edit.collection}`,
						null,
					);
				}
				if (edit.operation === "add") {
					if (!place(order, edit.value.uuid, edit.after)) {
						return issue(
							mutation,
							mutationIndex,
							`automation ${edit.collection}`,
							edit.after,
						);
					}
				} else if (edit.operation === "remove") {
					removeMember(order, edit.uuid);
				} else if (edit.operation === "move") {
					if (!place(order, edit.uuid, edit.after, true)) {
						return issue(
							mutation,
							mutationIndex,
							`automation ${edit.collection}`,
							edit.after,
						);
					}
				}
				break;
			}
			case "updateAutomation":
			case "updateAutomationSchedule":
				break;
			case "addEntryPoint":
			case "updateEntryPoint":
			case "removeEntryPoint":
			case "setAppName":
			case "setConnectRoles":
			case "setAppLogo":
			case "setAppSettings":
			case "relabelSourceLanguage":
			case "addLanguage":
			case "removeLanguage":
			case "rebindLanguageCodes":
			case "rebaseSourceLanguage":
			case "setProjectLanguageDirection":
			case "moveLanguage":
			case "setDefaultLanguage":
			case "setTranslation":
			case "reviewTranslation":
			case "renameCaseProperties":
				break;
			case "declareCaseType":
				state.casePropertyOrder.set(mutation.caseType, new Set());
				break;
			case "retireCaseType":
				state.casePropertyOrder.delete(mutation.caseType);
				break;
			case "addCaseProperty": {
				const order = state.casePropertyOrder.get(mutation.caseType);
				if (
					order === undefined ||
					!place(order, mutation.property.name, mutation.after)
				) {
					return issue(
						mutation,
						mutationIndex,
						`case type ${mutation.caseType} properties`,
						mutation.after,
					);
				}
				break;
			}
			case "moveCaseProperty": {
				const order = state.casePropertyOrder.get(mutation.caseType);
				if (!order || !place(order, mutation.property, mutation.after, true))
					return issue(
						mutation,
						mutationIndex,
						`case type ${mutation.caseType} properties`,
						mutation.after,
					);
				break;
			}
			case "setCaseProperty": {
				const order = state.casePropertyOrder.get(mutation.caseType);
				order?.add(mutation.property.name);
				break;
			}
			case "setCaseTypeMeta":
				break;
			case "removeCaseProperty":
				removeMember(
					state.casePropertyOrder.get(mutation.caseType),
					mutation.property,
				);
				break;
			default:
				assertNever(mutation, "mutationSequenceAdmissionIssue");
		}
		return undefined;
	}
	return admissionIndex(check);
}
