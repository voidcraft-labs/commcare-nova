import PreviewHostAuthorization from "./PreviewHostAuthorization";

export default async function AndroidPreviewAuthorizePage({
	searchParams,
}: {
	searchParams: Promise<{ app?: string; challenge?: string }>;
}) {
	const { app, challenge } = await searchParams;
	return <PreviewHostAuthorization app={app} challenge={challenge} />;
}
