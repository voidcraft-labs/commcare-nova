import "server-only";

import { log } from "@/lib/logger";
import { DeploymentError } from "../errors";

/**
 * How a check that threw is logged. Nobody is told (the check is a hint), so
 * the log is the only trace: an expected rejection (a `DeploymentError`, such
 * as the app deleted meanwhile) is logged at warn with its message, and
 * anything else is a defect, logged at error with the error itself so it
 * reaches Sentry.
 */
export function logCheckFailure(
	error: unknown,
	context: { readonly appId: string; readonly domain?: string },
): void {
	if (error instanceof DeploymentError) {
		log.warn("[hq-changes] check failed", {
			...context,
			code: error.code,
			error: error.message,
		});
		return;
	}
	log.error("[hq-changes] check failed", error, context);
}
