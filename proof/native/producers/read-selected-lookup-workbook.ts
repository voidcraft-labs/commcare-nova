import { readFileSync } from "node:fs";
import { readSelectedWorkbookGrids } from "@/lib/agent/officeProcess";
import { selectedLookupSheets } from "@/lib/commcare/hq/lookupWorkbook";
import { withSelectedLookupWorkbookArchive } from "@/lib/commcare/hq/lookupWorkbookArchive";
import { bufferBytes } from "@/lib/media/randomAccess";

async function readWorkbook() {
	const [tag, runtime] = process.argv.slice(2);
	if (!tag || !runtime)
		throw new Error("A lookup table tag and parser root are required.");
	const bytes = readFileSync(0);
	process.chdir(runtime);
	const signal = AbortSignal.timeout(10_000);
	const uploaded = selectedLookupSheets.parse(
		await readSelectedWorkbookGrids(bytes, tag, signal),
	);
	const staged = await withSelectedLookupWorkbookArchive(
		bufferBytes(bytes),
		tag,
		{ maxDecodedBytes: 1024 * 1024, signal },
		async ({ definition, items }) => ({
			definition,
			items: await Array.fromAsync(items),
		}),
	);
	process.stdout.write(JSON.stringify({ uploaded, staged }));
}

readWorkbook().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
