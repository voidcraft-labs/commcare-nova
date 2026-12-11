/**
 * Writes the public function reference (`content/docs/functions.mdx`) from
 * the function table and its admission cells. Run it after a change to
 * either; `components/builder/shared/__tests__/functionReferenceDoc.test.ts`
 * fails while the page is stale.
 *
 *   npx tsx scripts/generate-function-reference.ts
 */
import { writeFileSync } from "node:fs";
import {
	FUNCTION_REFERENCE_PATH,
	renderFunctionReference,
} from "@/components/builder/shared/functionReferenceDoc";

writeFileSync(FUNCTION_REFERENCE_PATH, renderFunctionReference());
console.log(`Wrote ${FUNCTION_REFERENCE_PATH}.`);
