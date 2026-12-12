import { VERSION, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installCompaction } from "./src/compaction";
import { validCutAt } from "./src/budget";
import { notify } from "./src/notify";
import type { LlamaContinuation } from "./src/llama-continuation";
import { cleanupLegacyFiles } from "./src/legacy-cleanup";
import { installFooter } from "./src/footer";
import { installConfigCheck } from "./src/config-check";
import { ServerCapacity } from "./src/server-capacity";
import { installRunPolicy } from "./src/run-policy";

export type { CompactionOptions } from "./src/compaction";
export { installCompaction } from "./src/compaction";
export { inspectIncident, readableIncident } from "./src/diagnostic-replay.js";

/** Pi 1.2 added the run's custom message to before_agent_start so preflight can count it. */
export const PI_FLOOR = "1.2.0";
/** Whether a Pi version is at or above the floor. A version that does not parse is taken as supported. */
export function piSupported(version: string): boolean {
	const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number), floor = PI_FLOOR.split(".").map(Number);
	if (!parts) return true;
	for (let i = 0; i < 3; i++) if (parts[i] !== floor[i]) return parts[i]! > floor[i]!;
	return true;
}

export default async function (pi: ExtensionAPI) {
	const settings = readSettings(join(getAgentDir(), "pi-tuck.json"));
	// Long bash commands move to the background at a soft deadline. Installed first, so it works whatever Pi's version and compaction do.
	let runPolicyError: string | undefined;
	if (settings.softJobs !== false) {
		try { installRunPolicy(pi); } catch (error) { runPolicyError = `pi-tuck: the long-command soft deadline is unavailable: ${String(error)}`; }
	}
	// On an older Pi pi-tuck stays off, so Pi's own compaction runs, and says so once.
	if (!piSupported(VERSION)) {
		let told = false;
		pi.on("session_start", (_event, ctx) => {
			if (told) return;
			told = true;
			try { ctx.ui.notify(`pi-tuck needs Pi ${PI_FLOOR} or later (this is Pi ${VERSION}); it is off, and Pi's own compaction runs.`, "warning"); } catch { /* ended */ }
		});
		return;
	}
	// The server's verified window: planning, the footer, /tuck and every stream (Pi's reply clamp, the continuation) read the model through it.
	const capacity = new ServerCapacity({ agentDir: getAgentDir(), appendEntry: (type, data) => pi.appendEntry(type, data) });
	const handle = await installCompaction(pi, { cutAt: settings.cutAt, cacheSensitiveModels: settings.cacheSensitiveModels, continuationModel: settings.llamaContinuation?.model, capacity });
	if (settings.footer !== false) installFooter(capacity.api(pi), ctx => handle.cutPoint(ctx), settings.showCost === true);
	installConfigCheck(pi, { agentDir: getAgentDir(), ask: settings.modelCheck !== false });
	// Cold-cache cut: Chat Completions providers without a built-in base (models.json servers) stream through this wrapper. It changes a
	// request only on a server whose streams show llama-server timings; every other request passes through unchanged.
	let coldError: string | undefined;
	try {
		const [{ getApiProvider, registerApiProvider }, { coldCutStream }] = await Promise.all([
			import("@earendil-works/pi-ai/compat"), import("./src/cold-cut"),
		]);
		const base = getApiProvider("openai-completions");
		if (!base) throw new Error("Pi's Chat Completions provider is unavailable");
		const cold = coldCutStream(base.streamSimple, handle.coldArm, handle.coldMark);
		registerApiProvider({ api: "openai-completions", stream: base.stream, streamSimple: ((model, context, options) => cold(capacity.model(model), context, options)) as typeof cold }, "pi-tuck");
	} catch (error) {
		coldError = `pi-tuck: cold-cache trims unavailable: ${String(error)}`;
	}
	const continuation = settings.llamaContinuation;
	let continuationError: string | undefined;
	if (continuation) {
		try {
			const [{ getApiProvider }, { llamaContinuationStream }] = await Promise.all([
				import("@earendil-works/pi-ai/compat"), import("./src/llama-continuation"),
			]);
			// The registered provider, so the continuation's first request can still take a cold-cache cut.
			const native = getApiProvider("openai-completions")?.streamSimple;
			if (!native) throw new Error("Pi's Chat Completions provider is unavailable");
			pi.registerProvider(continuation.model.split("/")[0]!, {
				api: "openai-completions",
				// A verified Ollama window bypasses the continuation: one request with the clamp and the max_tokens cap.
				streamSimple: capacity.stream(llamaContinuationStream(continuation, native), native),
			});
		} catch (error) {
			continuationError = `pi-tuck: native continuation unavailable: ${String(error)}`;
		}
	}
	let said = false;
	pi.on("session_start", async (_event, ctx) => {
		await cleanupLegacyFiles(ctx);
		if (handle.state?.(ctx).kind === "standingDown") return;
		if (continuationError) notify(ctx, continuationError, "warning");
		if (coldError) notify(ctx, coldError, "warning");
		if (runPolicyError) notify(ctx, runPolicyError, "warning");
		if (settings.error && !said) {
			said = notify(ctx, `pi-tuck: ${settings.error}`, "warning");
		}
	});
}

type Settings = { cutAt?: number; cacheSensitiveModels?: string[]; llamaContinuation?: LlamaContinuation; footer?: boolean; showCost?: boolean; softJobs?: boolean; modelCheck?: boolean; error?: string };
const modelRef = (value: unknown) => typeof value === "string" && /^[^/]+\/.+/.test(value);
function readSettings(path: string): Settings {
	let text: string;
	try { text = readFileSync(path, "utf8"); } catch { return {}; }
	const cutAtHint = `${path} should be a JSON object like {"cutAt": 0.8}, with cutAt a number above 0 and at most 1`;
	try {
		const value = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const settings: Settings = {};
			const warnings: string[] = [];
			if (value.cutAt === undefined || validCutAt(value.cutAt)) settings.cutAt = value.cutAt;
			else warnings.push(`${cutAtHint}; using the default cut point.`);
			const models = value.cacheSensitiveModels;
			if (Array.isArray(models) && models.every(modelRef)) settings.cacheSensitiveModels = models;
			else if (models !== undefined) warnings.push(`${path} cacheSensitiveModels must be an array of provider/model identifiers; ignoring that setting.`);
			const c = value.llamaContinuation;
			if (c && modelRef(c.model) && Number.isSafeInteger(c.extraTokens) && c.extraTokens > 0 &&
				Number.isSafeInteger(c.deadlineMs) && c.deadlineMs > 0 && c.deadlineMs <= 2_147_483_647) settings.llamaContinuation = c;
			else if (c !== undefined) warnings.push(`${path} llamaContinuation requires a provider/model identifier in model, a positive safe integer extraTokens, and an integer deadlineMs from 1 to 2147483647; native continuation is off.`);
			if (typeof value.footer === "boolean") settings.footer = value.footer;
			else if (value.footer !== undefined) warnings.push(`${path} footer must be true or false; showing pi-tuck's footer.`);
			if (typeof value.showCost === "boolean") settings.showCost = value.showCost;
			else if (value.showCost !== undefined) warnings.push(`${path} showCost must be true or false; the cost stays hidden.`);
			if (typeof value.softJobs === "boolean") settings.softJobs = value.softJobs;
			else if (value.softJobs !== undefined) warnings.push(`${path} softJobs must be true or false; the soft deadline stays on.`);
			if (typeof value.modelCheck === "boolean") settings.modelCheck = value.modelCheck;
			else if (value.modelCheck !== undefined) warnings.push(`${path} modelCheck must be true or false; the models.json questions stay on.`);
			if (warnings.length) settings.error = warnings.join(" ");
			return settings;
		}
	} catch { /* reported below */ }
	return { error: `${cutAtHint}; using the defaults.` };
}
