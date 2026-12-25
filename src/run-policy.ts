// Two jobs in one Pi extension.
// 1. Soft deadline (every run except print/json mode): an untimed bash command that is still running after PI_SOFTJOB_DEADLINE_S
//   seconds (default 900) is moved to the background. The tool call returns "still running"; the job keeps running with no time cap;
//   when it ends, Pi sends the model a stand-alone notice (starting a turn if Pi is idle). A command with a model-set timeout keeps
//   Pi's normal hard kill.
// 2. pi-run rules (PI_RUN_POLICY=1): enforces the rules of unattended jobs started by pi-run, so they hold even when the model ignores its brief.
//   PI_RUN_WRITE_ROOTS  colon-separated directories that write and edit may touch (unset: no limit)
//   PI_RUN_NO_GIT=1     block git commands
//   PI_RUN_BASH_TIMEOUT default bash timeout in seconds when the model gives none (default 900)
import { tmpdir, constants as osConstants } from "node:os";
import { readFileSync, mkdirSync, createWriteStream } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { resolve, sep } from "node:path";
import * as pipkg from "@earendil-works/pi-coding-agent";
import type { BashOperations, ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL/i;
const GIT_COMMAND = /(^|[\s;&|(`])git(\s|$)/;
// A detached process outlives the job and its timeout, so no one owns it. A lone "&" counts; "&&", "2>&1" and "&>" do not.
const DETACH = /(^|[\s;&|(`])(nohup|setsid|disown)(\s|$)|(^|[^&>|])&(?=\s|$|;)/;
// Heredoc bodies and quoted strings are data (Python's "a & b", "R & D" in text), so the detach check skips them,
// unless a nested shell or eval could run that data as commands.
const NESTED_SHELL = /(^|[\s;&|(`])((ba|z|da)?sh|eval|source|\.)(\s|$)/;
function shellCode(command: string): string {
	if (NESTED_SHELL.test(command)) return command.replace(/['"]/g, " ");
	return command
		.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, "<<heredoc")
		.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
}

// ---- Soft-deadline jobs. Each session generation owns its jobs; one set of process handlers serves every extension instance. ----
// A generation is born at session_start and retired at session_shutdown. A job's kill and its notice reach only the generation that started it.
type Job = { pgid: number; killed: boolean; closed: boolean; timer?: NodeJS.Timeout };
type Gen = { live: boolean; jobs: Set<Job> };
const gens = new Set<Gen>(); // live generations: the process-exit sweep reaches their jobs
let jobCount = 0;
function killGroup(pgid: number, sig: NodeJS.Signals = "SIGTERM") {
	try { process.kill(-pgid, sig); } catch { /* gone */ }
}
// The one way to stop a job. Disarming the deadline here means a job told to stop can no longer be reported as moved to the background,
// and a second stop does not signal again. The child may take time to exit; the exit path settles the call.
function stop(job: Job) {
	if (job.killed) return;
	job.killed = true;
	clearTimeout(job.timer);
	killGroup(job.pgid, "SIGKILL");
}
// Retire first, then signal: an exit that the kill causes finds a dead generation and sends no notice. A second shutdown does nothing.
function retire(gen: Gen | undefined) {
	if (!gen?.live) return;
	gen.live = false;
	gens.delete(gen);
	const doomed = [...gen.jobs];
	gen.jobs.clear();
	for (const job of doomed) stop(job);
}
function killAll() {
	for (const gen of gens) for (const job of gen.jobs) stop(job);
}
let handlersInstalled = false;
function installExitHandlers() {
	if (handlersInstalled) return;
	handlersInstalled = true;
	process.on("exit", killAll);
	for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		const onSignal = () => {
			killAll();
			// Pi has its own handler and shuts down in order. If no other handler exists, ours must not swallow the signal.
			if (process.listenerCount(sig) === 1) { process.off(sig, onSignal); process.kill(process.pid, sig); }
		};
		process.on(sig, onSignal);
	}
}
// CPU seconds used so far by every process of the job's group (ps prints [dd-][hh:]mm:ss[.ff]).
function cpuTime(pgid: number): string {
	try {
		const rows = execFileSync("ps", ["-axo", "pgid=,time="], { encoding: "utf8" }).split("\n");
		let total = 0;
		for (const row of rows) {
			const [g, t] = row.trim().split(/\s+/);
			if (Number(g) !== pgid || !t) continue;
			const [days, clock] = t.includes("-") ? t.split("-") as [string, string] : ["0", t];
			total += clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86400;
		}
		return `${Math.round(total * 10) / 10}s`;
	} catch { return "unknown"; }
}
function tailLines(file: string, count: number, maxChars: number): string {
	let text = "";
	try { text = readFileSync(file, "utf8"); } catch { /* no log */ }
	return text.split("\n").slice(-count - 1).join("\n").trim().slice(-maxChars);
}

// Operations for the bash tool: same as Pi's local shell, plus stdin from /dev/null, its own process group, a log file and the soft deadline.
// A new live session generation. installRunPolicy retires it at session_shutdown; tests that drive
// softOperations directly own the generation they make.
export function makeGeneration(): Gen {
	const gen: Gen = { live: true, jobs: new Set() };
	gens.add(gen);
	return gen;
}
// Bound to one session generation: its jobs belong to it, and its notices go out only while it is live.
export function softOperations(pi: ExtensionAPI, deadlineMs: number, gen: Gen): BashOperations {
	const stock = pipkg.createLocalBashOperations();
	return {
		exec(command, cwd, opts) {
			const { onData, signal, timeout, env } = opts;
			const shell = pipkg.getShellConfig() as { shell: string; args: string[]; commandTransport?: string };
			// A model-set timeout, or a shell that takes the command another way, keeps Pi's own runner.
			if (timeout !== undefined || (shell.commandTransport ?? "argv") !== "argv") return stock.exec(command, cwd, opts);
			if (signal?.aborted) return Promise.reject(new Error("aborted"));
			if (!gen.live) return Promise.reject(new Error("the session that owns this tool has ended"));
			const dir = `${process.env.TMPDIR || tmpdir()}/pi-softjob`;
			const log = `${dir}/${process.pid}-${++jobCount}.log`;
			let logStream: ReturnType<typeof createWriteStream> | undefined;
			// A full temp folder makes the log stream error. Without a handler that error is uncaught and ends Pi;
			// once the log is dead, keep the command running and deliver its output to the agent, and say so honestly.
			let logDead = false;
			try { mkdirSync(dir, { recursive: true }); } catch { /* the log stream reports it */ }
			let child: ReturnType<typeof spawn>;
			try {
				logStream = createWriteStream(log);
				logStream.on("error", () => { logDead = true; });
				child = spawn(shell.shell, [...shell.args, command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
			} catch (err) {
				logStream?.end();
				return Promise.reject(err);
			}
			// A spawn that failed has no pid and may have no pipes: nothing to register, signal or time. Its error arrives on the next tick; close the log once and fail the call.
			if (child.pid === undefined) {
				let failed = false;
				return new Promise((_done, fail) => child.on("error", (err) => {
					if (failed) return;
					failed = true;
					child.stdout?.destroy(); child.stderr?.destroy(); logStream!.end();
					fail(err);
				}));
			}
			const job: Job = { pgid: child.pid, killed: false, closed: false };
			gen.jobs.add(job);
			installExitHandlers();
			const startedAt = Date.now();
			let background = false;
			const feed = (data: Buffer) => { if (!logDead) logStream!.write(data); if (!background) onData(data); };
			child.stdout?.on("data", feed);
			child.stderr?.on("data", feed);
			const onAbort = () => stop(job); // Esc before the deadline kills the whole group
			signal?.addEventListener("abort", onAbort, { once: true });
			// The one cleanup. Every path calls it; the first caller wins and the rest do nothing.
			const close = () => {
				if (job.closed) return false;
				job.closed = true;
				clearTimeout(job.timer);
				gen.jobs.delete(job);
				child.stdout?.destroy(); child.stderr?.destroy();
				if (!logDead) logStream!.end();
				signal?.removeEventListener("abort", onAbort);
				return true;
			};

			return new Promise((done, fail) => {
				// After "exit" wait briefly for the pipes to drain; a background grandchild holding them must not hang the call.
				child.once("exit", (code, sig) => {
					clearTimeout(job.timer);
					setTimeout(() => {
						if (!close()) return;
						const exitCode = code ?? 128 + (sig ? osConstants.signals[sig] ?? 0 : 0);
						if (background) return notify(code, sig);
						if (signal?.aborted) return fail(new Error("aborted"));
						done({ exitCode });
					}, 150);
				});
				// An error on a started child does not end the job: it stays in the kill and sweep set, and the exit path settles it.
				child.on("error", () => {});

				// At the deadline the call returns, with the output so far (already in Pi's accumulator) and a note.
				job.timer = setTimeout(() => {
					background = true;
					signal?.removeEventListener("abort", onAbort);
					const secs = Math.round(deadlineMs / 1000);
					onData(Buffer.from(
						`\n\n[Still running after ${secs}s. It was not stopped and has no time limit. Output so far is above. CPU time used: ${cpuTime(job.pgid)}. ` +
						`${logDead ? "Log unavailable, the temp folder could not be written." : `Full log: ${log}.`} To stop it: kill -TERM -${job.pgid}. ` +
						`Pi will send you a message when it ends, so do not poll or sleep waiting for it; carry on with other work or end your turn.]`));
					done({ exitCode: 0 });
				}, deadlineMs);
			});

			// The job ended after the deadline: a notice that makes sense with no earlier context. Only the generation that started the job hears it.
			function notify(code: number | null, sig: NodeJS.Signals | null) {
				if (!gen.live) return;
				const secs = Math.round((Date.now() - startedAt) / 1000);
				const how = sig ? `killed by signal ${sig}` : `exit code ${code}`;
				const content =
					`Background job finished (it ran past Pi's ${Math.round(deadlineMs / 1000)}s deadline and was moved to the background).\n` +
					`Command: ${command.length > 300 ? command.slice(0, 300) + "..." : command}\nWorking directory: ${cwd}\n` +
					`Result: ${how}, ran ${secs}s. ${logDead ? "Log unavailable, the temp folder could not be written." : `Full log: ${log}\nLast lines of output:\n${tailLines(log, 20, 2000) || "(no output)"}`}`;
				try {
					pi.sendMessage({ customType: "softjob", content, display: true, details: { command, cwd, log, code, signal: sig } },
						{ deliverAs: "steer", triggerTurn: true });
				} catch { /* Pi is shutting down or the session was replaced: nobody to tell. */ }
			}
		},
	};
}

/** The soft deadline for long bash commands, and the rules of unattended pi-run jobs (PI_RUN_POLICY=1). */
export function installRunPolicy(pi: ExtensionAPI): void {
	// Windows keeps stock bash: the job control below (process groups, ps) is Unix-only, and Pi kills trees with taskkill there.
	if (process.platform === "win32") return;
	const { createBashToolDefinition } = pipkg;
	if (typeof createBashToolDefinition !== "function" || typeof pipkg.createLocalBashOperations !== "function" || typeof pipkg.getShellConfig !== "function")
		throw new Error("this Pi does not expose its bash tool to extensions");
	if (process.env.PI_RUN_POLICY !== "1") {
		let current: Gen | undefined; // this instance's live generation
		// Print and json modes keep stock bash: Pi exits when the agent stops there and would kill the job.
		pi.on("session_start", (_event, ctx) => {
			const mode = (ctx as { mode?: string }).mode;
			if (mode !== "tui" && mode !== "rpc") return;
			const deadlineMs = Number(process.env.PI_SOFTJOB_DEADLINE_S ?? 900) * 1000;
			current = makeGeneration();
			pi.registerTool(createBashToolDefinition(process.cwd(), { operations: softOperations(pi, deadlineMs, current) }));
		});
		pi.on("session_shutdown", () => { retire(current); current = undefined; });
		return;
	}
	const roots = (process.env.PI_RUN_WRITE_ROOTS ?? "").split(":").filter(Boolean).map((root) => resolve(root));
	const noGit = process.env.PI_RUN_NO_GIT === "1";
	const bashTimeout = Number(process.env.PI_RUN_BASH_TIMEOUT ?? 900);

	// Commands never see secret-named variables, so they cannot print or leak them.
	const bash = createBashToolDefinition(process.cwd(), {
		spawnHook: ({ command, cwd, env }) => ({
			command,
			cwd,
			env: Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name))),
		}),
	});
	pi.registerTool(bash);

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "bash") {
			const input = event.input as { command: string; timeout?: number };
			if (noGit && GIT_COMMAND.test(input.command)) {
				return { block: true, reason: "This job's policy forbids git commands." };
			}
			if (DETACH.test(shellCode(input.command))) {
				return { block: true, reason: "This job's policy forbids background or detached processes. Run the command in the foreground and pass a larger bash timeout (seconds) if it is long." };
			}
			input.timeout ??= bashTimeout;
			return;
		}
		if ((event.toolName === "write" || event.toolName === "edit") && roots.length) {
			const target = resolve(ctx.cwd, (event.input as { path: string }).path);
			if (!roots.some((root) => target === root || target.startsWith(root + sep))) {
				return { block: true, reason: `This job may only write under: ${roots.join(", ")}. Blocked path: ${target}` };
			}
		}
	});
}
