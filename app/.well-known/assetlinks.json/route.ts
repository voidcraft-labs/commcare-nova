import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export function GET(): NextResponse {
	const certificate = process.env.NOVA_ANDROID_PREVIEW_CERT_SHA256;
	if (!certificate || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(certificate))
		return NextResponse.json([], { headers: { "Cache-Control": "no-cache" } });
	return NextResponse.json(
		[
			{
				relation: ["delegate_permission/common.handle_all_urls"],
				target: {
					namespace: "android_app",
					package_name: "app.commcare.nova.androidpreview",
					sha256_cert_fingerprints: [certificate],
				},
			},
		],
		{ headers: { "Cache-Control": "public, max-age=300" } },
	);
}
