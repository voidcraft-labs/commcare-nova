"use client";

import { useEffect, useState } from "react";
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
import { Label } from "@/components/shadcn/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import {
	readPendingLookupRewritesAction,
	startLookupRewriteAction,
} from "@/lib/deployment/managedDataActions";
import { useProjectCanEdit } from "@/lib/session/hooks";

type Request = Awaited<
	ReturnType<typeof readPendingLookupRewritesAction>
>[number];

export function LookupRewriteWindow({
	projectId,
	tableId,
}: {
	projectId: string;
	tableId: string;
}) {
	const canEdit = useProjectCanEdit();
	const [requests, setRequests] = useState<Request[]>([]);
	const [selected, setSelected] = useState<Request | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const [minutes, setMinutes] = useState("30");
	useEffect(() => {
		if (!canEdit) return;
		let live = true;
		const reload = () => {
			readPendingLookupRewritesAction(projectId, tableId).then(
				(found) => {
					if (live) setRequests(found);
				},
				() => {
					if (live) setRequests([]);
				},
			);
		};
		reload();
		window.addEventListener("focus", reload);
		return () => {
			live = false;
			window.removeEventListener("focus", reload);
		};
	}, [canEdit, projectId, tableId]);
	if (!canEdit || (!requests.length && !message)) return null;

	const start = async () => {
		if (!selected) return;
		setBusy(true);
		try {
			const { server, domain, requestedAt } = selected;
			const result = await startLookupRewriteAction(projectId, tableId, {
				server,
				domain,
				requestedAt,
				minutes: Number(minutes),
			});
			if ("message" in result) {
				setMessage(result.message);
				return;
			}
			const time = new Intl.DateTimeFormat(undefined, {
				timeStyle: "short",
			}).format(new Date(result.expiresAt));
			setMessage(
				`The update window for “${selected.domain}” is open until ${time}. You can return to publishing or continue the lookup install now. Keep edits and worker syncs paused until Nova verifies the table.`,
			);
			setRequests((current) =>
				current.filter((request) => request !== selected),
			);
		} catch {
			setMessage(
				"Nova couldn’t start the update window. You can check your connection and try again.",
			);
		} finally {
			setSelected(null);
			setBusy(false);
		}
	};
	return (
		<div className="mt-3 space-y-2">
			{requests.map((request) => (
				<Button
					key={`${request.server}/${request.domain}`}
					type="button"
					variant="outline"
					onClick={() => {
						setMessage("");
						setMinutes("30");
						setSelected(request);
					}}
				>
					Coordinate lookup update for {request.domain}
				</Button>
			))}
			{message && (
				<p role="status" className="text-sm">
					{message}
				</p>
			)}
			<AlertDialog
				open={selected !== null}
				onOpenChange={(open) => {
					if (!open && !busy) setSelected(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Start a lookup update window</AlertDialogTitle>
						<AlertDialogDescription>
							{selected?.changesExistingColumns &&
								"Start once the apps that use the affected columns or details can work with the new table shape. "}
							CommCare HQ applies this update in several steps. Start the window
							once the team has agreed to pause edits to this table and workers
							have stopped syncing in “{selected?.domain}”. You can resume once
							Nova verifies the table.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogBody className="space-y-3">
						{Boolean(selected?.readerNames?.length) && (
							<p className="text-sm">
								Nova apps using this table include{" "}
								{selected?.readerNames?.join(", ")}. The pause also covers other
								workers using this table in the project space.
							</p>
						)}
						<Label htmlFor="lookup-update-duration">
							Time agreed with your team
						</Label>
						<Select
							value={minutes}
							onValueChange={(value) => {
								if (value) setMinutes(value);
							}}
						>
							<SelectTrigger id="lookup-update-duration">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="30">30 minutes</SelectItem>
								<SelectItem value="120">2 hours</SelectItem>
								<SelectItem value="480">8 hours</SelectItem>
								<SelectItem value="1440">24 hours</SelectItem>
							</SelectContent>
						</Select>
					</AlertDialogBody>
					<AlertDialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={busy}
							onClick={() => setSelected(null)}
						>
							Cancel
						</Button>
						<Button type="button" disabled={busy} onClick={start}>
							Start update window
						</Button>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
