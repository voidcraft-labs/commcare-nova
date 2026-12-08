import { z } from "zod";
import type { DeploymentReferenceEvidence } from "@/lib/deployment/hqChanges/reference";
import {
	activePropertyRenamesSchema,
	displayedPropertyRenamesSchema,
} from "@/lib/deployment/hqChanges/referenceFold";
import * as currentReader from "./deploymentFoldReader";

const sourceResult = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("ok"),
		doc: z.record(z.string(), z.unknown()),
		published: z.record(z.string(), z.unknown()),
		identity: z.record(z.string(), z.unknown()),
		projectId: z.string().min(1),
		editorBefore: z.boolean(),
		actors: z.array(z.string().min(1)),
		renamesSince: displayedPropertyRenamesSchema,
		activeRenames: activePropertyRenamesSchema,
	}),
	z.strictObject({ kind: z.literal("app-moved") }),
	z.strictObject({ kind: z.literal("nova-updated") }),
]);

const admittedDialect = Symbol("deployment fold dialect");
export interface DeploymentFoldMigration {
	readonly [admittedDialect]: true;
	readonly provenance: string;
	readonly readHead: (text: string) => unknown;
	readonly readReference: (
		head: string,
		evidence: DeploymentReferenceEvidence,
	) => z.infer<typeof sourceResult>;
	readonly convert: (
		snapshot: unknown,
		app: { appId: string; projectId: string },
	) => unknown;
}

/** A repair in the currently served representation never converts a document. */
export const sameRepresentationFold: DeploymentFoldMigration = {
	[admittedDialect]: true,
	provenance: "same-representation-v2",
	readHead: currentReader.readHead,
	readReference(head, evidence) {
		return sourceResult.parse(currentReader.readReference(head, evidence));
	},
	convert(snapshot) {
		return snapshot;
	},
};
