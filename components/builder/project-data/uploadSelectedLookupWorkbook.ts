import {
	appendLookupWorkbookUploadAction,
	beginLookupWorkbookUploadAction,
} from "@/lib/deployment/managedDataActions";

export async function uploadSelectedLookupWorkbook(
	projectId: string,
	tableId: string,
	review: { purpose: "source" | "takeover" | "publish"; review: string },
	file: File,
) {
	const begin = await beginLookupWorkbookUploadAction(
		projectId,
		tableId,
		review,
		file.size,
	);
	if (!begin.ok) return begin;
	let offset = 0;
	while (offset < file.size) {
		const part = new FormData();
		part.set(
			"part",
			file.slice(offset, offset + begin.partBytes),
			"workbook-part",
		);
		const append = await appendLookupWorkbookUploadAction(
			projectId,
			tableId,
			review,
			begin.id,
			offset,
			part,
		);
		if (!append.ok) return append;
		offset = append.nextByte;
	}
	return { ok: true as const, uploadId: begin.id };
}
