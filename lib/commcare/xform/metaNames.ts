import type { FormMetadataRole } from "@/lib/domain/expression/formMetadata";

export const formMetaNames = {
	"device-id": "deviceID",
	"started-at": "timeStart",
	"finished-at": "timeEnd",
	username: "username",
	"worker-id": "userID",
	"instance-id": "instanceID",
	"app-version": "appVersion",
	"clock-drift": "drift",
	location: "location",
} as const satisfies Record<FormMetadataRole, string>;
