// The function vectors (`lib/domain/expression/vocabulary/vectors.ts`) as the
// XPath CommCare Core evaluates and the repeats each reads, for
// `proof/native/core/FunctionVectorRuntimeTest.java`. Core's answers are the
// golden Preview and the case store are held to.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CORE_FUNCTION_NAMES } from "../../../lib/domain/expression/vocabulary/names.generated";
import {
	FUNCTION_VECTORS,
	functionVectorSource,
	NODE_TEST_VECTORS,
	nodeTestVectorSource,
	vectorRepeats,
} from "../../../lib/domain/expression/vocabulary/vectors";

const outputArgument = process.argv[2];
if (!outputArgument)
	throw new Error(
		"Usage: node --conditions=react-server --import tsx proof/native/producers/emit-function-vectors.ts OUTPUT_DIRECTORY",
	);
const output = resolve(outputArgument);
mkdirSync(output, { recursive: true });

const vectors = [
	...FUNCTION_VECTORS.map((vector) => ({
		id: vector.id,
		function: vector.function,
		source: functionVectorSource(vector),
		repeats: Object.fromEntries(vectorRepeats(vector.args)),
	})),
	...NODE_TEST_VECTORS.map((vector) => ({
		id: vector.id,
		function: null,
		source: nodeTestVectorSource(vector),
		repeats: { row: vector.rows },
	})),
];
const ids = new Set(vectors.map((vector) => vector.id));
if (ids.size !== vectors.length)
	throw new Error(
		"Two function vectors share an id; the golden keys each by its id.",
	);
const covered = new Set(FUNCTION_VECTORS.map((vector) => vector.function));
const uncovered = CORE_FUNCTION_NAMES.filter((name) => !covered.has(name));
if (uncovered.length)
	throw new Error(`Core functions with no vector: ${uncovered.join(", ")}.`);

writeFileSync(
	resolve(output, "vectors.json"),
	`${JSON.stringify({ functions: CORE_FUNCTION_NAMES, vectors }, null, "\t")}\n`,
);
console.log(output);
