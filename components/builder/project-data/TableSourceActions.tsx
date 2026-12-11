/**
 * The two actions that change where a table's content comes from, without
 * changing anything in CommCare HQ: Use the table from CommCare HQ, for a
 * table made in Nova that a publish put in a project space, and Create a
 * separate table, for a table every worker receives.
 *
 * Each opens a confirmation that reads the change as it stands on the server
 * (what it does to the table, the apps that read it, and the digest the
 * change is held to) and sends that digest back, so the change is made only
 * over what the person read; where the table, its readers or CommCare HQ's
 * table moved, the confirmation reads it again and shows the refusal beside
 * the action. A control a person can't use stays on screen and says who can.
 */
"use client";

import { type ReactNode, useEffect, useReducer, useRef, useState } from "react";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/shadcn/alert-dialog";
import { Button } from "@/components/shadcn/button";
import { Checkbox } from "@/components/shadcn/checkbox";
import { Input } from "@/components/shadcn/input";
import { Label } from "@/components/shadcn/label";
import { RadioGroup, RadioGroupItem } from "@/components/shadcn/radio-group";
import { Spinner } from "@/components/shadcn/spinner";
import {
	reviewSeparateTableAction,
	reviewUseHqTableAction,
	separateTableAction,
	takeHqTableAction,
} from "@/lib/deployment/managedDataActions";
import type { LookupTableSnapshot } from "@/lib/lookup/types";
import {
	CONFIRM_HQ_WORKBOOK_DOWNLOAD,
	KEEP_NOVA_TABLE,
	KEEP_ONE_TABLE,
	MANAGEMENT_NEEDS_ADMIN,
	REFRESH_NEEDS_EDITOR,
	SEPARATE_TABLE,
	SEPARATE_TABLE_CONFIRM,
	USE_HQ_TABLE,
	USE_HQ_TABLE_CHOOSE,
	USE_HQ_TABLE_CONFIRM,
} from "@/lib/publish/managedData";
import { useCanDelete, useProjectCanEdit } from "@/lib/session/hooks";
import type { ProjectDataWorkspace } from "./ProjectDataWorkspaceProvider";
import {
	appsStillListed,
	draftAfterReview,
	TAKE_HQ_TABLE_UNCHOSEN,
	type TableSourceReview,
	takeHqTablePending,
	takeHqTableReducer,
	takeHqTableWorking,
} from "./tableSourceModel";
import { useSelectedWorkbookUpload } from "./uploadSelectedLookupWorkbook";
import { useHqTableSourcesView, useManifestEntry } from "./useProjectData";

const TRANSPORT_FAILURE =
	"Nova couldn't reach this data table. Check your connection and try again.";

type Review = TableSourceReview;

export function TableSourceActions({
	table,
	workspace,
}: {
	table: LookupTableSnapshot;
	workspace: ProjectDataWorkspace;
}) {
	const hq = useManifestEntry(table.id)?.hq ?? table.hq;
	const sources = useHqTableSourcesView(table);
	const canEdit = useProjectCanEdit();
	const canDelete = useCanDelete();
	const [dialog, setDialog] = useState<"use" | "separate" | null>(null);
	const loaded = sources.state.kind === "data" ? sources.state.value : null;
	const offerUse = hq === undefined && (loaded?.sources.length ?? 0) > 0;

	const landed = async () => {
		setDialog(null);
		await Promise.all([
			workspace.reload(),
			workspace.reloadManifest(),
			sources.reload(),
		]);
	};

	return (
		<div
			data-table-source-actions
			className="mt-3 flex max-w-prose flex-col gap-1"
		>
			<div className="flex flex-wrap items-center gap-2">
				{offerUse && (
					<Button
						type="button"
						variant="outline"
						disabled={!canDelete}
						onClick={() => setDialog("use")}
					>
						{USE_HQ_TABLE}
					</Button>
				)}
				<Button
					type="button"
					variant="outline"
					disabled={!canEdit}
					onClick={() => setDialog("separate")}
				>
					{SEPARATE_TABLE}
				</Button>
			</div>
			{offerUse && !canDelete && (
				<p className="text-[12px] leading-snug text-nova-text-muted">
					{MANAGEMENT_NEEDS_ADMIN}
				</p>
			)}
			{!canEdit && (
				<p className="text-[12px] leading-snug text-nova-text-muted">
					{REFRESH_NEEDS_EDITOR}
				</p>
			)}
			{dialog === "use" && loaded !== null && (
				<UseHqTableDialog
					table={table}
					sources={loaded.sources}
					onCancel={() => setDialog(null)}
					onLanded={landed}
				/>
			)}
			{dialog === "separate" && (
				<SeparateTableDialog
					table={table}
					onCancel={() => setDialog(null)}
					onLanded={landed}
				/>
			)}
		</div>
	);
}

/**
 * One confirmation's frame: the title, the lines, the refusal and the two
 * buttons. `pending` is what it says under the title before a review is on
 * screen.
 */
function Confirmation({
	review,
	loadingTitle,
	pending,
	confirmLabel,
	cancelLabel,
	working,
	refusal,
	canConfirm,
	onCancel,
	onConfirm,
	children,
}: {
	review: Review | null;
	loadingTitle: string;
	pending: string;
	confirmLabel: string;
	cancelLabel: string;
	working: boolean;
	refusal: string | null;
	canConfirm: boolean;
	onCancel: () => void;
	onConfirm: () => void;
	children?: ReactNode;
}) {
	const [first, ...rest] = review?.lines ?? [];
	return (
		<AlertDialog open onOpenChange={(next) => !next && !working && onCancel()}>
			<AlertDialogContent data-table-source-dialog>
				<AlertDialogHeader>
					<AlertDialogTitle className="[overflow-wrap:anywhere]">
						{review?.title ?? loadingTitle}
					</AlertDialogTitle>
					<AlertDialogDescription>{first ?? pending}</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogBody className="space-y-3">
					{children}
					{rest.map((line) => (
						<p
							key={line}
							className="text-[13px] leading-relaxed text-nova-text-secondary [overflow-wrap:anywhere]"
						>
							{line}
						</p>
					))}
					{refusal !== null && (
						<p
							role="alert"
							className="text-[13px] leading-relaxed text-nova-rose"
						>
							{refusal}
						</p>
					)}
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel disabled={working} onClick={onCancel}>
						{cancelLabel}
					</AlertDialogCancel>
					<AlertDialogAction
						disabled={working || review === null || !canConfirm}
						onClick={(event) => {
							/* A refusal keeps the dialog open so its sentence lands
							 * beside the action; a change that landed closes it. */
							event.preventDefault();
							onConfirm();
						}}
					>
						{working && <Spinner className="size-4" />}
						{confirmLabel}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}

function UseHqTableDialog({
	table,
	sources,
	onCancel,
	onLanded,
}: {
	table: LookupTableSnapshot;
	sources: readonly {
		readonly server: string;
		readonly serverLabel: string;
		readonly domain: string;
		readonly connected: boolean;
	}[];
	onCancel: () => void;
	onLanded: () => Promise<void>;
}) {
	const [state, dispatch] = useReducer(
		takeHqTableReducer,
		TAKE_HQ_TABLE_UNCHOSEN,
	);
	const { chosen, review, refusal } = state;
	const working = takeHqTableWorking(state);
	const keyOf = (source: { server: string; domain: string }) =>
		`${source.server}\u0000${source.domain}`;
	const choiceOf = (key: string) =>
		sources.find((source) => keyOf(source) === key);

	/* Each answer is dispatched with the project space it read, and the
	 * reducer drops one the person has since moved off. */
	const read = async (key: string) => {
		const source = choiceOf(key);
		if (source === undefined) return;
		dispatch({ kind: "choose", key });
		try {
			const answer = await reviewUseHqTableAction(
				table.projectId,
				table.id,
				source.server,
				source.domain,
			);
			dispatch(
				answer.ok
					? { kind: "read", key, review: answer.review, refusal: null }
					: { kind: "read", key, review: null, refusal: answer.message },
			);
		} catch {
			dispatch({ kind: "read", key, review: null, refusal: TRANSPORT_FAILURE });
		}
	};

	const confirm = async () => {
		const key = chosen;
		const source = key === null ? undefined : choiceOf(key);
		if (key === null || source === undefined || review === null) return;
		dispatch({ kind: "confirm" });
		try {
			const answer = await takeHqTableAction(
				table.projectId,
				table.id,
				source.server,
				source.domain,
				review.reviewDigest,
			);
			if (answer.ok) {
				await onLanded();
				return;
			}
			if (answer.reason !== "review-moved") {
				dispatch({ kind: "confirmed", key, refusal: answer.message });
				return;
			}
			const again = await reviewUseHqTableAction(
				table.projectId,
				table.id,
				source.server,
				source.domain,
			);
			dispatch({
				kind: "confirmed",
				key,
				refusal: answer.message,
				review: again.ok ? again.review : null,
			});
		} catch {
			dispatch({ kind: "confirmed", key, refusal: TRANSPORT_FAILURE });
		}
	};

	return (
		<Confirmation
			review={review}
			loadingTitle={USE_HQ_TABLE}
			pending={takeHqTablePending(state, USE_HQ_TABLE_CHOOSE)}
			confirmLabel={USE_HQ_TABLE_CONFIRM}
			cancelLabel={KEEP_NOVA_TABLE}
			working={working}
			refusal={refusal}
			canConfirm={chosen !== null}
			onCancel={onCancel}
			onConfirm={() => void confirm()}
		>
			<RadioGroup<string>
				aria-label="Project space"
				onValueChange={(value) => void read(value)}
			>
				{sources.map((source) => (
					<RadioGroupItem<string>
						key={keyOf(source)}
						value={keyOf(source)}
						description={source.serverLabel}
						{...(source.connected
							? {}
							: {
									unavailableReason:
										"Connect to CommCare HQ on this server in Settings to read its table.",
								})}
					>
						{source.domain}
					</RadioGroupItem>
				))}
			</RadioGroup>
		</Confirmation>
	);
}

function SeparateTableDialog({
	table,
	onCancel,
	onLanded,
}: {
	table: LookupTableSnapshot;
	onCancel: () => void;
	onLanded: () => Promise<void>;
}) {
	const [state, setState] = useState<
		| { readonly kind: "unread" }
		| {
				readonly kind: "read";
				readonly review: Review & {
					readonly apps: readonly {
						readonly appId: string;
						readonly appName: string;
						readonly deleted: boolean;
					}[];
					readonly suggested: { readonly name: string; readonly tag: string };
					readonly sourceWorkbookRequired: boolean;
					readonly sourceReviewToken?: string;
					readonly sourceWorkbookHref?: string;
				};
		  }
	>({ kind: "unread" });
	const [name, setName] = useState("");
	const [tag, setTag] = useState("");
	const [apps, setApps] = useState<readonly string[]>([]);
	const [working, setWorking] = useState(false);
	const uploadWorkbook = useSelectedWorkbookUpload(table.projectId, table.id);
	const [workbook, setWorkbook] = useState<File | null>(null);
	const [workbookConfirmed, setWorkbookConfirmed] = useState(false);
	const [preserveGlobalAssignments, setPreserveGlobalAssignments] = useState<
		true | undefined
	>();
	const canCopySavedAssignments =
		table.hq?.managedBy === "commcare-hq" &&
		table.hq.source?.distribution !== "assigned";
	const [refusal, setRefusal] = useState<string | null>(null);
	// The suggestion the name fields last took, to tell the person's own text
	// from a suggestion when the review is read again.
	const shownSuggestion = useRef<
		{ readonly name: string; readonly tag: string } | undefined
	>(undefined);

	useEffect(() => {
		let live = true;
		reviewSeparateTableAction(
			table.projectId,
			table.id,
			preserveGlobalAssignments,
		).then(
			(answer) => {
				if (!live) return;
				if (!answer.ok) {
					setRefusal(answer.message);
					return;
				}
				const shown = shownSuggestion.current;
				const suggested = answer.review.suggested;
				shownSuggestion.current = suggested;
				setState({ kind: "read", review: answer.review });
				setName((current) =>
					draftAfterReview(current, shown?.name, suggested.name),
				);
				setTag((current) =>
					draftAfterReview(current, shown?.tag, suggested.tag),
				);
				setApps((current) => appsStillListed(current, answer.review.apps));
			},
			() => {
				if (live) setRefusal(TRANSPORT_FAILURE);
			},
		);
		return () => {
			live = false;
		};
	}, [table.projectId, table.id, preserveGlobalAssignments]);

	const review = state.kind === "read" ? state.review : null;
	const confirm = async () => {
		if (review === null) return;
		setWorking(true);
		setRefusal(null);
		try {
			let workbookUploadId: string | undefined;
			if (workbook && review.sourceReviewToken) {
				const uploaded = await uploadWorkbook(
					{
						purpose: "source",
						review: review.sourceReviewToken,
						reviewDigest: review.reviewDigest,
					},
					workbook,
				);
				if (!uploaded.ok) {
					setRefusal(uploaded.message);
					return;
				}
				workbookUploadId = uploaded.uploadId;
			}
			const answer = await separateTableAction(table.projectId, table.id, {
				name,
				tag,
				appIds: apps,
				reviewDigest: review.reviewDigest,
				sourceReviewToken: review.sourceReviewToken,
				sourceWorkbookConfirmed: workbookConfirmed ? true : undefined,
				preserveGlobalAssignments,
				workbookUploadId,
			});
			if (answer.ok) {
				await onLanded();
				return;
			}
			setRefusal(answer.message);
			if (answer.reason === "review-moved") {
				const again = await reviewSeparateTableAction(
					table.projectId,
					table.id,
					preserveGlobalAssignments,
				);
				if (again.ok) {
					setWorkbook(null);
					setWorkbookConfirmed(false);
					setState({ kind: "read", review: again.review });
					setApps((current) => appsStillListed(current, again.review.apps));
				}
			}
		} catch {
			setRefusal(TRANSPORT_FAILURE);
		} finally {
			setWorking(false);
		}
	};

	return (
		<Confirmation
			review={review}
			loadingTitle={SEPARATE_TABLE}
			pending={refusal === null ? "Reading the table" : ""}
			confirmLabel={SEPARATE_TABLE_CONFIRM}
			cancelLabel={KEEP_ONE_TABLE}
			working={working}
			refusal={refusal}
			canConfirm={
				apps.length > 0 &&
				name.trim() !== "" &&
				tag.trim() !== "" &&
				(!review?.sourceWorkbookRequired ||
					(workbook !== null && workbookConfirmed))
			}
			onCancel={onCancel}
			onConfirm={() => void confirm()}
		>
			{canCopySavedAssignments && (
				<Label className="flex min-h-11 items-center gap-2 text-[13px] font-normal">
					<Checkbox
						checked={preserveGlobalAssignments === true}
						disabled={working}
						onCheckedChange={(checked) => {
							setPreserveGlobalAssignments(checked === true ? true : undefined);
							setState({ kind: "unread" });
							setRefusal(null);
							setWorkbook(null);
							setWorkbookConfirmed(false);
						}}
					/>
					Keep saved worker assignments
				</Label>
			)}
			{review !== null && (
				<>
					<div className="space-y-1">
						<Label htmlFor="separate-table-name">New table's name</Label>
						<Input
							id="separate-table-name"
							value={name}
							disabled={working}
							onChange={(event) => setName(event.target.value)}
						/>
					</div>
					<div className="space-y-1">
						<Label htmlFor="separate-table-tag">New export name</Label>
						<Input
							id="separate-table-tag"
							value={tag}
							disabled={working}
							onChange={(event) => setTag(event.target.value)}
						/>
					</div>
					{review.sourceWorkbookRequired && (
						<div className="space-y-1">
							{review.sourceWorkbookHref && (
								<a
									className="text-sm underline"
									href={review.sourceWorkbookHref}
									target="_blank"
									rel="noreferrer"
								>
									Open lookup tables in CommCare HQ
								</a>
							)}
							<Label htmlFor="separate-source-workbook">
								Selected workbook from CommCare HQ
							</Label>
							<Input
								key={review.sourceReviewToken ?? review.reviewDigest}
								id="separate-source-workbook"
								type="file"
								accept=".xlsx"
								disabled={working}
								onChange={(event) => {
									setWorkbook(event.target.files?.item(0) ?? null);
									setWorkbookConfirmed(false);
								}}
							/>
							<Label className="flex min-h-11 items-center gap-2 text-[13px] font-normal">
								<Checkbox
									checked={workbookConfirmed}
									disabled={!workbook || working}
									onCheckedChange={(checked) =>
										setWorkbookConfirmed(checked === true)
									}
								/>
								{CONFIRM_HQ_WORKBOOK_DOWNLOAD}
							</Label>
						</div>
					)}
					<fieldset className="space-y-2">
						<legend className="text-[13px] font-medium text-nova-text">
							Apps that read the new table
						</legend>
						{review.apps.map((app) => (
							<Label
								key={app.appId}
								className="flex min-h-11 items-center gap-2 text-[13px] font-normal"
							>
								<Checkbox
									checked={apps.includes(app.appId)}
									disabled={working}
									onCheckedChange={(checked) =>
										setApps((current) =>
											checked
												? [...current, app.appId]
												: current.filter((id) => id !== app.appId),
										)
									}
								/>
								{app.deleted ? `${app.appName} (in the trash)` : app.appName}
							</Label>
						))}
					</fieldset>
				</>
			)}
		</Confirmation>
	);
}
