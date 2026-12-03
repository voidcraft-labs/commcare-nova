"use client";

import { useState } from "react";
import { Button } from "@/components/shadcn/button";

export default function PreviewHostAuthorization({
	app,
	challenge,
}: {
	app?: string;
	challenge?: string;
}) {
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const [link, setLink] = useState<string>();
	async function authorize() {
		setPending(true);
		setFailed(false);
		try {
			const response = await fetch("/api/android-preview/host", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ app, challenge }),
			});
			if (!response.ok) throw new Error("Android Preview could not connect.");
			const reply: { token?: unknown } = await response.json();
			if (typeof reply.token !== "string")
				throw new Error("This connection could not be read.");
			setLink(`/android-preview/finish#${encodeURIComponent(reply.token)}`);
		} catch {
			setFailed(true);
		} finally {
			setPending(false);
		}
	}
	return (
		<main className="mx-auto max-w-md space-y-4 p-8">
			<h1 className="text-2xl font-semibold">Connect Android Preview</h1>
			<p>Android Preview can use your current Nova sign-in on this device.</p>
			{link ? (
				<a className="text-nova-violet underline" href={link}>
					Return to Android Preview
				</a>
			) : (
				<Button
					type="button"
					disabled={pending || !app || !challenge}
					onClick={authorize}
				>
					{pending ? "Connecting" : "Connect this device"}
				</Button>
			)}
			{failed && (
				<p role="alert">
					The device could not connect. You can start again from Nova.
				</p>
			)}
		</main>
	);
}
