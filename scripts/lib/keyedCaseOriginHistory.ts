import { convert as convertReleasedConnect } from "@/lib/db/releasedConnectShape.mjs";

/** Keep the released snapshot's case change coordinates. Project the old
 * Connect representation through the same exact conversion the cutover used
 * before admitting the document and replaying its original mutation suffix. */
export function projectKeyedCaseHistory(appId: string) {
	return (snapshot: unknown): unknown => {
		if (
			snapshot === null ||
			typeof snapshot !== "object" ||
			!("appId" in snapshot) ||
			snapshot.appId !== appId
		)
			throw new Error(
				"The historical case-key snapshot belongs to a different app.",
			);
		return Object.hasOwn(snapshot, "connectType")
			? convertReleasedConnect(snapshot, null, { appId })
			: snapshot;
	};
}
