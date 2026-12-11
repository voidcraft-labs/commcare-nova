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
import { Input } from "@/components/shadcn/input";
import { Label } from "@/components/shadcn/label";
import { RadioGroup, RadioGroupItem } from "@/components/shadcn/radio-group";
import {
	readInterruptedLookupCreatesAction,
	reviewLookupCreateAction,
} from "@/lib/deployment/managedDataActions";
import { useProjectCanEdit } from "@/lib/session/hooks";

type Targets = Awaited<ReturnType<typeof readInterruptedLookupCreatesAction>>;
type Review = Extract<
	Awaited<ReturnType<typeof reviewLookupCreateAction>>,
	{ kind: "review" }
>;

export function LookupPublishRecovery({
	projectId,
	tableId,
}: {
	projectId: string;
	tableId: string;
}) {
	const canEdit = useProjectCanEdit();
	const inputId = useId();
	const [targets, setTargets] = useState<Targets>([]);
	const [open, setOpen] = useState(false);
	const [targetIndex, setTargetIndex] = useState("0");
	const [remoteId, setRemoteId] = useState("");
	const [review, setReview] = useState<Review | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	useEffect(() => {
		if (!canEdit) return;
		let live = true;
		readInterruptedLookupCreatesAction(projectId, tableId).then(
			(found) => {
				if (live) setTargets(found);
			},
			() => {
				if (live) setTargets([]);
			},
		);
		return () => {
			live = false;
		};
	}, [canEdit, projectId, tableId]);

	const target = targets[Number(targetIndex)];
	if (!canEdit || target === undefined) return null;
	const run = async () => {
		setBusy(true);
		setMessage(null);
		try {
			const candidateId = review?.candidate.remoteId ?? remoteId.trim();
			const answer = await reviewLookupCreateAction(projectId, tableId, {
				server: target.server,
				domain: target.domain,
				...(candidateId && { remoteId: candidateId }),
				...(review && { reviewDigest: review.reviewDigest }),
			});
			if (!answer.ok) {
				setReview(null);
				setMessage(answer.message);
			} else if (answer.kind === "review") setReview(answer);
			else {
				setReview(null);
				setMessage(
					"Saved the selected resource. You can now return to publishing or continue the lookup install.",
				);
			}
		} catch {
			setMessage(
				"Nova couldn’t reach the lookup table. You can check your connection and try again.",
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="mt-3">
			<Button type="button" variant="outline" onClick={() => setOpen(true)}>
				Review interrupted publish
			</Button>
			<AlertDialog
				open={open}
				onOpenChange={(next) => {
					if (!busy) setOpen(next);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Review interrupted publish</AlertDialogTitle>
						<AlertDialogDescription>
							Look up the resource CommCare HQ may have created. You can select
							it by its exact ID before returning to publish.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogBody className="space-y-3">
						<RadioGroup
							aria-label="Project space"
							value={targetIndex}
							onValueChange={(next) => {
								setTargetIndex(String(next));
								setReview(null);
								setMessage(null);
							}}
							disabled={busy}
						>
							{targets.map((entry, index) => (
								<Label key={`${entry.server}/${entry.domain}`}>
									<RadioGroupItem value={String(index)} />
									{entry.domain} ({entry.server}) · {entry.kind}
								</Label>
							))}
						</RadioGroup>
						<Label htmlFor={inputId}>CommCare HQ resource ID (optional)</Label>
						<Input
							id={inputId}
							value={remoteId}
							disabled={busy}
							onChange={(event) => {
								setRemoteId(event.target.value);
								setReview(null);
								setMessage(null);
							}}
						/>
						{review && (
							<p className="break-all text-sm">
								{review.candidate.kind === "row" ? "Row" : "Table"} in{" "}
								{review.candidate.tag}
								{" · "}
								<code>{review.candidate.remoteId}</code>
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
							onClick={() => setOpen(false)}
						>
							Close
						</Button>
						<Button
							type="button"
							disabled={
								busy ||
								(remoteId.trim() !== "" &&
									!/^[a-f0-9]{32}$/.test(remoteId.trim()))
							}
							onClick={run}
						>
							{review ? "Use this exact resource" : "Find resource"}
						</Button>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
