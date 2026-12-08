"use client";

import { useEffect, useId, useState } from "react";
import {
	AlertDialog,
	AlertDialogBody,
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import {
	beginAssignedWorkbookReviewAction,
	confirmAssignedWorkbookReviewAction,
	inspectAssignedWorkbookReviewAction,
	readAssignedWorkbookReviewTargetsAction,
} from "@/lib/deployment/managedDataActions";
import { CONFIRM_HQ_WORKBOOK_DOWNLOAD } from "@/lib/publish/managedData";
import { useProjectCanEdit } from "@/lib/session/hooks";
import { useSelectedWorkbookUpload } from "./uploadSelectedLookupWorkbook";

type Target = Awaited<
	ReturnType<typeof readAssignedWorkbookReviewTargetsAction>
>[number];
type Observation = Extract<
	Awaited<ReturnType<typeof inspectAssignedWorkbookReviewAction>>,
	{ ok: true }
>;
const targetKey = ({ server, domain, remoteId }: Target) =>
	`${server}/${domain}/${remoteId}`;
type Review =
	| { stage: "choose" }
	| { stage: "upload"; target: Target; reviewId: string }
	| {
			stage: "confirm";
			target: Target;
			reviewId: string;
			observation: Observation;
	  };

export function AssignedLookupWorkbookReview({
	projectId,
	tableId,
}: {
	projectId: string;
	tableId: string;
}) {
	const uploadWorkbook = useSelectedWorkbookUpload(projectId, tableId);
	const canEdit = useProjectCanEdit();
	const [targets, setTargets] = useState<Target[]>([]);
	const [selected, setSelected] = useState<string>();
	const [review, setReview] = useState<Review | null>(null);
	const [file, setFile] = useState<File | null>(null);
	const [uploadId, setUploadId] = useState<string>();
	const [workbookConfirmed, setWorkbookConfirmed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const inputId = useId();
	useEffect(() => {
		if (!canEdit) return;
		let live = true;
		const load = () => {
			readAssignedWorkbookReviewTargetsAction(projectId, tableId).then(
				(next) => {
					if (live) setTargets(next);
				},
				() => {
					if (live) setTargets([]);
				},
			);
		};
		load();
		window.addEventListener("focus", load);
		return () => {
			live = false;
			window.removeEventListener("focus", load);
		};
	}, [canEdit, projectId, tableId]);
	if (!canEdit || (!targets.length && !message)) return null;
	const current =
		review?.stage === "upload" || review?.stage === "confirm"
			? review.target
			: selected
				? targets.find((target) => targetKey(target) === selected)
				: targets[0];
	const continueReview = async () => {
		if (!review || !current) return;
		setBusy(true);
		setMessage("");
		try {
			switch (review.stage) {
				case "choose": {
					const { server, domain, tag, remoteId } = current;
					const answer = await beginAssignedWorkbookReviewAction(
						projectId,
						tableId,
						{ server, domain, tag, remoteId },
					);
					if (answer.ok) {
						setFile(null);
						setUploadId(undefined);
						setWorkbookConfirmed(false);
						setReview({
							stage: "upload",
							target: current,
							reviewId: answer.reviewId,
						});
					} else setMessage(answer.message);
					break;
				}
				case "upload": {
					if (!file || !workbookConfirmed) break;
					let stagedId = uploadId;
					if (stagedId === undefined) {
						const uploaded = await uploadWorkbook(
							{ purpose: "publish", review: review.reviewId },
							file,
						);
						if (!uploaded.ok) {
							setMessage(uploaded.message);
							break;
						}
						stagedId = uploaded.uploadId;
						setUploadId(stagedId);
					}
					const upload = new FormData();
					upload.set("uploadId", stagedId);
					upload.set("confirmedCurrentWorkbook", "true");
					const { server, domain } = review.target;
					const answer = await inspectAssignedWorkbookReviewAction(
						projectId,
						tableId,
						{ server, domain, reviewId: review.reviewId },
						upload,
					);
					if (answer.ok) {
						setReview({ ...review, stage: "confirm", observation: answer });
						setFile(null);
					} else setMessage(answer.message);
					break;
				}
				case "confirm": {
					const { server, domain } = review.target;
					const answer = await confirmAssignedWorkbookReviewAction(
						projectId,
						tableId,
						{ server, domain, reviewId: review.reviewId },
						review.observation.digest,
					);
					if (answer.ok) {
						setMessage(
							"Nova saved your assignment review. You can return to Publish now.",
						);
						setReview(null);
					} else setMessage(answer.message);
					break;
				}
			}
		} catch {
			setMessage(
				"Nova couldn’t verify this workbook. You can start a new review and try again.",
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="mt-3 space-y-2">
			{targets.length > 0 && (
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						setMessage("");
						setReview({ stage: "choose" });
					}}
				>
					Review published assignments
				</Button>
			)}
			{!review && message && (
				<p role="status" className="text-sm">
					{message}
				</p>
			)}
			<AlertDialog
				open={review !== null}
				onOpenChange={(open) => {
					if (!open && !busy) setReview(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Review published assignments</AlertDialogTitle>
						<AlertDialogDescription>
							{review?.stage === "choose" &&
								"Start the review before downloading a fresh workbook from CommCare HQ."}
							{review?.stage === "upload" &&
								"Download just the table named below now in CommCare HQ, then add that new workbook here."}
							{review?.stage === "confirm" &&
								(review.observation.matchNova
									? "Confirm that this workbook shows the assignments currently saved in HQ. Nova checks the original rows and keeps your pending selections."
									: "Confirm that you downloaded this workbook during this review and checked its row assignments.")}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogBody className="space-y-3">
						{review?.stage === "choose" && (
							<>
								<Label htmlFor={inputId}>Project space</Label>
								<Select
									value={current ? targetKey(current) : null}
									onValueChange={(value) => {
										if (value) setSelected(value);
									}}
								>
									<SelectTrigger id={inputId}>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{targets.map((target) => (
											<SelectItem
												key={targetKey(target)}
												value={targetKey(target)}
											>
												{target.domain} ({target.server})
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</>
						)}
						{review?.stage === "upload" && current && (
							<>
								<a
									className="text-sm underline"
									href={current.href}
									target="_blank"
									rel="noreferrer"
								>
									Open lookup tables in {current.domain}
								</a>
								<p className="text-sm">
									Export tag <code>{current.tag}</code>
								</p>
								<Label htmlFor={inputId}>Selected workbook</Label>
								<Input
									id={inputId}
									type="file"
									accept=".xlsx"
									disabled={busy}
									onChange={(event) => {
										setFile(event.target.files?.item(0) ?? null);
										setUploadId(undefined);
										setWorkbookConfirmed(false);
									}}
								/>
								<Label className="flex min-h-11 items-center gap-2 text-[13px] font-normal">
									<Checkbox
										checked={workbookConfirmed}
										disabled={!file || busy}
										onCheckedChange={(checked) =>
											setWorkbookConfirmed(checked === true)
										}
									/>
									{CONFIRM_HQ_WORKBOOK_DOWNLOAD}
								</Label>
							</>
						)}
						{review?.stage === "confirm" && (
							<p className="text-sm">
								HQ workbook for {review.target.tag} in {review.target.domain}{" "}
								has {review.observation.rows} rows.{" "}
								{review.observation.assignedRows} have assignments.
								{review.observation.retainGlobal &&
									" Keeping these assignments applies them to the same rows in Nova without replacing your row edits."}
							</p>
						)}
						{message && (
							<p role="status" className="text-sm">
								{message}
							</p>
						)}
					</AlertDialogBody>
					<AlertDialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={busy}
							onClick={() => setReview(null)}
						>
							Cancel
						</Button>
						<Button
							type="button"
							disabled={
								busy ||
								!current ||
								(review?.stage === "upload" && (!file || !workbookConfirmed))
							}
							onClick={continueReview}
						>
							{review?.stage === "confirm"
								? review.observation.retainGlobal
									? "Keep HQ assignments"
									: review.observation.matchNova
										? "Record HQ assignments"
										: "Confirm assignments"
								: review?.stage === "upload"
									? uploadId
										? "Resume workbook check"
										: "Verify workbook"
									: "Start review"}
						</Button>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
