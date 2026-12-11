/** Metadata in the order the worker's primary form instance supplies it. */
export const FORM_METADATA_ROLES = [
	"device-id",
	"started-at",
	"finished-at",
	"username",
	"worker-id",
	"instance-id",
	"app-version",
	"clock-drift",
	"location",
] as const;

export type FormMetadataRole = (typeof FORM_METADATA_ROLES)[number];

export function isFormMetadataClock(role: FormMetadataRole): boolean {
	return role === "started-at" || role === "finished-at";
}
