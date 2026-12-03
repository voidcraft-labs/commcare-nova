function companionInstallUrl(): URL | undefined {
	const configured = process.env.NOVA_ANDROID_PREVIEW_INSTALL_URL;
	if (!configured || !URL.canParse(configured)) return;
	const url = new URL(configured);
	if (url.protocol === "https:" && !url.username && !url.password) return url;
}

export default function AndroidPreviewOpenPage() {
	const install = companionInstallUrl();
	return (
		<main className="mx-auto max-w-md space-y-4 p-8">
			<h1 className="text-2xl font-semibold">Open Nova Android Preview</h1>
			<p>
				This action needs the Nova Android Preview companion. After installing
				it, return to your Preview tab and open the action again.
			</p>
			{install && (
				<a className="text-nova-violet underline" href={install.href}>
					Get Nova Android Preview
				</a>
			)}
		</main>
	);
}
