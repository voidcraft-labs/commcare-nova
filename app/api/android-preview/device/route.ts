import { z } from "zod";
import { ApiError, handleApiError, readJsonBody } from "@/lib/apiError";
import {
	claimAndroidPreviewCallout,
	completeAndroidPreviewCallout,
} from "@/lib/db/androidPreviewCallouts";
import {
	ANDROID_COMPANION_BODY_LIMIT,
	androidCompanionResult,
	androidCompanionSecret,
} from "@/lib/preview/engine/androidCompanionProtocol";

const bodySchema = z.discriminatedUnion("operation", [
	z.strictObject({ operation: z.literal("claim") }),
	z.strictObject({
		operation: z.literal("reply"),
		result: androidCompanionResult,
	}),
]);
const cache = { "Cache-Control": "no-store" };
const expired = () =>
	Response.json({ kind: "expired" }, { status: 410, headers: cache });

/** Android receives one capability through its verified App Link. Only
 * the device uses this endpoint. It receives no browser session cookie,
 * app credentials or permission to query records. */
export async function POST(request: Request): Promise<Response> {
	try {
		const header = request.headers.get("authorization");
		const credential = androidCompanionSecret.safeParse(
			header?.startsWith("Bearer ") ? header.slice(7) : undefined,
		);
		if (!credential.success) return expired();
		const body = bodySchema.safeParse(
			await readJsonBody(request, ANDROID_COMPANION_BODY_LIMIT),
		);
		if (!body.success)
			throw new ApiError("This Android response could not be read.", 400);
		if (body.data.operation === "claim") {
			const claimed = await claimAndroidPreviewCallout(credential.data);
			return claimed === undefined
				? expired()
				: Response.json(claimed, { headers: cache });
		}
		return (await completeAndroidPreviewCallout(
			credential.data,
			body.data.result,
		))
			? new Response(null, { status: 204, headers: cache })
			: expired();
	} catch (error) {
		return handleApiError(
			error instanceof Error ? error : new Error("Android callout failed."),
		);
	}
}
