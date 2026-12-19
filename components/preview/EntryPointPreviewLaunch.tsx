"use client";

import { useId, useMemo, useRef, useState } from "react";
import { v4 } from "uuid";
import { Button } from "@/components/shadcn/button";
import { Field, FieldDescription, FieldLabel } from "@/components/shadcn/field";
import { Input } from "@/components/shadcn/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { entrySelectionKey, type Uuid, uuidSchema } from "@/lib/domain";
import { loadCasesAction } from "@/lib/preview/engine/caseActions";
import type {
	LoadCasesResult,
	ParentCaseSelection,
} from "@/lib/preview/engine/caseDataBindingTypes";
import { decodeCaseReply } from "@/lib/preview/engine/casePropertyTransport";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import { loadEntryPointOtherCasesAction } from "@/lib/preview/entryPointLaunchAction";
import { useCaseDataRevision } from "@/lib/preview/hooks/caseDataInvalidation";
import {
	useEditEndpointArguments,
	useEntryPointLaunch,
	useEntryPointPreviewSetup,
} from "@/lib/preview/hooks/useEntryPointLaunch";
import { useReloadableResource } from "@/lib/preview/hooks/useReloadableResource";
import {
	useAppId,
	usePreviewDevice,
	usePreviewPersonaUuid,
	usePreviewPlatformRules,
	useProjectScopeEpoch,
} from "@/lib/session/hooks";

interface ChosenArgument {
	readonly caseId: string;
	readonly ordinal: string;
}

const CASES_CLEARED =
	"The app or its cases changed since these cases were chosen, so we cleared them. You can choose them again.";

interface ArgumentDraft {
	readonly id: Uuid;
	readonly editRevision: Uuid;
}

export function EntryPointPreviewLaunch({
	entryPointUuid,
}: {
	entryPointUuid: Uuid;
}) {
	const { item, personas, requirements, creations } =
		useEntryPointPreviewSetup(entryPointUuid);
	const currentPersona = usePreviewPersonaUuid();
	const [persona, setPersona] = useState(currentPersona ?? "me");
	const [selections, setSelections] = useState<
		Record<string, readonly ChosenArgument[]>
	>({});
	const [drafts, setDrafts] = useState<Record<string, ArgumentDraft>>({});
	const argumentRun = useRef<Uuid | undefined>(undefined);
	const editing = useRef(false);
	const [newIds, setNewIds] = useState<Record<string, string>>({});
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState<string>();
	const launch = useEntryPointLaunch();
	const rules = usePreviewPlatformRules();
	const editArguments = useEditEndpointArguments(
		entryPointUuid,
		persona === "me" ? undefined : persona,
	);

	/** Forget the cases listed for several-case arguments whose server draft
	 *  no longer answers, so the next case chosen begins a new draft. */
	function forgetDrafts(keys: readonly string[]) {
		const forgotten = new Set(keys);
		const remaining = Object.keys(drafts).filter((key) => !forgotten.has(key));
		if (remaining.length === 0) argumentRun.current = undefined;
		setDrafts((previous) =>
			Object.fromEntries(
				Object.entries(previous).filter(([key]) => !forgotten.has(key)),
			),
		);
		setSelections((previous) =>
			Object.fromEntries(
				Object.entries(previous).filter(([key]) => !forgotten.has(key)),
			),
		);
	}

	async function editSelection(
		requirement: { moduleUuid: Uuid; selectionUuid?: Uuid },
		multiple: boolean,
		edit:
			| { kind: "append"; caseId: string }
			| { kind: "remove"; ordinal: string },
	) {
		const { moduleUuid } = requirement;
		const key = entrySelectionKey(requirement);
		if (!multiple) {
			setSelections((previous) => ({
				...previous,
				[key]:
					edit.kind === "append" ? [{ caseId: edit.caseId, ordinal: "1" }] : [],
			}));
			return;
		}
		if (editing.current) return;
		editing.current = true;
		setPending(true);
		setMessage(undefined);
		const run = argumentRun.current ?? uuidSchema.parse(v4());
		argumentRun.current = run;
		try {
			let draft = drafts[key];
			if (!draft) {
				const started = await editArguments(moduleUuid, run, { kind: "begin" });
				if (started.kind === "refused") {
					if ("reason" in started) forgetDrafts([key]);
					setMessage(started.message);
					return;
				}
				draft = {
					id: started.selection.id,
					editRevision: started.selection.editRevision,
				};
				setDrafts((previous) => ({
					...previous,
					[key]: {
						id: started.selection.id,
						editRevision: started.selection.editRevision,
					},
				}));
			}
			const saved = await editArguments(
				moduleUuid,
				run,
				edit.kind === "append"
					? { ...draft, kind: "append", caseIds: [edit.caseId] }
					: { ...draft, kind: "remove", ordinal: edit.ordinal },
			);
			if (saved.kind === "refused") {
				if ("reason" in saved) {
					forgetDrafts([key]);
					setMessage(CASES_CLEARED);
				} else setMessage(saved.message);
				return;
			}
			const ordinal = saved.selection.appendedAt;
			setDrafts((previous) => ({
				...previous,
				[key]: {
					id: saved.selection.id,
					editRevision: saved.selection.editRevision,
				},
			}));
			setSelections((previous) => ({
				...previous,
				[key]:
					edit.kind === "remove"
						? (previous[key] ?? []).filter(
								(row) => row.ordinal !== edit.ordinal,
							)
						: ordinal === undefined
							? (previous[key] ?? [])
							: [...(previous[key] ?? []), { caseId: edit.caseId, ordinal }],
			}));
		} catch {
			/* The change may have reached the server before its answer was
			 * lost: the draft's revision is no longer one this panel holds. */
			forgetDrafts([key]);
			setMessage(
				"We could not update these cases, so we cleared them. You can choose them again.",
			);
		} finally {
			editing.current = false;
			setPending(false);
		}
	}

	const id = useId();
	if (!item || !requirements) return null;
	return (
		<div className="space-y-4">
			<Field>
				<FieldLabel htmlFor={id}>Preview worker</FieldLabel>
				<Select
					value={persona}
					onValueChange={(value) => {
						if (value) {
							setPersona(value);
							setSelections({});
							setDrafts({});
							argumentRun.current = undefined;
							setNewIds({});
							setMessage(undefined);
						}
					}}
					disabled={pending}
				>
					<SelectTrigger id={id}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="me">Me</SelectItem>
						{personas.map((persona) => (
							<SelectItem key={persona.uuid} value={persona.uuid}>
								{persona.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<FieldDescription>
					Preview uses this worker’s cases, including ones they chose from a
					search.
				</FieldDescription>
			</Field>
			{creations.map((creation) => (
				<Field key={creation.operationUuid}>
					<FieldLabel htmlFor={`${id}-${creation.operationUuid}`}>
						New {creation.caseType} case ID
					</FieldLabel>
					<Input
						id={`${id}-${creation.operationUuid}`}
						disabled={pending}
						value={newIds[creation.operationUuid] ?? ""}
						onChange={(event) =>
							setNewIds({
								...newIds,
								[creation.operationUuid]: event.target.value,
							})
						}
					/>
				</Field>
			))}
			{requirements.map((requirement) => {
				const key = entrySelectionKey(requirement);
				const parentType = requirement.parentCaseType;
				const multiple = requirement.cardinality === "multiple";
				const parentIds = requirement.parentModuleUuid
					? [
							...new Set(
								(selections[requirement.parentModuleUuid] ?? []).map(
									({ caseId }) => caseId,
								),
							),
						]
					: undefined;
				return (
					<EntryPointCasePicker
						key={`${entryPointUuid}:${persona}:${key}`}
						moduleUuid={requirement.moduleUuid}
						caseTypes={requirement.caseTypes}
						multiple={multiple}
						name={requirement.name}
						personaUuid={persona === "me" ? undefined : persona}
						selected={selections[key] ?? []}
						disabled={pending || (multiple && !rules.severalCaseSelection)}
						parentCase={
							parentType && parentIds
								? { caseType: parentType, caseIds: parentIds }
								: undefined
						}
						onAppend={(caseId) =>
							editSelection(requirement, multiple, {
								kind: "append",
								caseId,
							})
						}
						onRemove={(ordinal) =>
							editSelection(requirement, multiple, {
								kind: "remove",
								ordinal,
							})
						}
					/>
				);
			})}
			{message && (
				<p role="alert" className="text-sm text-destructive">
					{message}
				</p>
			)}
			<Button
				disabled={
					pending ||
					creations.some((row) => !newIds[row.operationUuid]?.trim()) ||
					requirements.some(
						(requirement) =>
							!selections[entrySelectionKey(requirement)]?.length,
					)
				}
				onClick={async () => {
					setPending(true);
					setMessage(undefined);
					try {
						const result = await launch(
							entryPointUuid,
							requirements.map((requirement) => {
								const key = entrySelectionKey(requirement);
								const { moduleUuid, selectionUuid } = requirement;
								return {
									moduleUuid,
									...(selectionUuid && { selectionUuid }),
									...(drafts[key]
										? { argumentDraft: drafts[key] }
										: {
												caseIds: (selections[key] ?? []).map(
													({ caseId }) => caseId,
												),
											}),
								};
							}),
							persona === "me" ? undefined : persona,
							creations.map((row) => ({
								operationUuid: row.operationUuid,
								caseId: newIds[row.operationUuid] ?? "",
							})),
							undefined,
							argumentRun.current,
						);
						if (result.kind === "refused") {
							if (
								result.reason === "arguments-changed" &&
								Object.keys(drafts).length > 0
							) {
								forgetDrafts(Object.keys(drafts));
								setMessage(CASES_CLEARED);
							} else setMessage(result.message);
						}
					} catch {
						setMessage("We could not open this entry point. Try again.");
					} finally {
						setPending(false);
					}
				}}
			>
				{pending ? "Opening Preview" : "Test in Preview"}
			</Button>
		</div>
	);
}

interface EntryPointCasePickerProps {
	moduleUuid: Uuid;
	caseTypes: readonly string[];
	multiple: boolean;
	name: string;
	personaUuid?: string;
	selected: readonly ChosenArgument[];
	parentCase?: ParentCaseSelection;
	disabled: boolean;
	onAppend: (caseId: string) => Promise<void>;
	onRemove: (ordinal: string) => Promise<void>;
}
function EntryPointCasePicker(props: EntryPointCasePickerProps) {
	const [type, setType] = useState<string>();
	const caseType =
		type && props.caseTypes.includes(type) ? type : props.caseTypes[0];
	const label = useId();
	return (
		<>
			{props.caseTypes.length > 1 && (
				<Field>
					<FieldLabel htmlFor={label}>{props.name} case type</FieldLabel>
					<Select
						value={caseType}
						onValueChange={(value) => setType(value ?? undefined)}
						disabled={props.disabled}
					>
						<SelectTrigger id={label}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{props.caseTypes.map((caseType) => (
								<SelectItem key={caseType} value={caseType}>
									{caseType}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
			)}
			<EndpointCasesOfType key={caseType} {...props} caseType={caseType} />
		</>
	);
}

function EndpointCasesOfType(
	props: EntryPointCasePickerProps & { caseType: string },
) {
	const appId = useAppId();
	const epoch = useProjectScopeEpoch();
	const id = useId();
	const [page, setPage] = useState(0);
	const parentKey = JSON.stringify(props.parentCase);
	/* A claimed case is a case row the worker's restore holds, so the picker
	 * offers it like any other; a claim's write reads the picker again. */
	const caseDataRevision = useCaseDataRevision(appId, props.caseType);
	const device = usePreviewDevice();
	const reloadToken = useMemo(
		() => [
			appId,
			epoch,
			props.caseType,
			props.personaUuid,
			parentKey,
			page,
			caseDataRevision,
			device.platform,
		],
		[
			appId,
			epoch,
			props.caseType,
			props.personaUuid,
			parentKey,
			page,
			caseDataRevision,
			device.platform,
		],
	);
	type State = LoadCasesResult | { kind: "loading" };
	const { state, reload } = useReloadableResource<State>({
		prepare: () =>
			appId
				? {
						fetch: () =>
							loadCasesAction({
								appId,
								caseType: props.caseType,
								personaUuid: props.personaUuid,
								parentCase: props.parentCase,
								page: { offset: page * 50, limit: 50 },
								device: withNavigationWidth(device),
							}),
					}
				: { notReady: { kind: "loading" } },
		loading: { kind: "loading" },
		toError: () => ({
			kind: "error",
			message: "We could not load these cases. Try again.",
		}),
		keepStale: () => false,
		reloadToken,
	});
	const rows = state.kind === "rows" ? state.rows : [];
	/* The Project's open cases of this type that the worker's restore does
	 * not hold: Web Apps claims one chosen here, and Android opens the form
	 * without its saved values, as each platform does with a case the
	 * worker's device lacks. */
	const platformRules = usePreviewPlatformRules();
	const [otherPage, setOtherPage] = useState(0);
	const otherReloadToken = useMemo(
		() => [...reloadToken, otherPage],
		[reloadToken, otherPage],
	);
	const { state: otherState } = useReloadableResource<State>({
		prepare: () =>
			appId
				? {
						fetch: () =>
							loadEntryPointOtherCasesAction({
								appId,
								caseType: props.caseType,
								personaUuid: props.personaUuid,
								parentCase: props.parentCase,
								page: { offset: otherPage * 50, limit: 50 },
								device: withNavigationWidth(device),
							}).then(decodeCaseReply),
					}
				: { notReady: { kind: "loading" } },
		loading: { kind: "loading" },
		toError: () => ({
			kind: "error",
			message: "We could not load these cases. Try again.",
		}),
		keepStale: () => false,
		reloadToken: otherReloadToken,
	});
	const otherRows = otherState.kind === "rows" ? otherState.rows : [];
	const otherId = useId();
	const names = new Map(
		[...rows, ...otherRows].map((row) => [row.case_id, row.case_name]),
	);
	return (
		<Field>
			<FieldLabel htmlFor={id}>{props.name} cases</FieldLabel>
			<Select
				value={null}
				disabled={
					props.disabled ||
					state.kind !== "rows" ||
					(!props.multiple && props.selected.length !== 0)
				}
				onValueChange={(value) => {
					if (typeof value === "string") void props.onAppend(value);
				}}
			>
				<SelectTrigger id={id}>
					<SelectValue
						placeholder={
							state.kind === "loading" ? "Loading cases" : "Choose a case"
						}
					/>
				</SelectTrigger>
				<SelectContent>
					{rows.map((row) => (
						<SelectItem key={row.case_id} value={row.case_id}>
							{row.case_name || row.case_id}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<FieldDescription>
				{props.multiple
					? "Cases open in the order you add them. A case can appear more than once."
					: "Choose one case."}
			</FieldDescription>
			{props.selected.length > 0 && (
				<ol className="space-y-1">
					{props.selected.map(({ caseId, ordinal }) => (
						<li
							key={ordinal}
							className="flex items-center justify-between gap-2"
						>
							<span className="text-sm break-all">
								{names.get(caseId) || caseId}
							</span>
							<Button
								variant="ghost"
								disabled={props.disabled}
								onClick={() => void props.onRemove(ordinal)}
							>
								Remove
							</Button>
						</li>
					))}
				</ol>
			)}
			{state.kind === "rows" && rows.length === 0 && (
				<p className="text-sm text-muted-foreground">
					No cases are available to this worker here.
				</p>
			)}
			{state.kind !== "rows" && state.kind !== "loading" && (
				<div role="alert">
					<p className="text-sm">
						{"message" in state ? state.message : "Sign in to load cases."}
					</p>
					<Button variant="ghost" onClick={() => void reload()}>
						Try again
					</Button>
				</div>
			)}
			<div className="flex gap-2">
				<Button
					variant="ghost"
					disabled={props.disabled || page === 0}
					onClick={() => setPage(page - 1)}
				>
					Previous cases
				</Button>
				<Button
					variant="ghost"
					disabled={props.disabled || rows.length < 50}
					onClick={() => setPage(page + 1)}
				>
					More cases
				</Button>
			</div>
			{otherRows.length > 0 || otherPage > 0 ? (
				<div className="space-y-2">
					<FieldLabel htmlFor={otherId}>
						Cases this worker doesn't have
					</FieldLabel>
					<Select
						value={null}
						disabled={
							props.disabled ||
							otherState.kind !== "rows" ||
							(!props.multiple && props.selected.length !== 0)
						}
						onValueChange={(value) => {
							if (typeof value === "string") void props.onAppend(value);
						}}
					>
						<SelectTrigger id={otherId}>
							<SelectValue placeholder="Choose a case" />
						</SelectTrigger>
						<SelectContent>
							{otherRows.map((row) => (
								<SelectItem key={row.case_id} value={row.case_id}>
									{row.case_name || row.case_id}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<FieldDescription>
						{platformRules.entryPointCaseNotHeld === "claimed"
							? "Choosing one claims it for this worker, as Web Apps does"
							: "The phone doesn't have these, so the form opens without their saved values"}
					</FieldDescription>
					<div className="flex gap-2">
						<Button
							variant="ghost"
							disabled={props.disabled || otherPage === 0}
							onClick={() => setOtherPage(otherPage - 1)}
						>
							Previous cases
						</Button>
						<Button
							variant="ghost"
							disabled={props.disabled || otherRows.length < 50}
							onClick={() => setOtherPage(otherPage + 1)}
						>
							More cases
						</Button>
					</div>
				</div>
			) : null}
		</Field>
	);
}
