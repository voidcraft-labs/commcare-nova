import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { COMMCARE_SERVERS } from "@/lib/commcare/servers";
import { PROOF_SERVER } from "./defaults";

interface RetainedAudience {
	readonly appId: string;
	readonly domain: string;
	readonly username: string;
	readonly answers: Readonly<
		Record<
			string,
			{
				readonly status: number;
				readonly headers?: Record<string, string>;
				readonly body?: string;
			}
		>
	>;
}

/** Replay only the pinned HQ answers. The production export still performs
 * every lookup validation, including roster and native restore decoding. */
export async function readRetainedAssignedAudience(
	directory: string,
	domain: string,
) {
	let text: string;
	try {
		text = await readFile(
			join(directory, "assigned-choice-reads.json"),
			"utf8",
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const receipt = JSON.parse(text) as RetainedAudience;
	if (receipt.domain !== domain) return;
	const creds = {
		server: PROOF_SERVER,
		username: receipt.username,
		apiKey: "retained-assignment-proof",
	};
	return {
		target: { creds, domain, appId: receipt.appId },
		async replay<T>(prepare: () => Promise<T>): Promise<T> {
			const agent = new MockAgent();
			agent.disableNetConnect();
			const host = new URL(COMMCARE_SERVERS[PROOF_SERVER].baseUrl).origin;
			const pool = agent.get(host);
			for (const [path, answer] of Object.entries(receipt.answers))
				pool
					.intercept({
						path,
						method: "GET",
						headers: {
							authorization: `ApiKey ${creds.username}:${creds.apiKey}`,
						},
					})
					.reply(answer.status, answer.body ?? "", { headers: answer.headers })
					.persist();
			const previous = getGlobalDispatcher();
			setGlobalDispatcher(agent);
			try {
				return await prepare();
			} finally {
				setGlobalDispatcher(previous);
				await agent.close();
			}
		},
	};
}
