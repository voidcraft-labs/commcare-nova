/** Bounded local quality trial through the production architect and peer. */
import "./lib/loadEnv";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { UIMessageChunk } from "ai";
import { Command } from "commander";
import { z } from "zod";
import { readDesignSession } from "@/lib/agent/anatomy/recorded";
import { captureModelRequests } from "@/lib/agent/anatomy/requestCapture";
import { runBuildOrchestration } from "@/lib/agent/build/orchestrator";
import {
	appendOrchestrationEventInTransaction,
	completeBuildOrchestration,
} from "@/lib/agent/build/orchestratorState";
import type { AttachmentCondenser } from "@/lib/agent/documentExtraction";
import { ensureStoredExtract } from "@/lib/agent/documentExtractionStore";
import { meterSubGenerationUsage } from "@/lib/agent/modelRunContext";
import {
	AgentModelStepError,
	type AgentModelStepFn,
	productionModelStep,
} from "@/lib/agent/modelStep";
import {
	createModelCallTransport,
	createNovaOpenAI,
} from "@/lib/agent/openaiProvider";
import { productionSourceMaterialDeps } from "@/lib/agent/sources.server";
import { streamObjectWith } from "@/lib/agent/subGeneration";
import { askQuestionsInputSchema } from "@/lib/agent/tools/askQuestions";
import { getAuthDb } from "@/lib/auth/db";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import type { NovaUIMessage as UIMessage } from "@/lib/chat/attachmentRefs";
import { inputRoundSchema } from "@/lib/chat/inputRound";
import { commitThreadInputPause } from "@/lib/chat/threadInputRounds";
import { claimAndReserveRun, failApp, loadApp } from "@/lib/db/apps";
import { settleAndRelease } from "@/lib/db/credits";
import {
	assertDesignSessionRunAuthorityInTransaction,
	claimAndReserveDesignSessionRun,
	createAndClaimDesignSessionRun,
	failAndRefundDesignSessionRun,
	loadDesignSession,
} from "@/lib/db/designSessions";
import { materializeCaseStoreSchemas } from "@/lib/db/materializeCaseStoreSchemas";
import { insertReadyAsset } from "@/lib/db/mediaAssets";
import { getAppDb, withAppTx } from "@/lib/db/pg";
import {
	checkInputRoundInTransaction,
	consumeInputRoundInTransaction,
	loadThread,
	loadThreadSelectedSources,
	upsertThreadTurn,
} from "@/lib/db/threads";
import { UsageAccumulator } from "@/lib/db/usage";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { asMediaAssetId, gcsObjectKeyFor } from "@/lib/domain/multimedia";
import { MODEL_ROLES } from "@/lib/models";
import { createProject } from "@/lib/projects/manage";
import { uploadAssetBytes } from "@/lib/storage/media";
import {
	countAuthoringInput,
	countedInputReservation,
} from "./lib/authoringInputCount";
import {
	completedPilotCharge,
	pilotReservation,
	readPilotLedger,
	standardPilotTransport,
	withPilotLedger,
} from "./lib/authoringPilotLedger";
import {
	loadTrialConfig,
	type TrialRole,
	trialCodeIdentity,
	verifyTrialResume,
	verifyTrialWire,
} from "./lib/authoringTrialConfig";
import {
	priorTrialRuns,
	remainingTrialBudget,
} from "./lib/authoringTrialHistory";
import { persistArchitectTrialResponse } from "./lib/authoringTrialThread";
import {
	answerTrialQuestion,
	foldTrialChunks,
	trialConversationWithResponse,
} from "./lib/authoringTrialTranscript";

const options = new Command()
	.description(
		"Run a local architect trial. Keeps its synthetic app and dedicated Project for inspection; captures full messages and credential-free requests in a private directory.",
	)
	.requiredOption("--task <file>", "synthetic user request")
	.requiredOption("--out <directory>", "new private artifact directory")
	.requiredOption("--ledger <file>", "shared spend ledger, at most $200")
	.option(
		"--resume <directory>",
		"resume this prior trial’s saved app and conversation",
	)
	.option("--document <file>", "attach and extract one UTF-8 text source")
	.option(
		"--library-document <file>",
		"add an unprepared UTF-8 source to the Project library without attaching it (repeatable)",
		(value: string, previous: string[]) => [...previous, value],
		[],
	)
	.option(
		"--answers <file>",
		"ordinary answers to the prior pending question card",
	)
	.option("--feedback <file>", "independent observations to add when resuming")
	.option(
		"--trial-config <file>",
		"Expected roles, bounded runtime, and review policy",
	)
	.option("--confirm-paid", "authorize this bounded trial")
	.option(
		"--dry-run",
		"verify setup and capture source without calling a model",
	)
	.parse()
	.opts<{
		task: string;
		out: string;
		ledger: string;
		resume?: string;
		feedback?: string;
		answers?: string;
		document?: string;
		libraryDocument: string[];
		trialConfig?: string;
		confirmPaid?: boolean;
		dryRun?: boolean;
	}>();
// Preserve the models' output capacity, including reasoning. Explicit production
// limits (for example translation's 32k) pass through unchanged.
const MAX_OUTPUT_TOKENS = 128_000;
const TRIAL_CEILING_USD = 30;

async function main() {
	const config = await loadTrialConfig(options.trialConfig, "architect");
	const trialIdentity = {
		config,
		code: await trialCodeIdentity(!options.dryRun),
		ledger: resolve(options.ledger),
	};
	if (options.resume) await verifyTrialResume(options.resume, trialIdentity);
	const url = new URL(process.env.NOVA_DB_LOCAL_URL ?? "");
	if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
		throw new Error("A loopback local database is required.");
	if (!options.dryRun && (!options.confirmPaid || !process.env.OPENAI_API_KEY))
		throw new Error("Paid trials require --confirm-paid and OPENAI_API_KEY.");
	const output = resolve(options.out);
	await mkdir(output, { mode: 0o700 });
	const save = (name: string, value: unknown) =>
		writeFile(resolve(output, name), JSON.stringify(value, null, 2), {
			mode: 0o600,
		});
	await save("trial-config.json", trialIdentity);
	const task = await readFile(resolve(options.task), "utf8");
	if (options.resume && options.libraryDocument.length)
		throw new Error(
			"Resume reuses its Project library; new source fixtures are not allowed.",
		);
	const libraryDocuments = await Promise.all(
		options.libraryDocument.map(async (path) => {
			const bytes = await readFile(resolve(path));
			if (bytes.length > 100_000)
				throw new Error("Trial text documents must be at most 100 KB.");
			return {
				filename: basename(path),
				bytes,
				contentHash: createHash("sha256").update(bytes).digest("hex"),
			};
		}),
	);
	await save(
		"library-fixtures.json",
		libraryDocuments.map(({ bytes, ...document }) => ({
			...document,
			source: bytes.toString("utf8"),
		})),
	);
	if ((options.feedback || options.answers) && !options.resume)
		throw new Error("Feedback or answers require a prior trial.");
	const feedback = options.feedback
		? await readFile(resolve(options.feedback), "utf8")
		: undefined;
	if (feedback) await save("feedback.json", { text: feedback });
	await save("task.json", {
		text: task,
		sha256: createHash("sha256").update(task).digest("hex"),
	});
	const paths = [
		"scripts/evaluate-architect.ts",
		"lib/agent/prompts.ts",
		"lib/agent/build/orchestrator.ts",
		"lib/agent/build/architectLoop.ts",
		"lib/agent/build/authoringTools.ts",
		"lib/agent/build/authoringSession.ts",
		"lib/agent/translation/translateLanguage.ts",
		"lib/models.ts",
		"scripts/lib/authoringPilotLedger.ts",
		"scripts/lib/authoringInputCount.ts",
		"scripts/lib/authoringTrialHistory.ts",
		"scripts/lib/authoringTrialConfig.ts",
	];
	await save(
		"source.json",
		await Promise.all(
			paths.map(async (path) => {
				const content = await readFile(resolve(path), "utf8");
				return {
					path,
					content,
					sha256: createHash("sha256").update(content).digest("hex"),
				};
			}),
		),
	);
	const auth = await getAuthDb();
	const actor = await auth
		.selectFrom("auth_user")
		.select("id")
		.where("email", "=", "agent@dimagi.com")
		.executeTakeFirstOrThrow();
	if (options.dryRun) {
		await save("dry-run.json", {
			models: MODEL_ROLES,
			maxRequests: config.maxRequests,
			timeoutMinutes: config.timeoutMinutes,
			reviewPolicy: config.reviewPolicy,
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			trialCeilingUsd: TRIAL_CEILING_USD,
		});
		return;
	}
	await withPilotLedger(resolve(options.ledger), async (ledgerFile) => {
		const ledger = readPilotLedger(
			JSON.parse(await readFile(ledgerFile.path, "utf8")),
		);
		const startingSpend = ledger.estimatedSpentUsd;
		const trialRunIds: string[] = [];
		const runId = randomUUID();
		trialRunIds.push(runId);
		let userMessages: UIMessage[] = [
			{
				id: randomUUID() as string,
				role: "user" as const,
				parts: [{ type: "text" as const, text: task }],
			},
		];
		let resumedApp: Awaited<ReturnType<typeof loadApp>> = null;
		let resumedThread: Awaited<ReturnType<typeof loadThread>> = null;
		let prior:
			| {
					appId: string;
					designSessionId: string;
					projectId: string;
					threadId: string;
			  }
			| undefined;
		if (options.resume) {
			const previous = resolve(options.resume);
			prior = z
				.object({
					appId: z.uuid(),
					designSessionId: z.uuid(),
					projectId: z.string(),
					threadId: z.uuid(),
				})
				.parse(
					JSON.parse(await readFile(resolve(previous, "run.json"), "utf8")),
				);
			const priorTask = z
				.object({ text: z.string() })
				.parse(
					JSON.parse(await readFile(resolve(previous, "task.json"), "utf8")),
				);
			if (priorTask.text !== task)
				throw new Error("Resume requires the original trial request.");
			resumedApp = await loadApp(prior.appId);
			const session = await loadDesignSession(prior.designSessionId);
			resumedThread = await loadThread(
				{ kind: "design-session", designSessionId: prior.designSessionId },
				prior.threadId,
				actor.id,
			);
			const savedRound = inputRoundSchema.parse(
				JSON.parse(
					await readFile(resolve(previous, "input-round.json"), "utf8"),
				),
			);
			if (
				!resumedThread?.holder_nonce ||
				resumedThread.input_round?.id !== savedRound.id ||
				resumedThread.input_round.state !== "pending"
			)
				throw new Error(
					"Resume requires its original pending invitation and holder.",
				);
			if (
				!session ||
				session.owner_user_id !== actor.id ||
				session.project_id !== prior.projectId ||
				(resumedApp &&
					(resumedApp.owner !== actor.id ||
						resumedApp.project_id !== prior.projectId ||
						resumedApp.status === "complete"))
			)
				throw new Error(
					"Resume requires this actor's unfinished trial in its original Project.",
				);
			const saved = JSON.parse(
				await readFile(resolve(previous, "conversation.json"), "utf8"),
			) as UIMessage[];
			trialRunIds.push(
				...(await priorTrialRuns(previous, prior.appId, prior.designSessionId)),
			);
			const { appId, designSessionId } = prior;
			const recordedRuns = await (await getAppDb())
				.selectFrom("run_summaries")
				.select("run_id")
				.where((eb) =>
					eb.or([
						eb("app_id", "=", appId),
						eb("design_session_id", "=", designSessionId),
					]),
				)
				.execute();
			trialRunIds.push(...recordedRuns.map((run) => run.run_id));
			for (const authorityRun of [resumedApp?.run_id, session.run_id])
				if (authorityRun) trialRunIds.push(authorityRun);
			userMessages = saved;
			if (
				!userMessages.some(
					(m) =>
						m.role === "user" &&
						m.parts.some((p) => p.type === "text" && p.text === task),
				)
			)
				throw new Error("The original request identity is unavailable.");
			if (options.answers) {
				const events: unknown[] = JSON.parse(
					await readFile(resolve(previous, "events.json"), "utf8"),
				);
				const questionSchema = z.object({
					type: z.literal("tool-input-available"),
					toolName: z.literal("askQuestions"),
					toolCallId: z.string(),
					input: askQuestionsInputSchema,
				});
				const questions = events.flatMap((event) => {
					const parsed = questionSchema.safeParse(event);
					return parsed.success ? [parsed.data] : [];
				});
				const question = questions.at(-1);
				if (!question)
					throw new Error("The prior trial has no pending question card.");
				const answers = z
					.record(z.string(), z.string())
					.parse(JSON.parse(await readFile(resolve(options.answers), "utf8")));
				if (
					question.input.questions.some(
						(_, index) => !answers[String(index)]?.trim(),
					)
				)
					throw new Error("Every question needs an ordinary user answer.");
				userMessages = answerTrialQuestion(
					userMessages,
					question.toolCallId,
					answers,
				);
				await save("answers.json", { question, answers });
			}
		}
		if (
			feedback &&
			!userMessages.some((m) =>
				m.parts.some((part) => part.type === "text" && part.text === feedback),
			)
		)
			userMessages.push({
				id: randomUUID(),
				role: "user",
				parts: [{ type: "text", text: feedback }],
			});
		const project = prior
			? { id: prior.projectId }
			: await createProject(
					actor.id,
					`Architect trial ${randomUUID().slice(0, 8)}`,
				);
		const threadId = prior?.threadId ?? randomUUID();
		const streamId = randomUUID();
		const resumeContinuation =
			prior && resumedThread
				? {
						check: async (
							tx: Parameters<typeof checkInputRoundInTransaction>[0],
						) => {
							if (!prior || !resumedThread)
								throw new Error("Trial continuation is unavailable.");
							await checkInputRoundInTransaction(tx, {
								target: {
									kind: "design-session",
									designSessionId: prior.designSessionId,
								},
								threadId,
								inputRoundId: resumedThread.input_round?.id,
								holderNonce: resumedThread.holder_nonce ?? null,
								actorUserId: actor.id,
								runId: resumedThread.run_id,
								messages: userMessages,
							});
						},
						commit: async (
							tx: Parameters<typeof checkInputRoundInTransaction>[0],
							holderNonce: string,
						) => {
							if (!prior) throw new Error("Trial continuation is unavailable.");
							const started = await upsertThreadTurn(
								{
									target: {
										kind: "design-session",
										designSessionId: prior.designSessionId,
									},
									threadId,
									streamId,
									runId,
									holderNonce,
									threadType: "build",
									messages: userMessages,
									expectedProjectId: project.id,
								},
								tx,
							);
							if (!started)
								throw new Error(
									"The accepted trial thread could not be opened.",
								);
							await consumeInputRoundInTransaction(tx, {
								threadId,
								streamId,
								messages: userMessages,
							});
						},
					}
				: undefined;
		const claim = prior
			? {
					designSessionId: prior.designSessionId,
					proposedAppId: prior.appId,
					...(resumedApp
						? await claimAndReserveRun(
								prior.appId,
								"build",
								runId,
								actor.id,
								1,
								prior.projectId,
								undefined,
								{
									requireModeMatchesStatus: true,
									continuation: resumeContinuation,
								},
							)
						: await claimAndReserveDesignSessionRun(
								prior.designSessionId,
								runId,
								actor.id,
								1,
								prior.projectId,
								undefined,
								resumeContinuation,
							)),
				}
			: await createAndClaimDesignSessionRun({
					projectId: project.id,
					actorUserId: actor.id,
					runId,
					cost: 1,
				});

		const meter = new UsageAccumulator({
			target:
				resumedApp && prior
					? { kind: "app", appId: prior.appId }
					: { kind: "design-session", designSessionId: claim.designSessionId },
			userId: actor.id,
			runId,
			holderNonce: claim.holderNonce,
			model: MODEL_ROLES.architect.modelId,
			promptMode: "build",
			appReady: false,
			moduleCount: resumedApp?.module_count ?? 0,
			didReserve: true,
			reservedAmount: 1,
			chargePeriod: claim.reservation.period,
		});
		const abort = new AbortController();
		const stop = () => abort.abort(new Error("Trial cancelled."));
		let deadline: ReturnType<typeof setTimeout> | undefined;
		let closeTransport: (() => Promise<void>) | undefined;
		let requests = 0;
		let currentCall: Record<string, unknown> | undefined;
		let activeRole: TrialRole | undefined;
		const events: unknown[] = [];
		const uiChunks: UIMessageChunk[] = [];
		const trailingMessage = userMessages.at(-1);
		const responseSeed =
			trailingMessage?.role === "assistant" ? trailingMessage : undefined;
		const threadTarget = {
			kind: "design-session" as const,
			designSessionId: claim.designSessionId,
		};
		let threadStarted = prior !== undefined;
		let completed = false;
		let paused = false;
		try {
			const transport = createModelCallTransport();
			closeTransport = () => transport.destroy();
			deadline = setTimeout(
				() => abort.abort(new Error("Trial time limit reached.")),
				config.timeoutMinutes * 60_000,
			);
			process.once("SIGINT", stop);
			process.once("SIGTERM", stop);
			await save("run.json", {
				runId,
				appId: claim.proposedAppId,
				designSessionId: claim.designSessionId,
				threadId,
				projectId: project.id,
				actorUserId: actor.id,
				models: MODEL_ROLES,
				trialConfig: config,
				startedAt: new Date().toISOString(),
				trialRunIds,
				startingSpend,
				userMessages,
				...(options.resume && { resumedFrom: resolve(options.resume) }),
			});
			const provider = createNovaOpenAI(
				process.env.OPENAI_API_KEY ?? "",
				standardPilotTransport(
					captureModelRequests(transport.fetch, async (request) => {
						if (requests >= config.maxRequests)
							throw new Error("Trial request limit reached.");
						if (!activeRole)
							throw new Error("Model request has no semantic trial role.");
						const parsedRequest = verifyTrialWire(
							request.body,
							config,
							activeRole,
						);
						const outputCeiling = parsedRequest.max_output_tokens;
						let reservedUsd = pilotReservation(
							parsedRequest.model,
							Buffer.byteLength(request.body),
							outputCeiling,
						);
						const remaining = remainingTrialBudget(
							ledger,
							trialRunIds,
							TRIAL_CEILING_USD,
							claim.designSessionId,
						);
						let inputTokenCount: number | undefined;
						if (reservedUsd > remaining) {
							inputTokenCount = await countAuthoringInput({
								body: request.body,
								apiKey: process.env.OPENAI_API_KEY ?? "",
								signal: abort.signal,
							});
							reservedUsd = countedInputReservation(
								parsedRequest.model,
								inputTokenCount,
								outputCeiling,
							);
						}
						if (reservedUsd > remaining)
							throw new Error("Trial spend limit reached.");

						requests += 1;
						currentCall = {
							runId,
							trialId: claim.designSessionId,
							request: requests,
							reservedUsd,
							model: parsedRequest.model,
							role: activeRole,
							reasoningEffort: parsedRequest.reasoning.effort,
							serviceTier: "default",
							...(inputTokenCount === undefined ? {} : { inputTokenCount }),
							status: "pending",
							sha256: request.sha256,
						};
						ledger.calls.push(currentCall);
						ledger.estimatedSpentUsd += reservedUsd;
						await ledgerFile.save(ledger);
						await writeFile(
							resolve(output, `request-${requests}.json`),
							request.body,
							{ mode: 0o600 },
						);
						console.log(
							JSON.stringify({
								request: requests,
								estimatedSpentUsd: ledger.estimatedSpentUsd,
							}),
						);
					}),
				),
			);
			const stepFor = (
				role: "architect" | "peer" | "translator",
			): AgentModelStepFn => {
				const config = MODEL_ROLES[role];
				const production = productionModelStep(
					provider(config.modelId),
					config.reasoningEffort,
					`nova:${role}:${claim.designSessionId}`,
				);
				return async (request) => {
					activeRole = role;
					currentCall = undefined;
					const settle = async (
						usage: { inputTokens?: number; outputTokens?: number } | undefined,
					) => {
						if (!currentCall || !usage) return;
						const reserved = Number(currentCall.reservedUsd);
						const charge = completedPilotCharge(
							config.modelId,
							usage,
							reserved,
						);
						Object.assign(currentCall, charge, {
							model: config.modelId,
							role,
							usage,
						});
						ledger.estimatedSpentUsd += charge.estimatedUsd - reserved;
						await ledgerFile.save(ledger);
					};
					try {
						const result = await production({
							...request,
							maxOutputTokens: request.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
						});
						await settle(result.usage);
						await save(`response-${requests}.json`, { role, ...result });
						console.log(
							JSON.stringify({
								completedRequest: requests,
								role,
								tools: result.toolCalls.map((call) => call.toolName),
								estimatedSpentUsd: ledger.estimatedSpentUsd,
							}),
						);
						return result;
					} catch (error) {
						if (error instanceof AgentModelStepError) await settle(error.usage);
						throw error;
					}
				};
			};
			const condenser: AttachmentCondenser = {
				async extractDocumentStructured(opts) {
					activeRole = "documentExtractor";
					currentCall = undefined;
					const result = await streamObjectWith({
						...opts,
						model: provider(opts.model),
						abortSignal: abort.signal,
					});
					if (result.usage)
						meterSubGenerationUsage(meter, result.usage, { model: opts.model });
					if (currentCall) {
						const call = currentCall as Record<string, unknown>;
						const reserved = Number(call.reservedUsd);
						const charge = completedPilotCharge(
							opts.model,
							result.usage ?? {},
							reserved,
						);
						Object.assign(call, charge, {
							model: opts.model,
							role: "documentExtractor",
							usage: result.usage,
						});
						ledger.estimatedSpentUsd += charge.estimatedUsd - reserved;
						await ledgerFile.save(ledger);
					}
					await save(`response-${requests}.json`, {
						role: "documentExtractor",
						...result,
					});
					return {
						object: result.object,
						truncated: result.finishReason === "length",
					};
				},
			};
			if (options.document && !prior) {
				const bytes = await readFile(resolve(options.document));
				if (bytes.length > 100_000)
					throw new Error("Trial text documents must be at most 100 KB.");
				const contentHash = createHash("sha256").update(bytes).digest("hex");
				const gcsObjectKey = gcsObjectKeyFor(project.id, contentHash, ".txt");
				await uploadAssetBytes({
					gcsObjectKey,
					bytes,
					contentType: "text/plain",
					ifAbsent: true,
				});
				const asset = await insertReadyAsset({
					assetId: asMediaAssetId(randomUUID()),
					owner: actor.id,
					project_id: project.id,
					contentHash,
					mimeType: "text/plain",
					kind: "text",
					extension: ".txt",
					sizeBytes: bytes.length,
					gcsObjectKey,
					originalFilename: basename(options.document),
				});
				const extract = await ensureStoredExtract({
					asset,
					documentKind: "text",
					condenser,
					onInflight: "wait",
				});
				await save("extraction.json", {
					source: bytes.toString("utf8"),
					contentHash,
					extract,
					assetId: asset.id,
				});
				if (extract.status !== "ready")
					throw new Error("Document extraction did not complete.");
				userMessages[0].metadata = {
					attachments: [
						{
							assetId: asset.id,
							filename: asset.originalFilename,
							mimeType: asset.mimeType,
							kind: "text",
						},
					],
				};
				const run = JSON.parse(
					await readFile(resolve(output, "run.json"), "utf8"),
				);
				await save("run.json", { ...run, userMessages });
			}
			const libraryAssets = [];
			for (const document of libraryDocuments) {
				const gcsObjectKey = gcsObjectKeyFor(
					project.id,
					document.contentHash,
					".txt",
				);
				await uploadAssetBytes({
					gcsObjectKey,
					bytes: document.bytes,
					contentType: "text/plain",
					ifAbsent: true,
				});
				const asset = await insertReadyAsset({
					assetId: asMediaAssetId(randomUUID()),
					owner: actor.id,
					project_id: project.id,
					contentHash: document.contentHash,
					mimeType: "text/plain",
					kind: "text",
					extension: ".txt",
					sizeBytes: document.bytes.length,
					gcsObjectKey,
					originalFilename: document.filename,
				});
				libraryAssets.push({
					assetId: asset.id,
					filename: document.filename,
					contentHash: document.contentHash,
				});
			}
			await save("library-assets.json", libraryAssets);
			if (!threadStarted)
				threadStarted = await upsertThreadTurn({
					target: threadTarget,
					threadId,
					streamId,
					runId,
					holderNonce: claim.holderNonce,
					threadType: "build",
					messages: userMessages,
					expectedProjectId: project.id,
				});
			if (!threadStarted)
				throw new Error("The trial thread could not be opened.");
			const outcome = await runBuildOrchestration({
				designSessionId: claim.designSessionId,
				proposedAppId: claim.proposedAppId,
				projectId: project.id,
				projectRole: "owner",
				actorUserId: actor.id,
				runId,
				holderNonce: claim.holderNonce,
				threadId,
				messages: userMessages,
				streamId,
				responseMessageId: responseSeed?.id ?? randomUUID(),
				writer: {
					write: (chunk) => {
						events.push(chunk);
						// The orchestrator's data-event arm has a broad string type;
						// the SDK fold validates its actual chunk vocabulary on read.
						uiChunks.push(chunk as UIMessageChunk);
					},
				},
				apiKey: process.env.OPENAI_API_KEY ?? "",
				meter,
				signal: abort.signal,
				materializedAppId: resumedApp ? claim.proposedAppId : null,
				deps: {
					reviewPolicy: config.reviewPolicy,
					sourceDeps: productionSourceMaterialDeps(condenser, {
						authorize: () =>
							withAppTx((tx) =>
								assertDesignSessionRunAuthorityInTransaction(tx, {
									designSessionId: claim.designSessionId,
									actorUserId: actor.id,
									expectedProjectId: project.id,
									holder: {
										mode: "build",
										runId,
										nonce: claim.holderNonce,
									},
								}),
							),
						signal: abort.signal,
					}),
					modelStep: stepFor("architect"),
					peerStep: stepFor("peer"),
					translationStep: stepFor("translator"),
					onToolResult: (role, call, result) => {
						meter.noteToolCall();
						events.push({ role, call, result });
					},
				},
				finalizeCompletion: async (completion) => {
					const app = await loadApp(completion.appId);
					if (!app || app.mutation_seq !== completion.expectedSeq)
						throw new Error("The final app changed before completion.");
					await materializeCaseStoreSchemas({
						appId: completion.appId,
						blueprint: hydratePersistedBlueprint(app.blueprint),
						syncedSeq: completion.expectedSeq,
					});
					const head = await completeBuildOrchestration({
						...completion,
						designSessionId: claim.designSessionId,
						actorUserId: actor.id,
						runId,
						holderNonce: claim.holderNonce,
						expectedProjectId: project.id,
					});
					return { blueprint: app.blueprint, head };
				},
			});
			completed = outcome.kind === "completed";
			if (outcome.kind === "awaiting-input") {
				const responseMessage = await foldTrialChunks(uiChunks, responseSeed);
				if (!responseMessage)
					throw new Error("The paused trial has no assistant response.");
				const session = await loadDesignSession(claim.designSessionId);
				const round = await commitThreadInputPause({
					target: threadTarget,
					holderTarget: session?.app_id
						? { kind: "app", appId: session.app_id }
						: threadTarget,
					threadId,
					streamId,
					runId,
					holderNonce: claim.holderNonce,
					mode: "build",
					actorUserId: actor.id,
					expectedProjectId: project.id,
					responseMessage,
					pause: outcome.pause,
					commitState: async (tx) => {
						await appendOrchestrationEventInTransaction(tx, {
							...outcome.pause.orchestration,
							designSessionId: claim.designSessionId,
							runId,
							holderNonce: claim.holderNonce,
							actorUserId: actor.id,
							expectedProjectId: project.id,
						});
					},
				});
				paused = true;
				const receipt = {
					type: "data-input-round" as const,
					transient: true,
					data: { round },
				};
				events.push(receipt);
				uiChunks.push(receipt);
				await save("input-round.json", round);
			}
			const finish = { type: "finish" as const };
			events.push(finish);
			uiChunks.push(finish);
			await save("outcome.json", outcome);
			if (!completed && !paused) process.exitCode = 1;
		} catch (error) {
			await save("error.json", {
				name: error instanceof Error ? error.name : "Error",
				message: error instanceof Error ? error.message : String(error),
			});
			process.exitCode = 1;
		} finally {
			clearTimeout(deadline);
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
			try {
				try {
					if (threadStarted) {
						const responseMessage = await foldTrialChunks(
							uiChunks,
							responseSeed,
						);
						if (!paused)
							await persistArchitectTrialResponse({
								target: threadTarget,
								threadId,
								streamId,
								expectedProjectId: project.id,
								responseMessage,
								paused,
							});
						await save(
							"conversation.json",
							trialConversationWithResponse(userMessages, responseMessage),
						);
					}
				} finally {
					if (!completed && !paused) meter.markRunFailed();
					await meter.flush();
					if (!completed && !paused) {
						const app = await loadApp(claim.proposedAppId);
						if (app) {
							const settled = await settleAndRelease(
								claim.proposedAppId,
								runId,
								claim.holderNonce,
								{ mode: "build" },
							);
							if (settled.outcome === "owned" && settled.settled)
								await failApp(
									claim.proposedAppId,
									runId,
									claim.holderNonce,
									"internal",
								);
						} else
							await failAndRefundDesignSessionRun(
								claim.designSessionId,
								runId,
								claim.holderNonce,
								"trial-stopped",
							);
					}
					const db = await getAppDb();
					await save("events.json", events);
					await save(
						"recorded.json",
						await readDesignSession(claim.designSessionId),
					);
					await save(
						"plan.json",
						await db
							.selectFrom("authoring_plan_revisions")
							.selectAll()
							.where("session_id", "=", claim.designSessionId)
							.orderBy("revision")
							.execute(),
					);
					await save("result.json", {
						app: await loadApp(claim.proposedAppId),
						thread: await loadThread(threadTarget, threadId, actor.id),
						selectedSources: await loadThreadSelectedSources(
							threadTarget,
							threadId,
						),
						usage: meter.snapshot(),
						requests,
						conservativeTrialUsd: ledger.estimatedSpentUsd - startingSpend,
					});
				}
			} finally {
				await closeTransport?.();
			}
		}
	});
}
main()
	.catch((error) => {
		console.error(error);
		process.exitCode = 1;
	})
	.finally(closeCaseStoreDatabase);
