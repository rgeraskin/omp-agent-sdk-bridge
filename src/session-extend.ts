// Brings Claude Code's session file up to OMP's history without regenerating what
// Claude Code already wrote. Rebuilding from OMP's messages alone can't reproduce
// the records CC adds on its own (resume placeholders, environment/date/output-style
// attachments), so a rebuilt request diverged right after the system prompt and the
// whole conversation had to be written to the prompt cache again.

import { randomUUID } from "crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources";
import { getSessionPath, normalizeProjectPath, openSession, serializeRecord, type Session } from "cc-session-io";
import { getEnvValue } from "./child-env.js";
import { convertPiMessages } from "./convert.js";

export function sessionPath(sessionId: string, cwd: string): string {
	return getSessionPath(sessionId, normalizeProjectPath(cwd), getEnvValue(process.env, "CLAUDE_CONFIG_DIR"));
}

function writeMirror(path: string, data: string, flag: "w" | "wx"): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data, { encoding: "utf-8", mode: 0o600, flag });
}

/** cc-session-io's save() has no mode option for a newly imported session. */
export function writeNewMirror(session: Session): void {
	const records = session.records;
	if (records.length > 0) writeMirror(session.jsonlPath, records.map(serializeRecord).join("\n") + "\n", "wx");
}

export function sessionFileBytes(sessionId: string, cwd: string): number | undefined {
	try {
		const path = sessionPath(sessionId, cwd);
		const stat = statSync(path);
		if (!stat.isFile()) throw new Error("Claude mirror path is not a regular file");
		// A stat can succeed for a regular file the SDK can't open (ACLs, mode bits).
		closeSync(openSync(path, "r"));
		return stat.size;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

/** Whether Claude Code's session file already holds the transcript entry `uuid`. */
export function sessionFileHasEntry(sessionId: string, cwd: string, uuid: string): boolean {
	try {
		return entryEnd(readFileSync(sessionPath(sessionId, cwd)), uuid) !== undefined;
	} catch {
		return false;
	}
}

/** The byte offset past the complete line that holds the transcript entry `uuid`. */
function entryEnd(data: Buffer, uuid: string): number | undefined {
	for (let at = data.indexOf(uuid); at >= 0; at = data.indexOf(uuid, at + 1)) {
		const lineEnd = data.indexOf(0x0a, at);
		if (lineEnd < 0) return undefined;
		try {
			if (JSON.parse(data.toString("utf-8", data.lastIndexOf(0x0a, at) + 1, lineEnd)).uuid === uuid) return lineEnd + 1;
		} catch { /* not a record */ }
	}
	return undefined;
}

/** A tool round of a running query, in OMP's messages and in Claude Code's records. */
export interface ToolRound {
	/** OMP messages through the assistant message whose tool calls the round answered. */
	cursor: number;
	toolUseIds: readonly string[];
	/** OMP messages through the round's results. Unset when a steer came with them. */
	end?: number;
}

/**
 * The newest of `rounds` whose tool_use records Claude Code has written, with the
 * byte offset just past the last of them. Searches complete lines from `from` (a
 * line boundary). Claude Code can write a round's records after the round's results
 * already reached the bridge, so this is only answered when rolling back, not at
 * the round itself.
 */
export function latestRoundOnDisk(data: Buffer, from: number, rounds: readonly ToolRound[]): { round: ToolRound; bytes: number } | undefined {
	const lineEnds = new Map<string, number>();
	let start = from;
	let lineEnd = data.indexOf(0x0a, start);
	// Complete lines only: Claude Code may be mid-write.
	while (lineEnd >= 0) {
		const line = data.subarray(start, lineEnd);
		if (line.includes('"tool_use"')) {
			for (const id of toolUseIdsIn(line.toString("utf-8"))) lineEnds.set(id, lineEnd + 1);
		}
		start = lineEnd + 1;
		lineEnd = data.indexOf(0x0a, start);
	}
	for (let i = rounds.length - 1; i >= 0; i--) {
		const ends = rounds[i].toolUseIds.map((id) => lineEnds.get(id));
		if (ends.length > 0 && ends.every((end) => end !== undefined)) return { round: rounds[i], bytes: Math.max(...ends) };
	}
	return undefined;
}

/**
 * The byte offset past the results of a tool round and the attachments Claude Code added
 * after them, searching from the end of the round's tool_use records. Stops before the
 * next reply or other user input, and leaves out bookkeeping after the last of them.
 * Undefined until every result is written.
 */
function roundResultsEnd(data: Buffer, from: number, toolUseIds: readonly string[]): number | undefined {
	const missing = new Set(toolUseIds);
	let start = from;
	let end = from;
	for (let lineEnd = data.indexOf(0x0a, start); lineEnd >= 0; lineEnd = data.indexOf(0x0a, start)) {
		let record: { type?: string; message?: { content?: unknown } };
		try { record = JSON.parse(data.toString("utf-8", start, lineEnd)); } catch { break; }
		if (record.type === "assistant") break;
		if (record.type === "user") {
			const content = record.message?.content;
			if (!Array.isArray(content) || !content.every((b) => b?.type === "tool_result" && missing.has(b.tool_use_id))) break;
			for (const b of content) missing.delete(b.tool_use_id);
		}
		start = lineEnd + 1;
		if (record.type === "user" || record.type === "attachment") end = start;
	}
	return missing.size === 0 ? end : undefined;
}

function toolUseIdsIn(line: string): string[] {
	try {
		const record = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
		const content = record.type === "assistant" ? record.message?.content : undefined;
		if (!Array.isArray(content)) return [];
		return content.filter((b) => b?.type === "tool_use" && typeof b.id === "string").map((b) => b.id as string);
	} catch {
		return [];
	}
}

export interface CleanState {
	sessionId: string;
	/** OMP messages the file mirrors. */
	cursor: number;
	/** OMP messages represented by cleanBytes; unlike cursor, this does not advance during a query. */
	cleanCursor?: number;
	/** Bytes of the file that mirror priors[0..cleanCursor) as CC wrote them. */
	cleanBytes?: number;
	/** Tool rounds of the running query after cleanCursor, oldest first. */
	toolRounds?: readonly ToolRound[];
	/** A query completed: the whole file is clean, through the final assistant message after `cursor`. */
	completed?: boolean;
	needsRebuild?: boolean;
	/** An aborted CC process may still be writing to the old file. */
	forceRotate?: boolean;
}

export interface Extended {
	sessionId: string;
	cleanBytes: number | undefined;
	keptRecords: number;
	totalRecords: number;
	convertedMessages: number;
}

/**
 * After a completed query the file is extended in place. After an aborted or
 * failed one, CC's records are kept verbatim through the newest tool round it has
 * written, or else through the bytes measured when the query started (into a fresh
 * id when an orphan writer may still be flushing), and OMP's later messages are
 * converted after them. Undefined when there is no clean prefix to keep; the
 * caller then rebuilds from OMP's history.
 */
export function extendCleanSession<M extends { role?: string }>(
	state: CleanState,
	priorMessages: readonly M[],
	cwd: string,
	importTail: (session: Session, messages: M[], answeredResults?: M[]) => void,
): Extended | undefined {
	let tail = priorMessages.slice(state.cursor);
	let targetId = state.sessionId;
	if (state.completed && !state.needsRebuild) {
		// CC already wrote the final assistant message that follows `cursor`.
		if (tail[0]?.role === "assistant") tail = tail.slice(1);
	// A first query starts with no clean bytes: only a tool round gives it something to keep,
	// and without one writeRecords finds no line.
	} else if (state.cleanBytes !== undefined) {
		const cleanCursor = state.cleanCursor;
		if (cleanCursor === undefined || !Number.isSafeInteger(cleanCursor) || cleanCursor < 0 || cleanCursor > priorMessages.length) return undefined;
		const file = readFileSync(sessionPath(state.sessionId, cwd));
		// Keeping CC's records for the query's tool rounds keeps the requests it sent
		// for them: converting those rounds from OMP's messages diverged from what was
		// sent, and past the API's 20-block cache lookback nothing after the system
		// prompt was read.
		const rounds = (state.toolRounds ?? []).filter((r) => r.cursor > cleanCursor && r.cursor <= priorMessages.length && priorMessages[r.cursor - 1]?.role === "assistant");
		const latest = latestRoundOnDisk(file, state.cleanBytes, rounds);
		tail = priorMessages.slice(latest?.round.cursor ?? cleanCursor);
		targetId = state.forceRotate ? randomUUID() : state.sessionId;
		if (!writeRecords(file.subarray(0, latest?.bytes ?? state.cleanBytes), targetId, cwd, state.forceRotate ? "wx" : "w")) return undefined;
	} else {
		return undefined;
	}
	return appendTail(targetId, tail, cwd, importTail);
}

/**
 * Start another conversation from this one: copy Claude Code's records under a new id and
 * convert only OMP's messages after them. The source file is only read, so its query may
 * still be running. `finalUuid` is the entry of the final assistant message at `cursor`,
 * when OMP's history has it. Undefined when there are no records to keep; the caller then
 * rebuilds from OMP's history.
 */
export function branchSession<M extends { role?: string }>(
	state: CleanState & { finalUuid?: string },
	priorMessages: readonly M[],
	cwd: string,
	importTail: (session: Session, messages: M[], answeredResults?: M[]) => void,
): Extended | undefined {
	const { cleanBytes, cleanCursor } = state;
	const file = readFileSync(sessionPath(state.sessionId, cwd));
	let bytes = state.finalUuid === undefined ? undefined : entryEnd(file, state.finalUuid);
	let cursor = state.cursor + 1;
	if (bytes === undefined) {
		if (cleanBytes === undefined || cleanCursor === undefined || cleanCursor > priorMessages.length) return undefined;
		const rounds = (state.toolRounds ?? []).filter((r) => r.cursor > cleanCursor && r.cursor <= priorMessages.length);
		const latest = latestRoundOnDisk(file, cleanBytes, rounds);
		bytes = latest?.bytes ?? cleanBytes;
		cursor = latest?.round.cursor ?? cleanCursor;
		// A stopped query's results on disk can be the bridge's own "Operation aborted".
		if (!state.needsRebuild && latest?.round.end !== undefined && latest.round.end <= priorMessages.length) {
			const resultsEnd = roundResultsEnd(file, bytes, latest.round.toolUseIds);
			if (resultsEnd !== undefined) {
				bytes = resultsEnd;
				cursor = latest.round.end;
			}
		}
	}
	const targetId = randomUUID();
	try {
		// The copy runs none of the source's calls. Claude Code writes call-started ahead of its queued
		// records, so the next reply's one can sit anywhere in these bytes, and a resume of the
		// copy would report that call as interrupted.
		if (!writeRecords(file.subarray(0, bytes), targetId, cwd, "wx", "call-started")) return undefined;
		return appendTail(targetId, priorMessages.slice(cursor), cwd, importTail);
	} catch (error) {
		rmSync(sessionPath(targetId, cwd), { force: true });
		throw error;
	}
}

/** Write the complete lines of `bytes`, except records of type `omit`, as `targetId`'s session file. False when there are none. */
function writeRecords(bytes: Buffer, targetId: string, cwd: string, flag: "w" | "wx", omit?: string): boolean {
	const end = bytes.lastIndexOf(0x0a);
	if (end < 0) return false;
	const lines = bytes.subarray(0, end).toString("utf-8").split("\n").filter(Boolean).flatMap((line) => {
		const record = JSON.parse(line) as Record<string, unknown>;
		if (omit !== undefined && record.type === omit) return [];
		if ("sessionId" in record) record.sessionId = targetId;
		return [JSON.stringify(record)];
	});
	writeMirror(sessionPath(targetId, cwd), lines.join("\n") + "\n", flag);
	return true;
}

/** Convert OMP's messages after the records already in `targetId`'s file. */
function appendTail<M extends { role?: string }>(
	targetId: string,
	tail: M[],
	cwd: string,
	importTail: (session: Session, messages: M[], answeredResults?: M[]) => void,
): Extended {
	const session = openSession({ sessionId: targetId, projectPath: cwd, claudeDir: getEnvValue(process.env, "CLAUDE_CONFIG_DIR") });
	const keptRecords = session.records.length;
	// A clean point taken at a tool round ends on Claude Code's tool_use records. Collect
	// every toolResult before the next assistant turn (even across interleaved steers),
	// since importMessages would drop results whose tool_use lives in the kept CC records.
	const nextAssistant = tail.findIndex((m) => m.role === "assistant");
	const roundSlice = nextAssistant < 0 ? tail : tail.slice(0, nextAssistant);
	const results = roundSlice.filter((m) => m.role === "toolResult");
	const rest = [
		...roundSlice.filter((m) => m.role !== "toolResult"),
		...(nextAssistant < 0 ? [] : tail.slice(nextAssistant)),
	];
	if (results.length > 0) {
		const [message] = convertPiMessages(results as never[]).anthropicMessages;
		const blocks = Array.isArray(message?.content) ? message.content : [];
		session.addToolResults(blocks.flatMap((b) => b.type === "tool_result" ? [{ toolUseId: b.tool_use_id, content: b.content, isError: b.is_error }] : []));
	}
	importTail(session, rest, results);
	session.save();
	return { sessionId: targetId, cleanBytes: sessionFileBytes(targetId, cwd), keptRecords, totalRecords: session.records.length, convertedMessages: tail.length };
}

/** Claude Code reads these as a command or as records of its own, not as a prompt that still needs a reply. */
const NOT_A_PROMPT = /^\s*\/|^\[Request interrupted by user(?: for tool use)?\]$|^<(?:bash-(?:input|stdout|stderr)|command-(?:name|message)|local-command-(?:stdout|stderr|caveat))>/;

/** Text that Claude Code writes for an empty reply. It drops such a reply when it loads the file. */
const NO_TEXT = new Set(["", "(no content)", "[Empty text removed]"]);

/**
 * Write the next prompt into a transcript that ends in user input or a tool result. Sent over stdin, it
 * would come after a "No response requested." that Claude Code adds itself to close such a transcript.
 * Returns false, with the file unchanged, when the prompt has to go over stdin.
 */
export function appendOpenPrompt(sessionId: string, cwd: string, prompt: ContentBlockParam[], prior: Parameters<typeof convertPiMessages>[0][number] | undefined): boolean {
	// Ordinary follow-ups have a visible answer. Don't parse the transcript again.
	if (prior?.role === "assistant" && prior.content.some((block) => block.type === "toolCall" ||
		(block.type === "text" && !NO_TEXT.has(block.text.trim())))) return false;
	if (prompt.some((block) => block.type === "text" && NOT_A_PROMPT.test(block.text))) return false;
	const session = openSession({ sessionId, projectPath: cwd, claudeDir: getEnvValue(process.env, "CLAUDE_CONFIG_DIR") });
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const { type, message } = messages[i];
		if (type === "assistant") {
			if (message.content.some((block) => block.type === "tool_use" ||
				(block.type === "text" && !NO_TEXT.has(block.text.trim())))) return false;
			continue;
		}
		const leafUuid = session.addUserMessage(prompt as Parameters<Session["addUserMessage"]>[0]);
		// An older checkpoint on another branch would hide the prompt.
		session.dangerousAppendRecord({ type: "last-prompt", lastPrompt: "", leafUuid, sessionId });
		// A failed write may have touched the transcript. Never resend blindly on stdin.
		session.save();
		return true;
	}
	return false;
}
