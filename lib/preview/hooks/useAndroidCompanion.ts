"use client";

import { useEffect, useRef, useState } from "react";
import type { Uuid } from "@/lib/domain/uuid";
import {
	androidPreviewCalloutBridge,
	canOpenAndroidCompanion,
	openAndroidCompanion,
	runsInAndroidPreviewHost,
} from "../androidCompanion";
import type {
	AndroidCompanionFrame,
	AndroidCompanionLaunch,
	AndroidCompanionResult,
} from "../engine/androidCompanionProtocol";

type OpenRequest = Awaited<ReturnType<typeof openAndroidCompanion>>;

interface Attempt {
	readonly controller: AbortController;
	opened?: OpenRequest;
	keep?: boolean;
}

function waitForPoll(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, document.hidden ? 3_000 : 1_000);
		if (signal.aborted) finish();
		else signal.addEventListener("abort", finish, { once: true });
	});
}

async function retire(attempt: Attempt) {
	attempt.controller.abort();
	try {
		if (!attempt.keep) await attempt.opened?.retire();
	} catch {
		// The bounded server expiry also retires a closed or offline tab.
	}
}

export function useAndroidCompanion(frame: AndroidCompanionFrame | undefined) {
	const [available, setAvailable] = useState(false);
	const [hosted, setHosted] = useState(false);
	const [link, setLink] = useState<string>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const current = useRef<Attempt | undefined>(undefined);
	const frameKey = frame && JSON.stringify(frame);
	useEffect(() => {
		setAvailable(canOpenAndroidCompanion(navigator.userAgent));
		setHosted(
			runsInAndroidPreviewHost(navigator.userAgent) &&
				androidPreviewCalloutBridge() !== undefined,
		);
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Moving to a new signed frame retires the prior claim.
	useEffect(() => {
		setLink(undefined);
		setPending(false);
		setError(undefined);
		return () => {
			const previous = current.current;
			current.current = undefined;
			if (previous) void retire(previous);
		};
	}, [frameKey]);

	async function start(
		owner: Uuid,
		request:
			| AndroidCompanionLaunch
			| ((signal: AbortSignal) => Promise<AndroidCompanionLaunch>),
		receive: (
			result: AndroidCompanionResult,
			signal: AbortSignal,
			id: Uuid,
		) => Promise<boolean | undefined>,
	): Promise<void> {
		if (!frame || !available || current.current) return;
		const attempt: Attempt = { controller: new AbortController() };
		current.current = attempt;
		const signal = attempt.controller.signal;
		setPending(true);
		setLink(undefined);
		setError(undefined);
		try {
			const payload =
				typeof request === "function" ? await request(signal) : request;
			if (signal.aborted) return;
			const opened = await openAndroidCompanion(frame, owner, payload, signal);
			attempt.opened = opened;
			if (signal.aborted) return;
			const bridge = hosted ? androidPreviewCalloutBridge() : undefined;
			if (bridge) bridge.postMessage(opened.link);
			else setLink(opened.link);
			while (!signal.aborted) {
				await waitForPoll(signal);
				if (signal.aborted) break;
				const read = await opened.read(signal);
				if (signal.aborted) break;
				if (read.kind === "pending") continue;
				if (read.kind === "expired")
					throw new Error(
						"This Android request expired. You can open the app again.",
					);
				attempt.keep = (await receive(read.result, signal, opened.id)) === true;
				break;
			}
		} catch (failure) {
			if (!signal.aborted)
				setError(
					failure instanceof Error
						? failure.message
						: "The Android result could not reach Preview.",
				);
		} finally {
			if (current.current === attempt) {
				current.current = undefined;
				if (!signal.aborted) {
					setLink(undefined);
					setPending(false);
				}
			}
			await retire(attempt);
		}
	}

	function cancel() {
		const attempt = current.current;
		current.current = undefined;
		setLink(undefined);
		setPending(false);
		if (attempt) void retire(attempt);
	}

	return { available, hosted, start, cancel, link, pending, error };
}
