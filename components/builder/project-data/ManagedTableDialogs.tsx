/**
 * The two confirmations in front of a change of who manages a table that came
 * from CommCare HQ.
 *
 * Manage in Nova changes what every later publish to the table's project
 * space does, and the hand-back replaces whatever Nova holds that was never
 * published there, so each one says what happens and names the apps that read
 * the table before anything changes. Both are the alert dialog
 * `DestructiveChangeDialog` is: a refusal lands beside the action that
 * produced it and the dialog stays open, and Base UI owns focus entry,
 * containment and return.
 */
"use client";

import { useState } from "react";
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
import { Spinner } from "@/components/shadcn/spinner";

import type { SelectedLookupWorkbook } from "@/lib/deployment/managedDataActions";
import type { LookupReferencingAppSummary } from "@/lib/lookup/types";
import {
	appsThatReadIt,
	CONFIRM_HQ_WORKBOOK_DOWNLOAD,
	columnsBecomeText,
	KEEP_IN_HQ,
	KEEP_MANAGING_IN_NOVA,
	LET_HQ_MANAGE_CONFIRM,
	LOOKUP_DISCARD_NOTE,
	letHqManageBody,
	letHqManageTitle,
	MANAGE_IN_NOVA_CONFIRM,
	manageInNovaBody,
	manageInNovaTitle,
} from "@/lib/publish/managedData";

/** Resolves `null` once the change landed, or the sentence of the refusal that stopped it. */
type Confirm = (workbook?: SelectedLookupWorkbook) => Promise<string | null>;
type StageWorkbook = (
	token: string,
	file: File,
) => Promise<
	| { readonly ok: true; readonly uploadId: string }
	| { readonly ok: false; readonly message: string }
>;
type OpenWorkbookReview = (
	restart?: boolean,
) => Promise<
	| { readonly ok: true; readonly token: string; readonly uploadId?: string }
	| { readonly ok: false; readonly message: string }
>;

const TRANSPORT_FAILURE =
	"Nova couldn't reach this data table. Check your connection and try again.";

function ManagedTableConfirmation({
	open,
	title,
	paragraphs,
	confirmLabel,
	cancelLabel,
	destructive,
	openWorkbookReview,
	workbookRequired,
	workbookHelp,
	stageWorkbook,
	initialRefusal,
	onCancel,
	onConfirm,
}: {
	open: boolean;
	title: string;
	paragraphs: readonly string[];
	confirmLabel: string;
	cancelLabel: string;
	destructive: boolean;
	openWorkbookReview?: OpenWorkbookReview;
	workbookRequired?: boolean;
	workbookHelp?: string;
	stageWorkbook: StageWorkbook;
	/** A refusal of the confirmation this one replaced, shown beside the
	 *  review read again after it. */
	initialRefusal?: string | null;
	onCancel: () => void;
	onConfirm: Confirm;
}) {
	const [workbook, setWorkbook] = useState<File | null>(null);
	const [reviewToken, setReviewToken] = useState<string | null>(null);
	const [downloadedDuringReview, setDownloadedDuringReview] = useState(false);
	const [resumedUpload, setResumedUpload] = useState<string | null>(null);
	const [staged, setStaged] = useState<{
		token: string;
		file: File;
		uploadId: string;
	} | null>(null);
	const [working, setWorking] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(initialRefusal ?? null);
	const [first, ...rest] = paragraphs;
	const workbookReady =
		reviewToken !== null &&
		(resumedUpload !== null || (workbook !== null && downloadedDuringReview));
	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => !next && !working && onCancel()}
		>
			<AlertDialogContent data-managed-table-dialog>
				<AlertDialogHeader>
					<AlertDialogTitle className="[overflow-wrap:anywhere]">
						{title}
					</AlertDialogTitle>
					<AlertDialogDescription>{first}</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogBody className="space-y-3">
					{openWorkbookReview && (
						<div className="space-y-2">
							{resumedUpload && (
								<p>
									You can continue checking the workbook you already confirmed.
								</p>
							)}
							{!workbookRequired && !reviewToken && (
								<p>
									{workbookHelp ??
										"A workbook can keep any row assignments CommCare HQ saved while this table was shared with every worker."}
								</p>
							)}
							{reviewToken && !resumedUpload && (
								<>
									<p>
										You can now download just this table from its project space.
									</p>
									<label htmlFor="management-source-workbook">
										Current lookup workbook
									</label>
									<Input
										type="file"
										id="management-source-workbook"
										accept=".xlsx"
										disabled={working}
										onChange={(event) => {
											setWorkbook(event.target.files?.[0] ?? null);
											setDownloadedDuringReview(false);
										}}
									/>
									<Label className="flex items-start gap-2">
										<Checkbox
											checked={downloadedDuringReview}
											disabled={working || !workbook}
											onCheckedChange={(checked) =>
												setDownloadedDuringReview(checked === true)
											}
										/>
										{CONFIRM_HQ_WORKBOOK_DOWNLOAD}
									</Label>
								</>
							)}
							<Button
								type="button"
								variant="outline"
								disabled={working}
								onClick={async () => {
									setWorking(true);
									setRefusal(null);
									setReviewToken(null);
									setWorkbook(null);
									setResumedUpload(null);
									setStaged(null);
									setDownloadedDuringReview(false);
									try {
										const result = await openWorkbookReview(
											reviewToken !== null,
										);
										if (result.ok) {
											setReviewToken(result.token);
											setResumedUpload(result.uploadId ?? null);
										} else setRefusal(result.message);
									} catch {
										setRefusal(TRANSPORT_FAILURE);
									} finally {
										setWorking(false);
									}
								}}
							>
								{reviewToken
									? "Restart workbook review"
									: "Open workbook review"}
							</Button>
						</div>
					)}
					{rest.map((paragraph) => (
						<p
							key={paragraph}
							className="text-[13px] leading-relaxed text-nova-text-secondary [overflow-wrap:anywhere]"
						>
							{paragraph}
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
						variant={destructive ? "destructive" : "default"}
						disabled={
							working ||
							((workbookRequired || reviewToken !== null) && !workbookReady)
						}
						onClick={async (event) => {
							/* A refusal keeps the dialog open so its sentence lands beside
							 * the action; a change that landed closes it from the caller. */
							event.preventDefault();
							setWorking(true);
							setRefusal(null);
							try {
								let selected: SelectedLookupWorkbook | undefined;
								if (workbookReady && reviewToken) {
									let uploadId = resumedUpload;
									if (uploadId === null && workbook) {
										if (
											staged?.token === reviewToken &&
											staged.file === workbook
										) {
											uploadId = staged.uploadId;
										} else {
											const uploaded = await stageWorkbook(
												reviewToken,
												workbook,
											);
											if (!uploaded.ok) {
												setRefusal(uploaded.message);
												return;
											}
											setStaged({
												token: reviewToken,
												file: workbook,
												uploadId: uploaded.uploadId,
											});
											uploadId = uploaded.uploadId;
										}
									}
									if (uploadId !== null)
										selected = {
											uploadId,
											sourceReviewToken: reviewToken,
											confirmedCurrentWorkbook: true,
										};
								}
								setRefusal(await onConfirm(selected));
							} catch {
								setRefusal(TRANSPORT_FAILURE);
							} finally {
								setWorking(false);
							}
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

/** Manage in Nova: from now on the table is changed in Nova, and each publish replaces CommCare HQ's. */
export function ManageInNovaDialog({
	open,
	openWorkbookReview,
	workbookRequired,
	stageWorkbook,
	tableName,
	domain,
	apps,
	initialRefusal,
	onCancel,
	onConfirm,
}: {
	open: boolean;
	openWorkbookReview?: OpenWorkbookReview;
	workbookRequired?: boolean;
	stageWorkbook: StageWorkbook;
	tableName: string;
	domain: string;
	apps: readonly LookupReferencingAppSummary[];
	initialRefusal?: string | null;
	onCancel: () => void;
	onConfirm: Confirm;
}) {
	const readers = appsThatReadIt(apps);
	return (
		<ManagedTableConfirmation
			open={open}
			openWorkbookReview={openWorkbookReview}
			workbookRequired={workbookRequired}
			stageWorkbook={stageWorkbook}
			title={manageInNovaTitle(tableName)}
			paragraphs={[
				...manageInNovaBody(domain),
				LOOKUP_DISCARD_NOTE,
				...(readers === null ? [] : [readers]),
			]}
			confirmLabel={MANAGE_IN_NOVA_CONFIRM}
			cancelLabel={KEEP_IN_HQ}
			destructive={false}
			initialRefusal={initialRefusal}
			onCancel={onCancel}
			onConfirm={onConfirm}
		/>
	);
}

/**
 * Let CommCare HQ manage it again: Nova takes CommCare HQ's columns and rows
 * as they are now. `typedColumns` are the labels of the columns that hold
 * numbers or dates in Nova, which become text.
 */
export function LetHqManageDialog({
	open,
	tableName,
	domain,
	typedColumns,
	apps,
	openWorkbookReview,
	stageWorkbook,
	initialRefusal,
	onCancel,
	onConfirm,
}: {
	open: boolean;
	tableName: string;
	domain: string;
	typedColumns: readonly string[];
	apps: readonly LookupReferencingAppSummary[];
	openWorkbookReview?: OpenWorkbookReview;
	stageWorkbook: StageWorkbook;
	initialRefusal?: string | null;
	onCancel: () => void;
	onConfirm: Confirm;
}) {
	const becomeText = columnsBecomeText(typedColumns);
	const readers = appsThatReadIt(apps);
	return (
		<ManagedTableConfirmation
			open={open}
			title={letHqManageTitle(tableName)}
			paragraphs={[
				letHqManageBody(domain),
				...(becomeText === null ? [] : [becomeText]),
				...(readers === null ? [] : [readers]),
			]}
			confirmLabel={LET_HQ_MANAGE_CONFIRM}
			cancelLabel={KEEP_MANAGING_IN_NOVA}
			destructive
			workbookHelp="If CommCare HQ can’t list the rows, you can verify them with a fresh workbook for this table."
			openWorkbookReview={openWorkbookReview}
			stageWorkbook={stageWorkbook}
			initialRefusal={initialRefusal}
			onCancel={onCancel}
			onConfirm={onConfirm}
		/>
	);
}
