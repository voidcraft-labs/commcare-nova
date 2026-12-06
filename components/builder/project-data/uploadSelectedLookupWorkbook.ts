import { useRef } from "react";
import {
	appendLookupWorkbookUploadAction,
	beginLookupWorkbookUploadAction,
	type LookupWorkbookUploadReview,
} from "@/lib/deployment/managedDataActions";

interface LookupWorkbookUploadProgress {
	id: string;
	partBytes: number;
	nextByte: number;
}

async function uploadSelectedLookupWorkbook(
	projectId: string,
	tableId: string,
	review: LookupWorkbookUploadReview,
	file: File,
	resume: LookupWorkbookUploadProgress | undefined,
	record: (progress: LookupWorkbookUploadProgress) => void,
) {
	let progress = resume;
	if (!progress) {
		const begin = await beginLookupWorkbookUploadAction(
			projectId,
			tableId,
			review,
			file.size,
		);
		if (!begin.ok) return begin;
		progress = { id: begin.id, partBytes: begin.partBytes, nextByte: 0 };
		record(progress);
	}
	while (progress.nextByte < file.size) {
		const part = new FormData();
		part.set(
			"part",
			file.slice(progress.nextByte, progress.nextByte + progress.partBytes),
			"workbook-part",
		);
		const append = await appendLookupWorkbookUploadAction(
			projectId,
			tableId,
			review,
			progress.id,
			progress.nextByte,
			part,
		);
		if (!append.ok) return append;
		progress = { ...progress, nextByte: append.nextByte };
		record(progress);
	}
	return { ok: true as const, uploadId: progress.id };
}

export function useSelectedWorkbookUpload(projectId: string, tableId: string) {
	const pending = useRef<{
		file: File;
		key: string;
		progress: LookupWorkbookUploadProgress;
	} | null>(null);
	return (review: LookupWorkbookUploadReview, file: File) => {
		const key = JSON.stringify([projectId, tableId, review]);
		const held = pending.current;
		return uploadSelectedLookupWorkbook(
			projectId,
			tableId,
			review,
			file,
			held?.file === file && held.key === key ? held.progress : undefined,
			(progress) => {
				pending.current = { file, key, progress };
			},
		);
	};
}
