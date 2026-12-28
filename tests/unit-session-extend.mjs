import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { branchSession, extendCleanSession, latestRoundOnDisk, sessionFileBytes, sessionPath } from "../src/session-extend.ts";
import { verifyWrittenSession } from "../src/session-verify.ts";
import { convertPiMessages } from "../src/convert.ts";

// A throwaway Claude config dir; sessionPath reads CLAUDE_CONFIG_DIR at call time.
const ccDir = mkdtempSync(join(tmpdir(), "ocb-cc-"));
process.env.CLAUDE_CONFIG_DIR = ccDir;
test.after(() => rmSync(ccDir, { recursive: true, force: true }));

const cwd = ccDir;
const sid = "11111111-2222-4333-8444-555555555555";
const base = { sessionId: sid, cwd, isSidechain: false, userType: "external", version: "2.1.308" };
// What CC writes for one exchange, including an attachment OMP's history doesn't have.
const ccRecords = [
	{ ...base, type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-11-06T10:00:00.000Z", message: { role: "user", content: "first question" } },
	{ ...base, type: "attachment", uuid: "a1", parentUuid: "u1", timestamp: "2026-11-06T10:00:00.001Z", attachment: { type: "date", content: "CC-ONLY ATTACHMENT" } },
	{ ...base, type: "assistant", uuid: "r1", parentUuid: "a1", timestamp: "2026-11-06T10:00:01.000Z", message: { role: "assistant", id: "msg_1", type: "message", model: "claude-haiku-5-5", content: [{ type: "text", text: "first answer" }], stop_reason: "end_turn" } },
];
const ccText = ccRecords.map((r) => JSON.stringify(r)).join("\n") + "\n";
const omp = (role, text) => ({ role, text });
const history = [omp("user", "first question"), omp("assistant", "first answer"), omp("user", "second question")];
// Stand-in for the bridge's converter: one user record per OMP message.
const importTail = (session, msgs) => { for (const m of msgs) if (m.role === "user") session.addUserMessage(m.text); else session.addAssistantMessage([{ type: "text", text: m.text || "(empty)" }]); };

function writeCc(extra = "") {
	const path = sessionPath(sid, cwd);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, ccText + extra);
	return path;
}

test("after a completed query, CC's own records stay byte-for-byte and OMP's new messages follow", () => {
	const path = writeCc();
	const result = extendCleanSession({ sessionId: sid, cursor: 1, completed: true }, history, cwd, importTail);
	const text = readFileSync(path, "utf-8");
	assert.equal(result.sessionId, sid);
	assert.ok(text.startsWith(ccText), "CC's records are untouched");
	assert.ok(text.includes("second question"));
	assert.ok(!text.slice(ccText.length).includes("first answer"), "the final assistant CC already wrote is not added twice");
	const appended = JSON.parse(text.slice(ccText.length).split("\n")[0]);
	assert.equal(appended.parentUuid, "r1", "the new message chains from CC's last record");
	assert.equal(result.cleanBytes, sessionFileBytes(sid, cwd));
});

test("after an abort, the bytes measured at the turn's start are kept in a fresh session", () => {
	const oldPath = writeCc(JSON.stringify({ type: "user", sessionId: sid, uuid: "late", message: { role: "user", content: "[Request interrupted by user]" } }) + "\n");
	const state = { sessionId: sid, cursor: 2, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true, forceRotate: true };
	const umask = process.platform === "win32" ? undefined : process.umask(0o022);
	const oldMode = statSync(oldPath).mode;
	let result;
	try {
		result = extendCleanSession(state, [...history, omp("assistant", "")], cwd, importTail);
	} finally {
		if (umask !== undefined) process.umask(umask);
	}
	assert.notEqual(result.sessionId, sid, "an orphan writer may still flush to the old id");
	const path = sessionPath(result.sessionId, cwd);
	if (umask !== undefined) {
		assert.equal(statSync(path).mode & 0o777, 0o600, "rotated mirrors are private even under umask 022");
		assert.equal(statSync(oldPath).mode, oldMode, "do not change the original transcript's permissions");
	}
	const text = readFileSync(path, "utf-8");
	assert.ok(text.includes("CC-ONLY ATTACHMENT"));
	assert.ok(text.includes("second question"));
	assert.ok(!text.includes("[Request interrupted by user]"), "records after the turn start are dropped");
	assert.ok(!text.includes(`"sessionId":"${sid}"`), "copied records carry the new id");
	assert.equal(result.keptRecords, ccRecords.length);
});

test("a failed query without rotation keeps the prefix under the same id", () => {
	writeCc("garbage line from a half-written record");
	const result = extendCleanSession({ sessionId: sid, cursor: 2, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true }, history, cwd, importTail);
	assert.equal(result.sessionId, sid);
	assert.ok(!readFileSync(sessionPath(sid, cwd), "utf-8").includes("garbage"));
});

test("without a clean prefix (history rewritten) the caller rebuilds from OMP", () => {
	writeCc();
	assert.equal(extendCleanSession({ sessionId: sid, cursor: 2, needsRebuild: true }, history, cwd, importTail), undefined);
	assert.equal(extendCleanSession({ sessionId: sid, cursor: 2, cleanBytes: 0, needsRebuild: true }, history, cwd, importTail), undefined);
});

for (const forceRotate of [false, true]) {
	test(`recovery after ${forceRotate ? "abort" : "error"} replays from the snapshot cursor after tool results advance the live cursor`, () => {
		writeCc("incomplete record after the snapshot");
		const messages = [
			{ role: "user", content: "first question" },
			{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
			{ role: "user", content: "current question" },
			{ role: "assistant", content: [{ type: "toolCall", id: "call:current", name: "read", arguments: { path: "current.txt" } }] },
			{ role: "toolResult", toolCallId: "call:current", content: [{ type: "text", text: "current tool result" }], isError: false },
			{ role: "assistant", content: [{ type: "text", text: "partial current answer" }] },
		];
		const result = extendCleanSession({
			sessionId: sid, cursor: 5, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true, forceRotate,
		}, messages, cwd, (session, tail) => session.importMessages(convertPiMessages(tail).anthropicMessages));
		assert.equal(result.convertedMessages, 4);
		assert.equal(result.keptRecords, ccRecords.length);
		const records = readFileSync(sessionPath(result.sessionId, cwd), "utf-8").trim().split("\n").map(JSON.parse);
		assert.deepEqual(records.slice(ccRecords.length).map(({ message: { role, content } }) => ({ role, content })), [
			{ role: "user", content: "current question" },
			{ role: "assistant", content: [{ type: "tool_use", id: "call_current", name: "Read", input: { path: "current.txt" } }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_current", content: "current tool result" }] },
			{ role: "assistant", content: [{ type: "text", text: "partial current answer" }] },
		]);
	});
}

test("snapshot bytes without a valid associated cursor require a full rebuild", () => {
	const path = writeCc();
	for (const cleanCursor of [undefined, -1, 1.5, history.length + 1, NaN]) {
		assert.equal(extendCleanSession({
			sessionId: sid, cursor: 2, cleanCursor, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true,
		}, history, cwd, importTail), undefined);
		assert.equal(readFileSync(path, "utf-8"), ccText);
	}
});

// One tool round of a running query as CC writes it: a record per content block,
// parallel tool calls in separate records, then records of its own.
const roundRecords = [
	{ ...base, type: "user", uuid: "u2", parentUuid: "r1", message: { role: "user", content: "current question" } },
	{ ...base, type: "assistant", uuid: "t1", parentUuid: "u2", message: { role: "assistant", id: "msg_2", content: [{ type: "text", text: "reading both" }] } },
	{ ...base, type: "assistant", uuid: "t2", parentUuid: "t1", message: { role: "assistant", id: "msg_2", content: [{ type: "tool_use", id: "toolu_a", name: "Read", input: {} }] } },
	{ ...base, type: "assistant", uuid: "t3", parentUuid: "t2", message: { role: "assistant", id: "msg_2", content: [{ type: "tool_use", id: "toolu_b", name: "Read", input: {} }] } },
	{ ...base, type: "attachment", uuid: "a2", parentUuid: "t3", attachment: { type: "date", content: "AFTER THE TOOL CALLS" } },
];
const roundText = roundRecords.map((r) => JSON.stringify(r)).join("\n") + "\n";
const throughToolUses = Buffer.byteLength(ccText + roundRecords.slice(0, 4).map((r) => JSON.stringify(r)).join("\n") + "\n");

test("a rollback keeps CC's records through the newest tool round it has written, ignoring half-written lines", () => {
	const data = Buffer.from(ccText + roundText + '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_c"');
	const from = Buffer.byteLength(ccText);
	const round = { cursor: 4, toolUseIds: ["toolu_a", "toolu_b"] };
	const unwritten = { cursor: 6, toolUseIds: ["toolu_c"] };
	assert.deepEqual(latestRoundOnDisk(data, from, [round, unwritten]), { round, bytes: throughToolUses }, "toolu_c is only in a half-written line");
	assert.equal(latestRoundOnDisk(data, throughToolUses, [round]), undefined, "records before `from` are not searched");
	assert.equal(latestRoundOnDisk(data, data.length + 1000, [round]), undefined);
});

test("after an abort at a tool round, CC's records for the round are kept and OMP's results answer them", () => {
	// The rollback keeps a started call: unlike a side request's copy, it follows the run that made it.
	const started = { type: "call-started", sessionId: sid, toolUseId: "toolu_a" };
	writeCc(lines([...roundRecords.slice(0, 3), started, ...roundRecords.slice(3)]) + JSON.stringify({ type: "user", sessionId: sid, uuid: "late", message: { role: "user", content: "[Request interrupted by user]" } }) + "\n");
	const messages = [
		{ role: "user", content: "first question" },
		{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
		{ role: "user", content: "current question" },
		{ role: "assistant", content: [{ type: "text", text: "reading both" }, { type: "toolCall", id: "toolu_a", name: "read", arguments: {} }, { type: "toolCall", id: "toolu_b", name: "read", arguments: {} }] },
		{ role: "toolResult", toolCallId: "toolu_a", content: [{ type: "text", text: "result a" }], isError: false },
		{ role: "toolResult", toolCallId: "toolu_b", content: [{ type: "text", text: "aborted" }], isError: true },
		{ role: "assistant", content: [] },
	];
	const result = extendCleanSession({
		sessionId: sid, cursor: 6, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true, forceRotate: true,
		toolRounds: [{ cursor: 4, toolUseIds: ["toolu_a", "toolu_b"] }, { cursor: 7, toolUseIds: ["toolu_unwritten"] }],
	}, messages, cwd, (session, tail) => session.importMessages(convertPiMessages(tail).anthropicMessages));
	assert.equal(result.keptRecords, ccRecords.length + 5);
	const records = readFileSync(sessionPath(result.sessionId, cwd), "utf-8").trim().split("\n").map(JSON.parse);
	assert.deepEqual(records.slice(0, result.keptRecords).map((r) => r.uuid ?? r.type),
		[...ccRecords, ...roundRecords.slice(0, 3), started, roundRecords[3]].map((r) => r.uuid ?? r.type));
	const [answer, ...rest] = records.slice(result.keptRecords);
	assert.equal(answer.parentUuid, "t3");
	assert.deepEqual(answer.message.content.map((b) => [b.tool_use_id, b.content, Boolean(b.is_error)]), [["toolu_a", "result a", false], ["toolu_b", "aborted", true]]);
	assert.deepEqual(rest, [], "an empty reply adds no record");
	assert.ok(!records.some((r) => r.uuid === "a2" || r.uuid === "late"), "records after the clean point are dropped");
});

test("extendCleanSession keeps all parallel toolResults when a steer is interleaved between them", () => {
	writeCc(roundText);
	const messages = [
		{ role: "user", content: "first question" },
		{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
		{ role: "user", content: "current question" },
		{ role: "assistant", content: [{ type: "text", text: "reading both" }, { type: "toolCall", id: "toolu_a", name: "read", arguments: {} }, { type: "toolCall", id: "toolu_b", name: "read", arguments: {} }] },
		{ role: "toolResult", toolCallId: "toolu_a", content: [{ type: "text", text: "result a" }], isError: false },
		{ role: "user", content: "interleaved steer" },
		{ role: "toolResult", toolCallId: "toolu_b", content: [{ type: "text", text: "result b" }], isError: false },
		{ role: "assistant", content: [{ type: "text", text: "after steer" }] },
	];
	let capturedAnswered = [];
	const result = extendCleanSession({
		sessionId: sid, cursor: 7, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), needsRebuild: true, forceRotate: true,
		toolRounds: [{ cursor: 4, toolUseIds: ["toolu_a", "toolu_b"] }],
	}, messages, cwd, (session, tail, answered = []) => {
		capturedAnswered = answered;
		session.importMessages(convertPiMessages(tail).anthropicMessages);
	});
	assert.equal(capturedAnswered.length, 2);
	const records = readFileSync(sessionPath(result.sessionId, cwd), "utf-8").trim().split("\n").map(JSON.parse);
	const [answer, steerRec, replyRec] = records.slice(result.keptRecords);
	assert.deepEqual(
		answer.message.content.map((b) => [b.tool_use_id, b.content]),
		[["toolu_a", "result a"], ["toolu_b", "result b"]],
		"both tool results answer the kept tool_use records without dropping toolu_b as an orphan",
	);
	assert.equal(steerRec.message.role, "user");
	assert.equal(steerRec.message.content, "interleaved steer");
	assert.equal(replyRec.message.role, "assistant");
});

const roundMessages = [
	{ role: "user", content: "first question" },
	{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
	{ role: "user", content: "current question" },
	{ role: "assistant", content: [{ type: "text", text: "reading both" }, { type: "toolCall", id: "toolu_a", name: "read", arguments: {} }, { type: "toolCall", id: "toolu_b", name: "read", arguments: {} }] },
	{ role: "toolResult", toolCallId: "toolu_a", content: [{ type: "text", text: "result a" }], isError: false },
	{ role: "toolResult", toolCallId: "toolu_b", content: [{ type: "text", text: "result b" }], isError: false },
];
const resultRecords = [
	{ ...base, type: "user", uuid: "s1", parentUuid: "a2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "result a" }] } },
	{ ...base, type: "user", uuid: "s2", parentUuid: "s1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: "result b" }] } },
	{ ...base, type: "attachment", uuid: "a3", parentUuid: "s2", attachment: { type: "total_tokens_reminder", text: "AFTER THE RESULTS" } },
];
const lines = (records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
const importMessages = (session, tail) => session.importMessages(convertPiMessages(tail).anthropicMessages);
const running = { sessionId: sid, cursor: 6, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText), toolRounds: [{ cursor: 4, end: 6, toolUseIds: ["toolu_a", "toolu_b"] }] };
const branchRecords = (result) => {
	const text = readFileSync(sessionPath(result.sessionId, cwd), "utf-8");
	assert.ok(!text.includes(sid), "copied records carry the new id");
	return text.trim().split("\n").map(JSON.parse);
};

test("a branch of a completed session copies CC's records through the final answer and leaves the source untouched", () => {
	const later = lines(roundRecords.slice(0, 1));
	const path = writeCc(later);
	const messages = [...roundMessages.slice(0, 2)];
	const result = branchSession({ sessionId: sid, cursor: 1, finalUuid: "r1" }, messages, cwd, importMessages);
	assert.notEqual(result.sessionId, sid);
	assert.equal(readFileSync(path, "utf-8"), ccText + later);
	assert.deepEqual(branchRecords(result).map((r) => r.uuid), ["u1", "a1", "r1"], "the final answer CC wrote is not converted again");
	assert.equal(result.convertedMessages, 0);
});

test("a final answer CC is still writing comes from OMP", () => {
	const path = sessionPath(sid, cwd);
	writeFileSync(path, ccText.trimEnd());
	const clean = Buffer.byteLength(lines(ccRecords.slice(0, 2)));
	const result = branchSession({ sessionId: sid, cursor: 1, cleanCursor: 1, cleanBytes: clean, finalUuid: "r1" }, roundMessages.slice(0, 2), cwd, importMessages);
	const records = branchRecords(result);
	assert.deepEqual(records.slice(0, 2).map((r) => r.uuid), ["u1", "a1"]);
	assert.deepEqual(records.slice(2).map((r) => r.message.content), [[{ type: "text", text: "first answer" }]]);
});

test("a branch that fails to convert leaves no copy behind", () => {
	const dir = dirname(writeCc());
	const before = readdirSync(dir).sort();
	assert.throws(() => branchSession({ sessionId: sid, cursor: 2, cleanCursor: 2, cleanBytes: Buffer.byteLength(ccText) }, roundMessages, cwd,
		() => { throw new Error("convert"); }), /convert/);
	assert.deepEqual(readdirSync(dir).sort(), before);
});

test("a branch of a running query keeps CC's results of the newest round and what CC added after them", () => {
	const started = JSON.stringify({ type: "call-started", sessionId: sid, toolUseId: "toolu_next" }) + "\n";
	const reply = started + JSON.stringify({ ...base, type: "assistant", uuid: "next", parentUuid: "a3", message: { role: "assistant", id: "msg_3", content: [{ type: "text", text: "half" }] } });
	const later = { ...base, type: "attachment", uuid: "a4", parentUuid: "next", attachment: { type: "date", content: "AFTER THE REPLY" } };
	const source = roundText + lines(resultRecords) + reply + "\n" + lines([later]);
	const path = writeCc(source);
	const result = branchSession(running, [...roundMessages, { role: "assistant", content: [{ type: "text", text: "half an ans" }] }], cwd, importMessages);
	assert.equal(readFileSync(path, "utf-8"), ccText + source);
	const records = branchRecords(result);
	const kept = [...ccRecords, ...roundRecords, ...resultRecords].map((r) => r.uuid);
	assert.deepEqual(records.slice(0, kept.length).map((r) => r.uuid), kept, "the running reply CC already wrote, and its started calls, stay out");
	const rest = records.slice(kept.length);
	assert.equal(rest.length, 1);
	assert.equal(rest[0].parentUuid, "a3");
	assert.deepEqual(rest[0].message.content, [{ type: "text", text: "half an ans" }], "OMP's streamed text follows");
});

// Claude Code writes call-started at once and queues other records, so the next
// reply's one can precede this round's results and the attachments after them.
test("a branch leaves out a started call of the next reply wherever CC wrote it", () => {
	const started = { type: "call-started", sessionId: sid, toolUseId: "toolu_next" };
	for (const [name, source] of [
		["before the round's records", [started, ...roundRecords, ...resultRecords]],
		["before the first result", [...roundRecords, started, ...resultRecords]],
		["between the results", [...roundRecords, resultRecords[0], started, ...resultRecords.slice(1)]],
		["before the attachments after them", [...roundRecords, ...resultRecords.slice(0, 2), started, resultRecords[2]]],
	]) {
		writeCc(lines(source));
		const records = branchRecords(branchSession(running, roundMessages, cwd, importMessages));
		assert.deepEqual(records.map((r) => r.uuid ?? r.type), [...ccRecords, ...roundRecords, ...resultRecords].map((r) => r.uuid), `started ${name}`);
	}
});

test("a branch converts the newest round's results when CC has not written them all or a steer came with them", () => {
	for (const [state, extra] of [
		[running, lines(resultRecords.slice(0, 1))],
		[{ ...running, toolRounds: [{ cursor: 4, toolUseIds: ["toolu_a", "toolu_b"] }] }, lines(resultRecords)],
	]) {
		writeCc(roundText + extra);
		const records = branchRecords(branchSession(state, roundMessages, cwd, importMessages));
		const kept = [...ccRecords, ...roundRecords.slice(0, 4)];
		assert.deepEqual(records.slice(0, kept.length).map((r) => r.uuid), kept.map((r) => r.uuid));
		const rest = records.slice(kept.length);
		assert.equal(rest.length, 1);
		assert.deepEqual(rest[0].message.content.map((b) => b.tool_use_id), ["toolu_a", "toolu_b"]);
	}
});

test("a branch of a stopped query takes the results from OMP, not the ones the stop left in CC's records", () => {
	const aborted = resultRecords.slice(0, 2).map((r) => ({ ...r, message: { ...r.message, content: [{ ...r.message.content[0], content: "Operation aborted" }] } }));
	writeCc(roundText + lines(aborted) + JSON.stringify({ ...base, type: "user", uuid: "late", message: { role: "user", content: "[Request interrupted by user]" } }) + "\n");
	const records = branchRecords(branchSession({ ...running, needsRebuild: true }, roundMessages, cwd, importMessages));
	assert.equal(records.at(-2).uuid, "t3");
	assert.deepEqual(records.at(-1).message.content.map((b) => b.content), ["result a", "result b"]);
});

test("a branch stops before user input CC wrote after the results", () => {
	writeCc(roundText + lines(resultRecords.slice(0, 2)) + JSON.stringify({ ...base, type: "user", uuid: "late", message: { role: "user", content: "a steer" } }) + "\n");
	assert.equal(branchRecords(branchSession(running, roundMessages, cwd, importMessages)).at(-1).uuid, "s2");
});

test("a fresh session branches from its first tool round, and not before one", () => {
	const text = lines(roundRecords.slice(0, 4)) + lines(resultRecords);
	const path = sessionPath(sid, cwd);
	writeFileSync(path, text);
	const fresh = { sessionId: sid, cursor: 4, cleanCursor: 0, cleanBytes: 0 };
	const messages = roundMessages.slice(2);
	assert.equal(branchSession(fresh, messages, cwd, importMessages), undefined);
	const result = branchSession({ ...fresh, toolRounds: [{ cursor: 2, end: 4, toolUseIds: ["toolu_a", "toolu_b"] }] }, messages, cwd, importMessages);
	assert.deepEqual(branchRecords(result).map((r) => r.uuid), ["u2", "t1", "t2", "t3", "s1", "s2", "a3"]);
	assert.equal(branchSession({ ...fresh, cleanBytes: undefined, cleanCursor: undefined }, messages, cwd, importMessages), undefined, "a rewritten history has no clean prefix");
});

test("verifyWrittenSession skips metadata records without sessionId and handles 0-record files", () => {
	const file = join(ccDir, "verify-meta.jsonl");
	writeFileSync(file, [
		JSON.stringify({ type: "file-history-snapshot", messageId: "m0" }),
		JSON.stringify({ type: "user", sessionId: sid, uuid: "u1", message: { role: "user", content: "hi" } }),
		JSON.stringify({ type: "summary", summary: "done" }),
	].join("\n") + "\n");
	assert.deepEqual(verifyWrittenSession(file, sid, 3), []);

	const emptyFile = join(ccDir, "verify-empty.jsonl");
	writeFileSync(emptyFile, "");
	assert.deepEqual(verifyWrittenSession(emptyFile, sid, 0), []);
});
