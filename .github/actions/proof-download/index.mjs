import { client } from "../../../proof/ci/artifacts.mjs";
import { downloadNamed } from "../../../proof/ci/download.mjs";

const words = (value = "") => value.trim().split(/\s+/).filter(Boolean);

try {
	const counts = words(process.env["INPUT_SHARD-COUNTS"]);
	const labels = words(process.env.INPUT_LABELS);
	const names = labels.map((label) => `${process.env.INPUT_PREFIX}${label}${process.env.INPUT_SUFFIX}`);
	for (const pair of counts) {
		const match = /^([a-z0-9-]+):([1-9][0-9]*)=([1-9][0-9]*)$/.exec(pair);
		const count = Number(match?.[3]);
		// The emitting workflow validates how many shards it can dispatch.
		if (!match || !Number.isSafeInteger(count)) throw new Error(`Invalid proof shard count: ${pair}.`);
		const [, label, attempt] = match;
		for (let shard = 1; shard <= count; shard++) {
			names.push(`proof-out-${label}-${attempt}-${shard}`);
		}
	}
	await downloadNamed(await client(), {
		names,
		allowMissing: process.env["INPUT_ALLOW-MISSING"] === "true",
		directory: process.env.INPUT_PATH,
	});
} catch (error) {
	console.error(error);
	process.exitCode = 1;
}
