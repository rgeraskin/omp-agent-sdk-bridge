// Offline SDK-boundary checks: real bridge registration, routing and stream consumption.
// The SDK query boundary is replaced so these never contact Anthropic or spend usage.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import { getSessionPath, normalizeProjectPath } from "cc-session-io";
import { mock, spyOn } from "bun:test";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const agentDir = process.env.OCB_CONTRACT_DIR;
if (!agentDir) throw new Error("Run through tests/run-contract.mjs");
process.env.PI_CODING_AGENT_DIR = join(agentDir, "bridge");
process.env.CLAUDE_CONFIG_DIR = join(agentDir, "bridge", "cc");
const debugPath = join(agentDir, "bridge", "fixture-debug.log");
process.env.CLAUDE_BRIDGE_DEBUG = "1";
process.env.CLAUDE_BRIDGE_DEBUG_PATH = debugPath;
delete process.env.CLAUDE_BRIDGE_CLI_DEBUG;
delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
let messages = [];
let accountInfo = {};
let eagerPrompt = false;
function openPrompt({ resume, cwd }) {
	const path = getSessionPath(resume, normalizeProjectPath(cwd), process.env.CLAUDE_CONFIG_DIR);
	const records = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const last = records.findLast(({ type }) => type === "user" || type === "assistant");
	assert.equal(last.type, "user");
	const checkpoint = records.findLast(({ type }) => type === "last-prompt");
	assert.equal(checkpoint.leafUuid, last.uuid, "Claude Code resumes at the prompt, not at an older checkpoint");
	return last.message.content;
}
const queries = [];
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
	createSdkMcpServer,
	query({ options, prompt }) {
		options.stderr?.("fixture-private-stderr");
		const closed = Promise.withResolvers();
		const input = typeof prompt === "string" ? undefined : prompt[Symbol.asyncIterator]();
		const batch = typeof messages === "function" ? messages(closed.promise, input) : messages;
		const profile = accountInfo;
		const call = { options, closed: false, delivered: [], input: prompt, settings: [], interrupted: Promise.withResolvers(), interrupts: 0 };
		const pull = async () => {
			// A prompt written into the transcript never comes over stdin.
			if (options.env?.CLAUDE_CODE_RESUME_INTERRUPTED_TURN === "1") call.input = openPrompt(options);
			else if (input) call.input = (await input.next()).value?.message.content;
		};
		call.pulled = eagerPrompt ? pull() : undefined;
		queries.push(call);
		return {
			async *[Symbol.asyncIterator]() {
				await (call.pulled ?? pull());
				for await (const message of batch) {
					if (call.closed) return;
					call.delivered.push(message.type);
					yield message;
				}
			},
			accountInfo: async () => profile,
			applyFlagSettings: async settings => { call.settings.push(settings); },
			interrupt: async () => { call.interrupts++; call.interrupted.resolve(); },
			close() { call.closed = true; closed.resolve(); },
		};
	},
}));
const { default: extension, __test } = await import("../src/index.ts");
const { AuthStorage, streamSimple } = await import("@oh-my-pi/pi-ai");
const AIError = await import("@oh-my-pi/pi-ai/error");
const { capsSchemaRetries, runsBtwReads: btwReads } = (await import("../src/omp-version.ts")).ompFeatures((await import("@oh-my-pi/pi-utils")).VERSION);
const { ModelRegistry } = await import("@oh-my-pi/pi-coding-agent/config/model-registry");
const { bindPreparedExtensions } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/loader");
const auth = await AuthStorage.create(join(agentDir, "bridge", "agent.db"));
const registry = new ModelRegistry(auth, join(agentDir, "bridge", "models.yml"));
const source = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const prepared = [{ path: source, resolvedPath: source, factory: extension, error: null }];
const bind = () => bindPreparedExtensions(prepared, join(agentDir, "bridge"));
function applyExtensionProviders({ extensions, runtime, errors }) {
	assert.deepEqual(errors, []);
	// OMP clears registrations for the loaded paths before replaying each load's queue.
	registry.clearSourceRegistrations(extensions.map(({ path }) => path));
	for (const { name, config, sourceId } of runtime.pendingProviderRegistrations) {
		registry.registerProvider(name, config, sourceId);
	}
}
const parent = await bind();
applyExtensionProviders(parent);
const providerFor = (binding) => binding.runtime.pendingProviderRegistrations.find(({ name }) => name === "claude-bridge").config;
const registered = providerFor(parent);
const model = registry.find("claude-bridge", "claude-haiku-5-5");
assert.ok(model, "parent can find its Claude model before subagent setup");
{
	const { clampProviderContextImages } = await import("@oh-my-pi/pi-coding-agent/session/provider-image-budget");
	const opus = registry.find("claude-bridge", "claude-opus-5-5");
	const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
	const prompt = { role: "user", content: [image], timestamp: 1 };
	const screenshots = Array.from({ length: 5 }, (_, i) => ({
		role: "toolResult", toolCallId: `read-${i}`, toolName: "read", content: [image], isError: false, timestamp: i + 2,
	}));
	const history = { messages: [prompt, ...screenshots] };
	assert.equal(clampProviderContextImages(history, opus).messages[0], prompt,
		"a sixth image must not evict the original prompt image and invalidate the open query");
}
const success = (text) => ({ type: "result", subtype: "success", result: text, usage: { input_tokens: 1, output_tokens: 1 } });
const assistant = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const overage = { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", isUsingOverage: true } };
const context = {
	systemPrompt: ["<project-context>offline regression</project-context>"],
	tools: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }],
	messages: [{ role: "user", content: "test", timestamp: 1 }],
};
const summaryContext = { ...context, tools: [], systemPrompt: ["Summarize the input."] };
// A finished exchange before the current prompt. Consecutive user messages are
// one prompt, so earlier history needs an answer to be written to the mirror.
const answeredHistory = (question) => [
	{ role: "user", content: question, timestamp: 1 },
	{ role: "assistant", api: "anthropic-messages", provider: "claude-bridge", model: model.id, stopReason: "stop", timestamp: 1,
		content: [{ type: "text", text: `answer to ${question}` }],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
];
async function run(batch, ctx = context, options = {}, provider = registered) {
	messages = batch;
	const result = await provider.streamSimple(model, ctx, options).result();
	// Let the query finalizer finish before reusing the top-level context.
	await new Promise(setImmediate);
	return result;
}
async function expectRegisteredAnswer(label, selectedModel) {
	const apiKey = await registry.getApiKey(selectedModel);
	assert.ok(apiKey, `${label} can resolve the bridge credential`);
	messages = [success(label)];
	const answer = await streamSimple(selectedModel, summaryContext, { apiKey, sessionId: label }).result();
	assert.equal(answer.content[0]?.text, label);
}

// Bind both children while the parent registration is still active, before any
// session_start. This exercises the reported overlap without racing a timer.
const children = await Promise.all([bind(), bind()]);
for (const [i, child] of children.entries()) {
	applyExtensionProviders(child);
	const label = `subagent ${i + 1}`;
	const selectedModel = registry.find(model.provider, model.id);
	assert.ok(selectedModel, `${label} can find the shared Claude model`);
	await expectRegisteredAnswer(label, selectedModel);
}
await expectRegisteredAnswer("parent", model);
console.log("ok   overlapping subagent loads preserve Claude provider access for both children and parent");

for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
	const selected = registry.find("claude-bridge", id);
	assert.ok(selected, `missing ${id} with an offline catalog`);
	assert.equal(selected.contextWindow, 977_000);
	assert.equal(selected.maxTokens, 128_000);
	assert.deepEqual(selected.input, ["text", "image"]);
	assert.deepEqual(selected.thinking.efforts, ["low", "medium", "high", "xhigh", "max"]);
	assert.equal(selected.thinking.requiresEffort, true);
	assert.ok(selected.cost.input > 0 && selected.cost.output > 0 && selected.cost.cacheRead > 0 && selected.cost.cacheWrite > 0);
	for (const [ctx, opts, effort, display] of [
		[context, { reasoning: "xhigh" }, "xhigh", "summarized"],
		[context, { reasoning: "off" }, "low", "omitted"],
		[summaryContext, { forceReasoningOff: true }, "low", "omitted"],
		[summaryContext, { disableReasoning: true }, "low", "omitted"],
	]) {
		messages = [success("5.6 reply")];
		const answer = await registered.streamSimple(selected, ctx, { ...opts, sessionId: `launch-${id}` }).result();
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		const { options } = queries.at(-1);
		assert.equal(options.model, id);
		assert.equal(options.strictMcpConfig, true);
		assert.equal(options.effort, effort);
		assert.deepEqual(options.thinking, { type: "adaptive", display });
	}
}
console.log("ok   offline 5.6 models route conversations and utility calls with mandatory adaptive thinking");
{
	const legacy = registry.find("claude-bridge", "claude-opus-4-5");
	messages = [success("budget reply")];
	const answer = await registered.streamSimple(legacy, context, { sessionId: "opus-45", reasoning: "high" }).result();
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	assert.equal(queries.at(-1).options.effort, "high");
	assert.equal(queries.at(-1).options.thinking, undefined, "Opus 4.5 rejects adaptive thinking");
}
{
	process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = "1";
	try {
		const limited = providerFor(await bind());
		for (const id of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-4-7", "claude-opus-4-6"]) {
			const entries = limited.models.filter(m => m.id.startsWith(id));
			assert.deepEqual(entries.map(m => [m.id, m.contextWindow]), [[id, 177_000]]);
		}
	} finally {
		delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
	}
}

const fallback = await run([assistant("ONE ANSWER"), success("ONE ANSWER")]);
assert.equal(fallback.content.map((block) => block.text ?? "").join(""), "ONE ANSWER");
console.log("ok   completed assistant + result fallback emits the answer once");
{
	const event = (ev) => ({ type: "stream_event", event: ev });
	const text = (id, value) => ({ type: "assistant", message: { id, content: [{ type: "text", text: value }] } });
	const start = event({ type: "message_start", message: { id: "msg_original" } });
	const openText = (index) => event({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
	const delta = (index, value) => event({ type: "content_block_delta", index, delta: { type: "text_delta", text: value } });
	const close = (index) => event({ type: "content_block_stop", index });
	const end = event({ type: "message_stop" });
	const stop = (reason) => event({ type: "message_delta", delta: { stop_reason: reason } });
	const collect = async (batch) => {
		messages = batch;
		const stream = registered.streamSimple(model, context, { sessionId: "stream-reconciliation" });
		let emitted = "";
		for await (const ev of stream) if (ev.type === "text_delta") emitted += ev.delta;
		const result = await stream.result();
		return { result, emitted, final: result.content.filter((b) => b.type === "text").map((b) => b.text).join("") };
	};
	const ordinary = await collect([start, openText(0), delta(0, "one"), text("msg_original", "one"), close(0),
		openText(1), delta(1, " two"), text("msg_original", " two"), close(1), stop("end_turn"), end, success("one two")]);
	assert.equal(ordinary.emitted, "one two");
	assert.equal(ordinary.final, "one two");
	const cut = [start, openText(0), delta(0, "old"), close(0), end];
	for (const frames of [[], [text("msg_replacement", "old plus new")]]) {
		const extended = await collect([...cut, ...frames, success("old plus new")]);
		assert.equal(extended.result.stopReason, "stop");
		assert.equal(extended.emitted, "old plus new");
		assert.equal(extended.final, "old plus new");
	}
	const conflicting = await collect([...cut, text("msg_replacement", "different answer"), success("different answer")]);
	assert.equal(conflicting.emitted, "old");
	assert.equal(conflicting.result.stopReason, "error");
	assert.match(conflicting.result.errorMessage, /replaced a cut-off reply/);
	const fallbackTool = toolRequest("replacement");
	fallbackTool.message.id = "msg_replacement";
	const replacedWithTools = await collect([...cut, fallbackTool]);
	assert.equal(replacedWithTools.result.stopReason, "error");
	assert.match(replacedWithTools.result.errorMessage, /unframed tool batch/);
	assert.ok(!replacedWithTools.result.content.some((b) => b.type === "toolCall"));
	const terminalToolCap = await collect([start, event({ type: "content_block_start", index: 0, content_block: {
		type: "tool_use", id: "truncated", name: "mcp__custom-tools__read", input: {},
	} }), end, { ...success(""), stop_reason: "max_tokens" }]);
	assert.equal(terminalToolCap.result.stopReason, "length");
	assert.ok(!terminalToolCap.result.content.some((b) => b.type === "toolCall"));
	const length = await collect([start, openText(0), delta(0, "truncated"), close(0), stop("model_context_window_exceeded"), end, success("truncated")]);
	assert.equal(length.result.stopReason, "length");
	for (const ctx of [context, summaryContext]) {
		assert.equal((await run([{ ...success("terminal cap"), stop_reason: "max_tokens" }], ctx)).stopReason, "length");
	}
}
console.log("ok   SDK block interleaving, replacement replies, and truncation preserve the stream contract");

{
	const frame = event => ({ type: "stream_event", event });
	const start = (id, served = model.id) => frame({ type: "message_start", message: { id, model: served, usage: { input_tokens: 12 } } });
	const block = (index, content_block) => [
		frame({ type: "content_block_start", index, content_block }),
		frame({ type: "content_block_stop", index }),
	];
	const text = (index, value) => [
		frame({ type: "content_block_start", index, content_block: { type: "text", text: "" } }),
		frame({ type: "content_block_delta", index, delta: { type: "text_delta", text: value } }),
		frame({ type: "content_block_stop", index }),
	];
	const stop = stop_reason => [
		frame({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 8 } }),
		frame({ type: "message_stop" }),
	];
	const other = "claude-sonnet-5-6";
	const refused = [start("a"), ...text(0, "withdrawn"), ...block(1, toolRequest("declined").message.content[0]), ...stop("refusal")];
	const answer = [start("b", `${other}[1m]`), ...text(0, "replacement"), ...stop("end_turn"), success("replacement")];
	const retried = await run(async function* () {
		yield* refused;
		const declined = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], client =>
			client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
		assert.equal(declined.isError, true, "a declined call must not park the query");
		yield* answer;
	});
	assert.equal(retried.stopReason, "stop", retried.errorMessage);
	assert.deepEqual(retried.content, [{ type: "text", text: "replacement" }]);
	assert.equal(retried.upstreamModel, other);
	assert.equal(retried.usage.output, 16, "the refused attempt is still billed");

	const terminal = await run([...refused, { ...success("declined"), stop_reason: "refusal" }]);
	assert.equal(terminal.stopReason, "error");
	assert.ok(!terminal.content.some(b => b.type === "toolCall"));
	const charged = await run([...refused, overage, ...answer]);
	assert.match(charged.errorMessage, /Extra Usage/);

	const malformed = { ...assistant("malformed"), uuid: "dropped" };
	const reparsed = await run([malformed, { ...assistant("replacement"), uuid: "kept", supersedes: ["dropped"] }, success("replacement")]);
	assert.deepEqual(reparsed.content, retried.content, "a response Claude Code withdraws without a refusal is removed too");

	const handoff = { type: "fallback", from: { model: model.id }, to: { model: other } };
	const continued = await run([
		start("server"), ...text(0, "kept"), ...block(1, { type: "redacted_thinking", data: "discarded" }),
		...block(2, toolRequest("declined").message.content[0]), ...block(3, handoff),
		...block(4, toolRequest("accepted").message.content[0]), ...stop("tool_use"),
	]);
	assert.deepEqual(continued.content.map(b => b.id ?? b.text ?? b.type), ["kept", "fallback", "accepted"]);
	assert.equal(continued.upstreamModel, other);

	const textOnly = await run([
		start("chain"), ...text(0, "kept "), ...block(1, toolRequest("declined-1").message.content[0]), ...block(2, handoff),
		...block(3, { type: "redacted_thinking", data: "declined too" }), ...block(4, toolRequest("declined-2").message.content[0]),
		...block(5, { type: "fallback", from: { model: other }, to: { model: model.id } }),
		...text(6, "answer"), ...stop("end_turn"), success("kept answer"),
	]);
	assert.equal(textOnly.stopReason, "stop", "declined calls must not leave the turn waiting for tools");
	assert.deepEqual(textOnly.content.map(b => b.text ?? b.type), ["kept ", "fallback", "fallback", "answer"]);
	assert.equal(textOnly.upstreamModel, undefined, "the last fallback returned to the requested model");

	const late = await run([
		start("late"), ...text(0, "kept "), ...block(1, handoff), ...text(2, "answer"),
		{ type: "assistant", message: { id: "late", model: model.id, content: [{ type: "text", text: "answer" }] } },
		...stop("end_turn"), success("kept answer"),
	]);
	assert.equal(late.upstreamModel, other, "a completed message naming the first model does not undo the handoff");
}
console.log("ok   fallback keeps accepted tools and usage, retracts refused attempts and still stops on Extra Usage");

// One response as Claude Code 2.1.358 relays it. Each finished block also comes as a complete message
// just before its stop event, and a `fallback` block comes only that way; it names the declined
// calls and the thinking before them. Without a stop reason the connection broke in the last
// block: that one has no complete message, and an unfinished call has no stop event either.
let frameCount = 0;
function responseFrames(id, blocks, stopReason, supersedes) {
	const event = (value) => ({ type: "stream_event", event: value });
	const start = ({ type, ...block }) => type === "text" ? { type, text: "" } : type === "thinking" ? { type, thinking: "" }
		: type === "tool_use" ? { type, ...block, input: {} } : { type, ...block };
	const deltas = (block, cut) => block.type === "text" ? [{ type: "text_delta", text: block.text }]
		: block.type === "thinking" ? [{ type: "thinking_delta", thinking: block.thinking }, ...(cut ? [] : [{ type: "signature_delta", signature: block.signature }])]
		: block.type === "tool_use" ? [{ type: "input_json_delta", partial_json: JSON.stringify(block.input).slice(0, cut ? -6 : undefined) }] : [];
	const complete = (block, extra) => ({ type: "assistant", uuid: `frame-${frameCount++}`, message: { id, content: [block] }, ...extra });
	let declined = [];
	return [
		event({ type: "message_start", message: { id } }),
		...blocks.flatMap((block, index) => {
			if (block.type === "fallback") {
				const named = declined.some(({ message }) => message.content[0].type === "tool_use");
				const message = complete(block, named ? { supersedes: declined.map(({ uuid }) => uuid) } : {});
				declined = [];
				return [message];
			}
			const cut = !stopReason && index === blocks.length - 1;
			const frames = [event({ type: "content_block_start", index, content_block: start(block) }),
				...deltas(block, cut).map((delta) => event({ type: "content_block_delta", index, delta }))];
			if (!cut) {
				const message = complete(block, supersedes ? { supersedes } : {});
				if (block.type !== "text") declined.push(message);
				frames.push(message);
			}
			return cut && block.type === "tool_use" ? frames : [...frames, event({ type: "content_block_stop", index })];
		}),
		...(stopReason ? [event({ type: "message_delta", delta: { stop_reason: stopReason } })] : []),
		event({ type: "message_stop" }),
	];
}
const textBlock = (text) => ({ type: "text", text });
const signedBlock = (thinking) => ({ type: "thinking", thinking, signature: `sig ${thinking}` });
const callBlock = (id, input = {}, tool = "read") => ({ type: "tool_use", id, name: `mcp__custom-tools__${tool}`, input });
/** Claude Code's own message when the connection breaks after a finished call, before the stop reason. */
const connectionLost = { type: "assistant", uuid: "lost", error: "server_error", message: { id: "lost", model: "<synthetic>", stop_reason: "tool_use",
	content: [{ type: "text", text: "API Error: Connection lost mid-response. The response above may be incomplete." }] } };
const fallbackBlock = { type: "fallback", from: { model: "claude-haiku-5-5" }, to: { model: "claude-opus-4-8" } };
{
	// The bridge withdraws blocks it has already streamed when a reply is cut off, refused, handed
	// to another model or superseded. OMP rebuilds the reply from the streamed events, so it must
	// end up with the same content as the bridge, in its live preview and in the final message.
	const redacted = { type: "redacted_thinking", data: "b3BhcXVl" };
	const [one, two, partial] = ["One.", "Two.", "Partial"].map(textBlock);
	const idea = signedBlock("old idea");
	const retry = [...responseFrames("retry", [two], "end_turn"), success("Two.")];
	const final = (id, ...content) => ({ type: "assistant", uuid: `whole-${id}`, message: { id, content } });
	const isFallback = (frame) => frame.message?.content[0].type === "fallback";
	/** The `fallback` block as the Messages API streams it. */
	const streamed = (frame) => isFallback(frame) ? [{ type: "stream_event", event: { type: "content_block_start", index: 9, content_block: fallbackBlock } },
		{ type: "stream_event", event: { type: "content_block_stop", index: 9 } }] : [frame];
	const superseded = (frames) => frames.flatMap((frame) => frame.type === "assistant" ? [frame.uuid] : []);
	const bad = responseFrames("bad", [textBlock("Bad.")], "end_turn");
	const failed = { ...success(""), subtype: "error_during_execution", is_error: true, errors: ["stream closed before message_stop"] };
	/** Move the end of a call's arguments behind its complete message, so blocks are withdrawn between the two. */
	const splitArguments = (frames) => frames.flatMap((frame, i) => {
		const json = (f) => f?.event?.delta?.partial_json;
		const part = (f, ...range) => ({ ...f, event: { ...f.event, delta: { ...f.event.delta, partial_json: json(f).slice(...range) } } });
		return json(frame) ? [part(frame, 0, 5)] : json(frames[i - 1]) ? [frame, part(frames[i - 1], 5)] : [frame];
	});
	const shape = (content) => content.filter((b) => b.type !== "fallback" && b.type !== "redactedThinking")
		.map((b) => b.type === "toolCall" ? `call ${b.id}` : `${b.type} ${b.text ?? b.thinking}`);
	const apiKey = await registry.getApiKey(model);
	for (const [name, batch, expected, restarts] of [
		["cut off, retried", [...responseFrames("cut", [idea, partial]), ...responseFrames("retry", [signedBlock("new idea"), two], "end_turn"), success("Two.")],
			["text Partial", "thinking new idea", "text Two."], 1],
		["cut off after redacted thinking", [...responseFrames("cut", [redacted, partial]), ...retry], ["text Partial", "text Two."], 1],
		["cut off with nothing kept", [...responseFrames("cut", [idea, callBlock("cut", { path: "abcdef" })]), ...retry], ["text Two."], 1],
		["cut off, replaced whole", [...responseFrames("cut", [idea, partial]), final("whole", textBlock("Partial and full.")), success("Partial and full.")],
			["text Partial", "text  and full."], 1],
		["cut off, replaced by the result", [...responseFrames("cut", [idea, partial]), success("Partial and full.")], ["text Partial", "text  and full."], 1],
		["cut off in a call", [...responseFrames("cut", [one, callBlock("cut", { path: "abcdef" })]), ...retry], ["text One.", "text Two."], 1],
		["cut off in unsigned thinking", [...responseFrames("cut", [idea, one, signedBlock("unfinished")]), ...retry], ["text One.", "thinking unfinished", "text Two."], 1],
		["cut off twice", [...responseFrames("cut", [idea, one]), ...responseFrames("again", [idea, partial]), ...retry], ["text One.", "text Partial", "text Two."], 2],
		["cut off with nothing to withdraw", [...responseFrames("cut", [partial]), ...retry], ["text Partial", "text Two."], 0],
		["fallback before text", [...responseFrames("a", [idea, one, callBlock("declined"), fallbackBlock, two], "end_turn"), success("One.Two.")],
			["text One.", "text Two."], 1],
		["fallback before a call", [...responseFrames("a", [idea, redacted, one, callBlock("declined"), fallbackBlock, signedBlock("new idea"), callBlock("kept")], "tool_use")],
			["text One.", "thinking new idea", "call kept"], 1],
		["two fallbacks", [...responseFrames("a", [idea, one, { ...fallbackBlock, to: { model: "claude-opus-5" } }, callBlock("declined"), partial, { ...fallbackBlock, from: { model: "claude-opus-5" } }, two, callBlock("kept")], "tool_use")],
			["text One.", "text Partial", "text Two.", "call kept"], 2],
		["fallback before any output", [...responseFrames("a", [fallbackBlock, two, callBlock("kept")], "tool_use")], ["text Two.", "call kept"], 0],
		["fallback as a stream event", [...responseFrames("a", [idea, one, callBlock("declined"), fallbackBlock, two], "end_turn").flatMap(streamed), success("One.Two.")],
			["text One.", "text Two."], 1],
		["fallback in both forms", [...responseFrames("a", [idea, one, callBlock("declined"), fallbackBlock, two], "end_turn").flatMap((frame) => [...streamed(frame), ...(isFallback(frame) ? [frame] : [])]),
			success("One.Two.")], ["text One.", "text Two."], 1],
		["fallback in a whole reply", [final("a", idea, one, callBlock("declined"), fallbackBlock, two), success("One.Two.")], ["text One.", "text Two."], 1],
		["refused", [...responseFrames("a", [one, callBlock("declined")], "refusal"), { ...success("declined"), stop_reason: "refusal" }], ["text One."], 1],
		["refused after a reply, retried", [...responseFrames("z", [one], "max_tokens"), ...responseFrames("a", [partial, callBlock("declined")], "refusal"), ...retry],
			["text One.", "text Two."], 2],
		["refused before any output, retried", [...responseFrames("a", [], "refusal"), ...retry], ["text Two."], 0],
		["superseded", [...bad, ...responseFrames("b", [two], "end_turn", superseded(bad)), success("Two.")], ["text Two."], 1],
		["superseded while a call is open", [...bad, ...responseFrames("b", [callBlock("kept", { path: "a" })], "tool_use", superseded(bad))], ["call kept"], 1],
		["superseded between a call's arguments", [...bad, ...splitArguments(responseFrames("b", [callBlock("kept", { path: "abcdef" })], "tool_use", superseded(bad)))], ["call kept"], 1],
		["superseded call in the same reply", responseFrames("a", [callBlock("dropped"), callBlock("kept")], "tool_use")
			.map((frame, i, frames) => frame.message?.content[0].id === "kept" ? { ...frame, supersedes: superseded(frames).slice(0, 1) } : frame), ["call kept"], 1],
		["superseded after a complete call", [...bad, ...responseFrames("b", [callBlock("kept"), callBlock("kept too")], "tool_use")
			.map((frame) => frame.message?.content[0].id === "kept too" ? { ...frame, supersedes: superseded(bad) } : frame)], ["call kept", "call kept too"], 1],
		["superseded whole", [final("bad", textBlock("Bad.")), { ...final("b", two), supersedes: ["whole-bad"] }, success("Two.")], ["text Two."], 1],
		["failed after a complete call", [...responseFrames("a", [one, callBlock("dropped"), partial]), failed], ["text One.", "text Partial"], 1],
		["failed on an incomplete call", [...responseFrames("a", [one, callBlock("dropped"), callBlock("cut", { path: "abcdef" })]).slice(0, -1), ...responseFrames("a", [], "tool_use").slice(1)], ["text One."], 1],
		["fallback, then broken after a call", [...responseFrames("a", [one, callBlock("declined"), fallbackBlock, callBlock("kept"), partial]), connectionLost],
			["text One.", "call kept"], 2],
		["schema failure after a reply", [...responseFrames("z", [one], "max_tokens"), ...responseFrames("a", [partial], "schema_enforcement_failed"),
			{ ...success(""), stop_reason: "schema_enforcement_failed" }], ["text One."], 1],
	]) {
		const sessionId = `withdrawn-${name}`;
		messages = batch;
		const stream = registered.streamSimple(model, context, { sessionId, cwd: agentDir });
		let starts = 0;
		let sent = "";
		let json = [];
		for await (const e of stream) {
			if (e.type === "start") { starts++; sent = ""; json = []; }
			else if (e.type === "text_delta") sent += e.delta;
			else if (e.type === "toolcall_delta") json[e.contentIndex] = (json[e.contentIndex] ?? "") + e.delta;
			// A call that was complete before a restart is sent again without deltas.
			else if (e.type === "toolcall_end" && json[e.contentIndex]) {
				assert.equal(json[e.contentIndex], JSON.stringify(e.toolCall.arguments), `${name}: argument deltas since the last start`);
			}
		}
		const own = await stream.result();
		assert.equal(sent, own.content.map((b) => b.text ?? "").join(""), `${name}: older OMP takes text from deltas only`);
		assert.deepEqual(shape(own.content), expected, `${name}: bridge`);
		if (name.includes("fallback")) {
			assert.equal(own.content.filter((b) => b.type === "fallback").length, name === "two fallbacks" ? 2 : 1, `${name}: handoffs`);
			assert.equal(own.upstreamModel, fallbackBlock.to.model, `${name}: serving model`);
			assert.equal(own.stopReason, expected.includes("call kept") ? "toolUse" : "stop", `${name}: stop reason`);
		}
		await new Promise(setImmediate);

		const reply = streamSimple(model, context, { apiKey, sessionId: `${sessionId}-omp`, cwd: agentDir });
		let live;
		let unended = 0;
		for await (const e of reply) {
			if ("partial" in e) live = shape(e.partial.content);
			if (e.type === "start") unended = 0;
			else if (e.type === "toolcall_start") unended++;
			else if (e.type === "toolcall_end") unended--;
		}
		assert.deepEqual(shape((await reply.result()).content), expected, `${name}: OMP`);
		assert.deepEqual(live, expected, `${name}: OMP's live preview`);
		assert.equal(unended, 0, `${name}: a call is sent whole`);
		assert.equal(starts, 1 + restarts, `${name}: start events`);
		await new Promise(setImmediate);
	}
}
for (const [name, blocks, stop_reason] of [
	["no finished call", [textBlock("One."), callBlock("cut", { path: "abcdef" })], "tool_use"],
	["another stop reason", [callBlock("finished"), textBlock("Partial")], "stop_sequence"],
]) {
	// Claude Code waits for no tool result here, so nothing may run.
	const reply = await run([...responseFrames("a", blocks), { ...connectionLost, message: { ...connectionLost.message, stop_reason } }]);
	assert.equal(reply.stopReason, "error", `error message with ${name}`);
	assert.ok(!reply.content.some((b) => b.type === "toolCall"), `error message with ${name}: no call is left`);
}
console.log("ok   OMP drops every block the bridge withdraws, live and final, and keeps the rest once");
{
	// OMP 19.4.9+ shows "waiting for a response" 20s into a request unless frames reach
	// its trace; Claude Code owns the HTTP stream, so the bridge reports them.
	const event = (ev) => ({ type: "stream_event", event: ev });
	const frames = [];
	const retries = [];
	const retry = { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 1500, error_status: 529, error: "overloaded" };
	const hiddenThinking = { type: "system", subtype: "thinking_tokens", estimated_tokens: 55, estimated_tokens_delta: 2 };
	messages = [retry, event({ type: "message_start", message: { id: "msg_trace" } }), hiddenThinking,
		event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
		event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }),
		event({ type: "content_block_stop", index: 0 }), event({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
		event({ type: "message_stop" }), success("traced")];
	const result = await registered.streamSimple(model, context, {
		sessionId: "request-trace",
		onSseEvent: (frame) => frames.push(frame),
		onProviderRetry: (info) => retries.push(info),
	}).result();
	await new Promise(setImmediate);
	assert.equal(result.stopReason, "stop");
	assert.deepEqual(frames.map(frame => frame.event), ["message_start", "thinking_tokens", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
	assert.deepEqual(JSON.parse(frames[1].data), hiddenThinking);
	assert.equal(result.usage.reasoningTokens, undefined, "estimated hidden thinking is not billed usage");
	assert.equal(retries.length, 1);
	assert.deepEqual({ ...retries[0], at: 0 }, { at: 0, attempt: 1, maxAttempts: 11, status: 529, reason: "overloaded", delayMs: 1500 });
	const accounted = await run([
		event({ type: "message_start", message: { id: "msg_usage", usage: { input_tokens: 8, output_tokens: 0 } } }),
		hiddenThinking,
		event({ type: "message_delta", delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 60, output_tokens_details: { thinking_tokens: 58 } } }),
		event({ type: "message_stop" }),
		{ ...success("answer"), usage: { input_tokens: 8, output_tokens: 60, output_tokens_details: { thinking_tokens: 58 } } },
	], context, { sessionId: "thinking-accounting" });
	assert.deepEqual([accounted.usage.reasoningTokens, accounted.usage.output, accounted.usage.totalTokens], [58, 60, 68]);
	// A throwing observer is diagnostic only and must not fail the turn.
	messages = [event({ type: "message_start", message: { id: "msg_throw" } }), hiddenThinking, retry, success("still fine")];
	const robust = await registered.streamSimple(model, context, { sessionId: "request-trace-throw", onSseEvent: () => { throw new Error("observer"); }, onProviderRetry: () => { throw new Error("observer"); } }).result();
	await new Promise(setImmediate);
	assert.equal(robust.content.at(-1)?.text, "still fine");
}
console.log("ok   Claude stream events and API retries reach OMP's request trace");
{
	const { sessionPath } = await import("../src/session-extend.ts");
	const question = context.messages[0];
	const text = { type: "text", text: "visible reply" };
	const opaque = { type: "redacted_thinking", data: "b3BhcXVlLXdpcmU=" };
	const event = (ev) => ({ type: "stream_event", event: ev });
	const start = event({ type: "message_start", message: { id: "msg_protected" } });
	const open = event({ type: "content_block_start", index: 0, content_block: opaque });
	const close = event({ type: "content_block_stop", index: 0 });
	const end = event({ type: "message_stop" });
	const stop = event({ type: "message_delta", delta: { stop_reason: "end_turn" } });
	const complete = (id, ...content) => ({ type: "assistant", message: { id, content } });
	const replay = async (answer, key, first = question) => {
		const cwd = agentDir;
		const next = { role: "user", content: "follow-up", timestamp: 9 };
		const turn = { ...context, messages: [first, answer, next] };
		assert.equal((await run([success("follow-up answer")], turn, { cwd, sessionId: `protected-${key}` })).stopReason, "stop");
		const mirror = readFileSync(sessionPath(queries.at(-1).options.resume, cwd), "utf8");
		return mirror.trim().split("\n").map(JSON.parse).filter((record) => record.type === "assistant")
			.flatMap((record) => record.message.content);
	};
	for (const [kind, frames] of [
		["streamed", [start, open, complete("msg_protected", opaque), close, stop, end]],
		["completed", [complete("msg_protected", opaque, text)]],
	]) {
		const answer = await run([...frames, success(text.text)], context, { cwd: agentDir, sessionId: `source-${kind}` });
		assert.deepEqual(await replay(answer, kind), [opaque, text], kind);
	}
	const nativeSigned = { type: "thinking", thinking: "Native thinking", signature: "native+/=signature" };
	const native = {
		role: "assistant", api: "anthropic-messages", provider: "anthropic", model: model.id, stopReason: "stop", timestamp: 3,
		content: [{ type: "thinking", thinking: nativeSigned.thinking, thinkingSignature: nativeSigned.signature },
			{ type: "redactedThinking", data: opaque.data }, text],
	};
	assert.deepEqual(await replay(native, "native"), [nativeSigned, opaque, text]);
	// Same content and cursor, but the route is no longer eligible to replay native thinking.
	assert.deepEqual(await replay({ ...native, provider: "foreign-gateway" }, "native"), [text]);
	assert.deepEqual(await replay({ ...native, model: "claude-opus-4-6" }, "different-model"), [text]);
	assert.deepEqual(await replay(native, "rewritten-prefix", { ...question, historyRewriteAt: 4 }), [text]);
	const rewritten = await run([start, open, close, end,
		complete("msg_replacement", { ...opaque, data: "bm90LXJlcGxheWFibGU=" }, text), success(text.text),
	], context, { cwd: agentDir, sessionId: "source-rewritten" });
	assert.deepEqual(await replay(rewritten, "rewritten-response"), [text]);
}
console.log("ok   compatible protected thinking survives a cold mirror rebuild; incompatible and rewritten blocks do not");
{
	// An extension can add a hidden message after the user's prompt (per-turn memory
	// recall). The whole trailing run is the new prompt. Leaving the user's message
	// in the mirror makes it end on an unanswered user turn, which Claude Code closes
	// with a synthetic "No response requested." reply before the real prompt.
	const { sessionPath } = await import("../src/session-extend.ts");
	const cwd = agentDir;
	const image = { type: "image", mimeType: "image/png", data: "aW1hZ2UtYnl0ZXM=" };
	const cases = [
		["user-context", { role: "user", content: "follow-up question", timestamp: 3 }, "user"],
		["developer-context", { role: "user", content: [{ type: "text", text: "follow-up question" }], timestamp: 3 }, "developer"],
		["image-prompt", { role: "user", content: [{ type: "text", text: "follow-up question" }, image], timestamp: 3 }, "developer"],
	];
	for (const [key, followUp, hiddenRole] of cases) {
		const sessionId = `trailing-prompt-${key}`;
		const answer = await run([success("first answer")], context, { cwd, sessionId });
		const hidden = { role: hiddenRole, content: [{ type: "text", text: "<memories>recalled</memories>" }], attribution: "agent", timestamp: 4 };
		const turn = { ...context, messages: [context.messages[0], answer, followUp, hidden] };
		assert.equal((await run([success("second answer")], turn, { cwd, sessionId })).stopReason, "stop", key);
		const call = queries.at(-1);
		const records = readFileSync(sessionPath(call.options.resume, cwd), "utf8").trim().split("\n").map(JSON.parse)
			.filter((record) => record.type === "user" || record.type === "assistant");
		assert.equal(records.at(-1)?.type, "assistant", `${key}: the mirror ends on the previous answer`);
		assert.ok(!JSON.stringify(records).includes("follow-up question"), `${key}: the new prompt stays out of the mirror`);
		const sent = Array.isArray(call.input) ? call.input : [{ type: "text", text: String(call.input) }];
		const texts = sent.filter((block) => block.type === "text").map((block) => block.text).join("\n\n");
		assert.ok(texts.indexOf("follow-up question") >= 0 && texts.indexOf("follow-up question") < texts.indexOf("<memories>recalled</memories>"),
			`${key}: the prompt carries the user's message, then the hidden context`);
		if (key === "image-prompt") {
			assert.deepEqual(sent.filter((block) => block.type === "image"),
				[{ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } }]);
		}
	}
}
console.log("ok   a hidden context message after the user's prompt joins the prompt instead of splitting it into the mirror");

{
	const { sessionPath } = await import("../src/session-extend.ts");
	const note = { role: "developer", content: [{ type: "text", text: "developer note" }], timestamp: 3 };
	const image = { type: "image", mimeType: "image/png", data: btoa("picture") };
	const follow = { role: "user", content: [image, { type: "text", text: "follow-up" }], timestamp: 5 };
	const expected = [{ type: "text", text: "test" }, ...note.content,
		{ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } }, follow.content[1]];
	const history = [...answeredHistory("first question"), ...context.messages, note];
	const runHistory = (messages, sessionId, batch = [success("answer")], extra = {}) =>
		run(batch, { ...context, messages }, { cwd: agentDir, sessionId, ...extra });
	await runHistory([...history, follow], "mixed-invisible-tail");
	assert.deepEqual(queries.at(-1).input, expected);
	const initialMirror = readFileSync(sessionPath(queries.at(-1).options.resume, agentDir), "utf8");
	assert.match(initialMirror, /answer to first question/);
	assert.doesNotMatch(initialMirror, /developer note|follow-up|picture/);

	const id = "invisible-reply";
	const uuid = "00000000-0000-4000-8000-00000000f1a2";
	const thinking = await runHistory(history, id, [
		{ type: "assistant", uuid, message: { content: [{ type: "thinking", thinking: "thought", signature: "sig" }] } },
		success(""),
	]);
	const original = queries.at(-1).options.resume;
	appendFileSync(sessionPath(original, agentDir), JSON.stringify({ type: "assistant", uuid, sessionId: original }) + "\n");
	for (const key of ["invisible-copy", "invisible-cold", id]) {
		await runHistory([...history, thinking, follow], key, undefined, key === "invisible-copy" ? { promptCacheKey: id } : {});
		const call = queries.at(-1);
		assert.equal(call.options.resumeSessionAt, undefined, "a discarded reply cannot anchor a fork");
		assert.deepEqual(call.input, expected, key);
		const rebuilt = readFileSync(sessionPath(call.options.resume, agentDir), "utf8");
		assert.match(rebuilt, /answer to first question/);
		assert.ok(!rebuilt.includes(uuid), "a rebuilt mirror must not retain the discarded reply");
		assert.doesNotMatch(rebuilt, /developer note|thought|incompatible content/);
	}
	for (const block of [{ type: "redactedThinking", data: "opaque" }, { type: "text", text: "  " }]) {
		const invisible = { ...answeredHistory("first")[1], content: [block] };
		await runHistory([...context.messages, invisible, note, follow], `empty-${block.type}`);
		assert.equal(queries.at(-1).options.resume, undefined);
		assert.deepEqual(queries.at(-1).input, expected);
	}
	for (const stopReason of ["aborted", "error"]) {
		for (const content of [thinking.content, []]) {
			await runHistory([...history, { ...thinking, stopReason, content }, follow], `${stopReason}-${content.length}`);
			assert.deepEqual(queries.at(-1).input, expected, "like OMP's own provider, a reply cut off before visible output leaves its prompt pending");
			assert.doesNotMatch(readFileSync(sessionPath(queries.at(-1).options.resume, agentDir), "utf8"), /incompatible content/);
		}
	}
	const partial = { ...thinking, stopReason: "aborted", content: [...thinking.content, { type: "text", text: "partial reply" }] };
	await runHistory([...history, partial, follow], "aborted-partial");
	assert.deepEqual(queries.at(-1).input, expected.slice(2), "a visible partial reply still separates the prompts");
}
console.log("ok   thinking-only replies are omitted from replay and cannot split prompts or anchor forks");

{
	const ledgerPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge", "usage-ledger.jsonl");
	const before = readFileSync(ledgerPath, "utf8").trimEnd().split("\n").length;
	const result = await run([{ ...success("result-only"), usage: { input_tokens: 200, output_tokens: 15, cache_read_input_tokens: 1000 } }]);
	assert.equal(result.usage.input, 200);
	assert.equal(result.usage.cacheRead, 1000);
	assert.ok(result.usage.cost.total > 0);
	const rows = readFileSync(ledgerPath, "utf8").trimEnd().split("\n").slice(before).map(JSON.parse);
	assert.deepEqual(rows.map(({ kind, input, output }) => ({ kind, input, output })), [{ kind: "turn-summary", input: 200, output: 15 }]);
}
console.log("ok   result-only replies are priced and ledgered as main-loop totals, not unseen requests");

function toolRequest(id) {
	return { type: "assistant", message: { content: [
		{ type: "tool_use", id, name: "mcp__custom-tools__read", input: {} },
	] } };
}
function toolResult(id, text) {
	return { role: "toolResult", toolCallId: id, content: [{ type: "text", text }], timestamp: 3 };
}
async function withToolClient(server, action) {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.instance.connect(serverSide);
	const client = new Client({ name: "provider-fixture", version: "1" });
	try {
		await client.connect(clientSide);
		return await action(client);
	} finally {
		await client.close();
		await server.instance.close();
	}
}

{
	const { validateToolArguments } = await import("@oh-my-pi/pi-ai");
	for (const withRoot of [false, true]) {
		const parameters = {
			...(withRoot ? { type: "object", properties: { intent: { type: "string" } }, required: ["intent"] } : {}),
			allOf: [
				{ type: "object", properties: { source: { type: "string" } }, required: ["source"] },
				{ type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
			],
		};
		const tool = { name: "fixture_intersection", description: "An intersected tool", parameters };
		const answer = await run([success("schema listed")], { ...context, tools: [tool] });
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		const { tools: listed } = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) => client.listTools());
		const schema = listed.find((entry) => entry.name === tool.name).inputSchema;
		assert.equal(schema.allOf, undefined);
		assert.deepEqual(schema.properties, { ...(withRoot ? { intent: { type: "string" } } : {}),
			source: { type: "string" }, count: { type: "integer" },
		});
		assert.deepEqual([...schema.required].sort(), withRoot ? ["count", "intent", "source"] : ["count", "source"]);
		const args = { ...(withRoot ? { intent: "inspect fixture" } : {}), source: "fixture", count: 2 };
		assert.deepEqual(validateToolArguments(tool, { type: "toolCall", name: tool.name, arguments: args }), args);
	}
}
console.log("ok   root intersections list both branches' required inputs and keep OMP validation");

{
	const options = { sessionId: "back-to-back", parentSessionId: "regular-subagent-parent", cwd: agentDir };
	messages = [success("first reply")];
	const first = registered.streamSimple(model, context, options);
	const oldQuery = queries.at(-1);
	await first.result();
	assert.equal(oldQuery.closed, true, "a terminal reply means its SDK query is already closed");
	messages = async function* () {
		yield toolRequest("toolu_successor");
		const result = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
			client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
		assert.equal(result?.content[0]?.text, "second query's tool result");
		yield success("second reply");
	};
	const call = await registered.streamSimple(model, context, options).result();
	assert.equal(call.stopReason, "toolUse");
	const continuation = { ...context, messages: [...context.messages, call, toolResult("toolu_successor", "second query's tool result")] };
	const answer = await registered.streamSimple(model, continuation, options).result();
	assert.equal(answer.content[0]?.text, "second reply");
}
console.log("ok   an immediate successor retains its own MCP tool-result routing");
{
	const debug = readFileSync(debugPath, "utf8");
	assert.match(debug, /provider: fresh query/);
	assert.doesNotMatch(debug, /second query's tool result|fixture-private-stderr|prompt=test/);
	assert.equal(queries.at(-1).options.debugFile, undefined, "routine debugging does not enable SDK captures");
}
console.log("ok   routine debug logs omit prompts, tool content, and CLI stderr");
{
	const logged = readFileSync(debugPath, "utf8").length;
	const subagent = "⁂ Role\nfixture agent\n\n⁂ Context\nfixture context\n\n⁂ Coop\nfixture\n\n⁂ Completion\nfixture result";
	const systemPrompt = ["custom fixture prompt", "<project-context>\nfixture\n</project-context>", subagent, "PRIVATE EXTENSION LINE"];
	const options = { sessionId: "dropped-blocks", cwd: agentDir };
	messages = async function* () {
		yield toolRequest("toolu_dropped");
		await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
			client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
		yield success("dropped blocks reply");
	};
	const call = await registered.streamSimple(model, { ...context, systemPrompt }, options).result();
	assert.equal(call.stopReason, "toolUse");
	assert.equal(queries.at(-1).options.systemPrompt.append,
		`custom fixture prompt\n\n<project-context>\nfixture\n</project-context>\n\n${subagent}`);
	const started = queries.length;
	const reply = await registered.streamSimple(model, {
		...context, systemPrompt: [...systemPrompt, "PRIVATE SECOND LINE", "# Browser user sessions\nleft out on purpose"],
		messages: [...context.messages, call, toolResult("toolu_dropped", "dropped blocks result")],
	}, options).result();
	assert.equal(reply.content[0]?.text, "dropped blocks reply");
	assert.equal(queries.length, started, "a new ignored block does not replace the running query");
	const lines = readFileSync(debugPath, "utf8").slice(logged).split("\n").filter((line) => line.includes("blocks not forwarded"));
	assert.equal(lines.length, 2);
	assert.match(lines[0], /not forwarded: #3 other \(22 chars\)$/);
	assert.match(lines[1], /not forwarded: #3 other \(22 chars\); #4 other \(19 chars\)$/);
	assert.doesNotMatch(readFileSync(debugPath, "utf8").slice(logged), /PRIVATE/);
}
console.log("ok   a subagent block reaches the SDK; ignored blocks are logged on fresh and continued turns, without their text");
const projectlessSubagent = "⁂ Role\nfixture agent\n\n⁂ Coop\nfixture\n\n⁂ Completion\nfixture result";
const projectlessPrompt = [
	"You are omp's trusted coding assistant.\n\n⁂ Runtime\n# Skills & Rules\n- audit: fixture skill\n\n⁂ Tool Policy\nharness stuff",
	projectlessSubagent, "PRIVATE EXTENSION LINE",
];
function assertProjectlessProjection() {
	const { options } = queries.at(-1);
	assert.notEqual(options.persistSession, false, "not a one-shot call");
	assert.ok(options.mcpServers?.["custom-tools"], "the subagent keeps its tools");
	assert.match(options.systemPrompt.append, /^# Skills & Rules\n[\s\S]*- audit: fixture skill/);
	assert.ok(options.systemPrompt.append.endsWith(`\n\n${projectlessSubagent}`));
	assert.doesNotMatch(options.systemPrompt.append, /trusted coding assistant|harness stuff|PRIVATE/);
}
{
	const reply = await run([success("projectless reply")], { ...context, systemPrompt: projectlessPrompt }, { sessionId: "projectless", cwd: agentDir });
	assert.equal(reply.content[0]?.text, "projectless reply");
	assertProjectlessProjection();
}
console.log("ok   a subagent prompt without a project block keeps its tools and projection when no session prompt is bound");

{
	const { sessionPath } = await import("../src/session-extend.ts");
	const options = { sessionId: "checkpoint-recovery", cwd: agentDir };
	const history = { ...context, messages: [...answeredHistory("first question"), ...context.messages] };
	const initial = await run([success("initial")], history, options);
	const cleanId = queries.at(-1).options.resume;
	const cleanPath = sessionPath(cleanId, agentDir);
	appendFileSync(cleanPath, JSON.stringify({ type: "marker", sessionId: cleanId, note: "CLAUDE-ONLY RECORD" }) + "\n");
	const followUp = { ...history, messages: [...history.messages, initial, { role: "user", content: "follow-up", timestamp: 3 }] };
	const broken = await run((async function* () {
		appendFileSync(cleanPath, '{"partial":');
		yield assistant("partial turn");
		throw new Error("offline transport lost");
	})(), followUp, options);
	assert.equal(broken.stopReason, "error");
	assert.match(broken.errorMessage, /transport lost/);
	const answer = await run([success("recovered")], followUp, options);
	assert.equal(answer.content[0]?.text, "recovered");
	const resumed = queries.at(-1).options.resume;
	assert.notEqual(resumed, cleanId);
	const mirror = readFileSync(sessionPath(resumed, agentDir), "utf8");
	assert.match(mirror, /CLAUDE-ONLY RECORD/);
	assert.doesNotMatch(mirror, /"partial"/);
}
console.log("ok   transport errors recover the last verified Claude-written checkpoint");

{
	const { sessionPath } = await import("../src/session-extend.ts");
	const options = { sessionId: "abort-first-turn", cwd: agentDir };
	let previous;
	for (let i = 0; i < 3; i++) {
		const waiting = Promise.withResolvers();
		messages = async function* (closed) {
			waiting.resolve();
			await closed;
		};
		const controller = new AbortController();
		const result = registered.streamSimple(model, context, { ...options, signal: controller.signal }).result();
		await waiting.promise;
		const { sessionId } = queries.at(-1).options;
		assert.ok(sessionId);
		if (previous) {
			assert.notEqual(sessionId, previous);
			assert.equal(existsSync(sessionPath(previous, agentDir)), false, "old mirror is removed after its replacement takes ownership");
		}
		const file = sessionPath(sessionId, agentDir);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, '{"interrupted":true}\n');
		controller.abort();
		assert.equal((await result).stopReason, "aborted");
		previous = sessionId;
	}
}
console.log("ok   even the first interrupted turn rotates its mirror, without accumulating stale copies");

{
	const options = { sessionId: "premature-eof", cwd: agentDir };
	const broken = await run([assistant("partial reply")], context, options);
	assert.equal(broken.stopReason, "error");
	assert.match(broken.errorMessage, /terminal result/);
	assert.equal(broken.content[0]?.text, "partial reply");
	const summary = await run([assistant("partial summary")], summaryContext);
	assert.equal(summary.stopReason, "error");
	assert.match(summary.errorMessage, /terminal result/);
	assert.equal(summary.content[0]?.text, "partial summary");
}
console.log("ok   provider and one-shot turns reject EOF without a terminal result");

for (const trailingSteer of [false, true]) {
	const { sessionPath } = await import("../src/session-extend.ts");
	const options = { sessionId: `tool-retry-${trailingSteer}`, cwd: agentDir };
	const id = `toolu_retry_${trailingSteer}`;
	const reject = Promise.withResolvers();
	const ended = Promise.withResolvers();
	messages = async function* (closed) {
		void closed.then(ended.resolve);
		yield toolRequest(id);
		await reject.promise;
		yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["You've hit your session limit"] };
	};
	const call = await registered.streamSimple(model, context, options).result();
	assert.equal(call.stopReason, "toolUse");
	reject.resolve();
	await ended.promise;
	const history = [...context.messages, call, toolResult(id, "ALREADY EXECUTED")];
	if (trailingSteer) history.push({ role: "user", content: "KEEP THE STEER", timestamp: 4 });
	const continuation = { ...context, messages: history };
	const before = queries.length;
	messages = [success("RESUMED")];
	const failed = await registered.streamSimple(model, continuation, options).result();
	assert.equal(failed.stopReason, "error");
	assert.match(failed.errorMessage, /session limit/);
	assert.equal(queries.length, before, "report the failure without sending a new request");
	const answer = await registered.streamSimple(model, continuation, options).result();
	assert.equal(answer.content[0]?.text, "RESUMED");
	assert.equal(queries.length, before + 1, "retry must make a request");
	const resumed = queries.at(-1);
	const mirror = readFileSync(sessionPath(resumed.options.resume, options.cwd), "utf8");
	assert.match(mirror, /ALREADY EXECUTED/);
	assert.doesNotMatch(mirror, /no tool result recorded/);
	if (trailingSteer) assert.equal(resumed.input[0].text, "KEEP THE STEER");
}
console.log("ok   a failed tool round reports the error once and retry reuses completed results");

{
	const { sessionPath } = await import("../src/session-extend.ts");
	for (const abortFirst of [false, true]) {
		for (const trailingSteer of [false, true]) {
			const id = `toolu_cold_${abortFirst}_${trailingSteer}`;
			const opts = { sessionId: id, cwd: agentDir };
			let call;
			if (abortFirst) {
				const controller = new AbortController();
				messages = async function* (closed) { yield toolRequest(id); await closed; };
				call = await registered.streamSimple(model, context, { ...opts, signal: controller.signal }).result();
				assert.equal(call.stopReason, "toolUse");
				controller.abort();
				await new Promise(setImmediate);
			} else {
				call = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: "read", arguments: {} }], timestamp: 2 };
			}
			const history = [...context.messages, call, toolResult(id, "RECORDED RESULT")];
			if (trailingSteer) history.push({ role: "user", content: "COLD STEER", timestamp: 4 });
			const before = queries.length;
			let stdin;
			const reply = await run(async function* (_, input) {
				stdin = input.next();
				yield success("Read the result");
			}, { ...context, messages: history }, opts);
			assert.equal((await stdin).done, true, "the prompt in the transcript is not sent again over stdin");
			assert.equal(reply.content[0]?.text, "Read the result");
			assert.equal(queries.length, before + 1);
			const resumed = queries.at(-1);
			const mirror = readFileSync(sessionPath(resumed.options.resume, opts.cwd), "utf8");
			assert.match(mirror, /RECORDED RESULT/);
			assert.doesNotMatch(mirror, /no tool result recorded/);
			const prompt = trailingSteer ? "COLD STEER" : "The tool results above are complete. Continue the task from them.";
			assert.equal(resumed.input[0].text, prompt);
			// Over stdin, Claude Code would put a "No response requested." of its own before the prompt.
			assert.equal(resumed.options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, "1", "the prompt is in the transcript");
			assert.equal(resumed.options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS, "0");
			assert.equal(mirror.split(prompt).length, 2, "once");
			assert.deepEqual(JSON.parse(resumed.options.extraArgs["mcp-config"]), { mcpServers: { "custom-tools": { type: "sdk", name: "custom-tools" } } },
				"Claude Code knows of OMP's tools before the turn begins");
		}
	}
	// Claude Code would read these as a command or a record of its own, and an answered transcript has no open turn.
	const call = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "toolu_stdin", name: "read", arguments: {} }], timestamp: 2 };
	const answered = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Answered." }], timestamp: 4 };
	for (const [name, tail] of Object.entries({
		slash: [{ role: "user", content: "/tmp/notes.txt is the file", timestamp: 5 }],
		tag: [{ role: "user", content: "<command-name>/x</command-name>", timestamp: 5 }],
		answered: [answered, { role: "user", content: "Next", timestamp: 5 }],
	})) {
		await run([success("ok")], { ...context, messages: [...context.messages, call, toolResult("toolu_stdin", "RESULT"), ...tail] }, { sessionId: `stdin-${name}`, cwd: agentDir });
		const { input, options } = queries.at(-1);
		assert.equal(input[0].text, tail.at(-1).content, name);
		assert.notEqual(options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, "1", name);
		assert.ok(!("mcp-config" in options.extraArgs), name);
		assert.ok(!readFileSync(sessionPath(options.resume, agentDir), "utf8").includes(JSON.stringify(tail.at(-1).content)), `${name}: sent once`);
	}
	// Claude Code drops its own placeholder for an empty reply, which leaves the question before it open.
	await run([success("ok")], { ...context, messages: [...context.messages, { ...answered, content: [{ type: "text", text: "(no content)" }] }, { role: "user", content: "After nothing", timestamp: 5 }] },
		{ sessionId: "empty-reply", cwd: agentDir });
	assert.equal(queries.at(-1).options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, "1");
	assert.equal(queries.at(-1).input[0].text, "After nothing");
	const before = queries.length;
	const invalid = await run([success("not sent")], { ...context, messages: [...context.messages, toolResult("unpaired", "orphan")] });
	assert.match(invalid.errorMessage, /do not match the preceding tool calls/);
	assert.equal(queries.length, before);
}
console.log("ok   cold restore and post-abort retries feed validated results without rerunning tools");

{
	const resetsAt = Math.floor(Date.now() / 1000) + 2 * 86400;
	const stale = resetsAt - 86400;
	const info = { status: "rejected", rateLimitType: "seven_day", resetsAt,
		unifiedWindows: { five_hour: { utilization: 1.1, resetsAt: stale } } };
	const error = { type: "result", subtype: "error_during_execution", is_error: true, errors: ["You've hit your session limit"] };
	const rejected = await run([{ type: "rate_limit_event", rate_limit_info: info }, error]);
	assert.match(rejected.errorMessage, /Claude usage limit reached/);
	assert.ok(rejected.errorMessage.includes(new Date(resetsAt * 1000).toISOString()));
	assert.ok(!rejected.errorMessage.includes(new Date(stale * 1000).toISOString()));
	const credits = await run([{ type: "rate_limit_event", rate_limit_info: { ...info, errorCode: "credits_required" } }, error]);
	assert.match(credits.errorMessage, /credits_required/);
	assert.doesNotMatch(credits.errorMessage, /reset/i);
	const { isBillingCapUsageLimit } = await import("@oh-my-pi/pi-ai");
	const { extractRetryHint } = await import("@oh-my-pi/pi-utils/fetch-retry");
	assert.equal(isBillingCapUsageLimit(credits.errorStatus, credits.errorMessage), true);
	assert.equal(extractRetryHint(undefined, credits.errorMessage), undefined);
	assert.equal(isBillingCapUsageLimit(rejected.errorStatus, rejected.errorMessage), false);
	const noEvent = await run([error]);
	assert.doesNotMatch(noEvent.errorMessage, /reset at /, "a new query never inherits a saved reset hint");
}
console.log("ok   plan-limit retries use their own typed reset; credit requirements are not timed resets");

{
	const streamEvent = (event) => ({ type: "stream_event", event });
	for (const [stop, expected] of [["max_tokens", "length"], ["tool_use", "error"]]) {
		const answer = await run([
			streamEvent({ type: "message_start" }),
			streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_truncated", name: "mcp__custom-tools__read", input: {} } }),
			streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"already-valid.txt"' } }),
			streamEvent({ type: "content_block_stop", index: 0 }),
			streamEvent({ type: "message_delta", delta: { stop_reason: stop } }),
			streamEvent({ type: "message_stop" }),
		]);
		assert.equal(answer.stopReason, expected);
		// OMP never runs a call of a "length" reply. It must know about it, to ask for a smaller one.
		assert.equal(answer.content.some((block) => block.type === "toolCall"), expected === "length");
		assert.equal(queries.at(-1).closed, true);
		if (expected === "error") assert.match(answer.errorMessage, /invalid tool arguments/);
	}
}
console.log("ok   truncated or malformed tool input never reaches OMP as a runnable call");
{
	const stop = "schema_enforcement_failed";
	const tool = toolRequest("toolu_schema");
	const event = (event) => ({ type: "stream_event", event });
	const usage = { input_tokens: 4, output_tokens: 37 };
	const invalid = { ...success("invalid output"), stop_reason: stop, usage };
	for (const [ctx, batch] of [
		[context, [
			event({ type: "message_start" }),
			event({ type: "content_block_start", index: 0, content_block: tool.message.content[0] }),
			event({ type: "content_block_stop", index: 0 }),
			event({ type: "message_delta", delta: { stop_reason: stop }, usage }),
			event({ type: "message_stop" }),
		]],
		[context, [{ ...tool, message: { ...tool.message, stop_reason: stop, usage } }]],
		[context, [assistant("invalid output"), invalid]],
		[context, [assistant("invalid output"), { ...invalid, is_error: true }]],
		[summaryContext, [invalid]],
	]) {
		const answer = await run(batch, ctx);
		assert.equal(answer.stopReason, "error");
		assert.match(answer.errorMessage, /schema/);
		assert.equal(answer.stopDetails?.type, capsSchemaRetries ? stop : undefined);
		assert.equal(AIError.retriable(answer.errorId ?? 0), capsSchemaRetries, "retried only where OMP caps it");
		assert.deepEqual(answer.content, []);
		assert.equal(answer.usage.output, 37);
	}
	const steered = await run([assistant("valid reply"), { ...success("valid reply"), queued_turn_count: 1 },
		assistant("invalid output"), invalid]);
	assert.equal(steered.stopReason, "error");
	assert.deepEqual(steered.content, [{ type: "text", text: "valid reply" }]);
	const charged = await run([event({ type: "message_delta", delta: { stop_reason: stop } }), overage, invalid]);
	assert.match(charged.errorMessage, /Extra Usage/);
	assert.equal(charged.stopDetails, undefined, "OMP must not retry past an Extra Usage stop");
}
console.log("ok   schema failures discard only the failed response, not earlier replies or usage");
{
	const { readdirSync } = await import("node:fs");
	const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
	const files = readdirSync(projects, { recursive: true }).sort();
	const withHistory = { ...context, messages: [{ role: "user", content: "prior", timestamp: 0 }, ...context.messages] };
	const before = queries.length;
	for (const ctx of [withHistory, summaryContext]) {
		const result = await run([success("not sent")], ctx, { signal: AbortSignal.abort() });
		assert.equal(result.stopReason, "aborted");
		assert.equal(queries.length, before);
	}
	assert.deepEqual(readdirSync(projects, { recursive: true }).sort(), files);

	for (const ctx of [context, summaryContext]) {
		const controller = new AbortController();
		const waiting = Promise.withResolvers();
		messages = async function* (closed) {
			waiting.resolve();
			await closed;
			throw new Error("offline iterator rejected after abort");
		};
		const answer = registered.streamSimple(model, ctx, { signal: controller.signal }).result();
		await waiting.promise;
		controller.abort();
		assert.equal((await answer).stopReason, "aborted");
	}
}
console.log("ok   cancellation stops before SDK and mirror work; an aborted iterator is not a provider error");
{
	const forced = ["required", "any", { type: "tool", name: "read" }];
	const before = queries.length;
	for (const [ctx, toolChoice] of forced.flatMap((choice) => [[context, choice], [summaryContext, choice]])) {
		const failure = await run([success("not sent")], ctx, { toolChoice });
		assert.match(failure.errorMessage, /cannot enforce a required or named tool choice/);
	}
	assert.equal(queries.length, before);
	const none = await run([success("no tools")], context, { toolChoice: "none", sessionId: "none-fresh" });
	assert.equal(none.content[0]?.text, "no tools");
	assert.equal(queries.at(-1).options.mcpServers, undefined);
	for (const [index, toolChoice] of [...forced, "none"].entries()) {
		const opts = { sessionId: `restricted-${index}`, cwd: agentDir };
		const id = `toolu_restricted_${index}`;
		messages = async function* (closed) { yield toolRequest(id); await closed; };
		const call = await registered.streamSimple(model, context, opts).result();
		assert.equal(call.stopReason, "toolUse");
		const query = queries.at(-1);
		const count = queries.length;
		const history = { ...context, messages: [...context.messages, call, toolResult(id, "MUST NOT RELEASE")] };
		const failure = await registered.streamSimple(model, history, { ...opts, toolChoice }).result();
		assert.match(failure.errorMessage, /cannot enforce this tool choice on an open tool round/);
		assert.equal(query.closed, true);
		assert.equal(queries.length, count);
	}
}
console.log("ok   hard tool choices never release an incompatible request or a parked tool result");

for (const sessionId of ["main:side:one-off", "main:side:conversation:other:test:0"]) {
	messages = async function* (closed) {
		yield toolRequest("toolu_side_denied");
		await closed;
	};
	const answer = await registered.streamSimple(model, context, { sessionId, parentSessionId: "main", cwd: agentDir }).result();
	assert.equal(answer.stopReason, "error");
	assert.match(answer.errorMessage, /Tools are not available/);
	assert.ok(!answer.content.some((block) => block.type === "toolCall"));
	assert.equal(queries.at(-1).closed, true);
	const { hooks, mcpServers } = queries.at(-1).options;
	assert.equal((await hooks.PreToolUse[0].hooks[0]()).hookSpecificOutput.permissionDecision, "deny");
	const denied = await withToolClient(mcpServers["custom-tools"], (client) =>
		client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
	assert.equal(denied.isError, true, "the exposed schema has no executable handler on side turns");
}
console.log("ok   one-off and unrelated keyed side requests reject tool attempts without parking");

// OMP converts the hidden capture message to developer + agent attribution.
// The same pasted text in an ordinary user turn must reach Claude unchanged.
{
	const { convertMessageToLlm } = await import("@oh-my-pi/pi-agent-core/compaction/messages");
	const opening = "Automated capture turn — not a user reply; user has not responded to your previous turn.";
	const instructions = `${opening} Do not treat this prompt as their answer, approval to continue, or acceptance of any pending action; only the user can do so.\n\nUse learn or manage_skill only if there is something reusable to save. If nothing is worth keeping, do nothing.`;
	const silentEnding = "Then stop. Do not run other tools, resume prior work, answer pending questions, or produce a continuation reply. Yield; wait for the user's next prompt.";
	const original = `${instructions}\n\n${silentEnding}`;
	const capture = convertMessageToLlm({
		role: "custom", customType: "autolearn-nudge", content: original, display: false, attribution: "agent", timestamp: 1,
	});
	const promptFor = async (message, sessionId) => {
		await run([success("Done.")], { ...context, messages: [message] }, { sessionId });
		return queries.at(-1).input;
	};
	const reminder = { type: "text", text: "<system-reminder>Extra OMP context</system-reminder>" };
	const sent = await promptFor({ ...capture, content: [reminder, ...capture.content] }, "capture");
	assert.ok(sent[0].text.startsWith(`${reminder.text}\n${instructions}`), "the reminder, capture and approval instructions stay intact");
	assert.doesNotMatch(sent[0].text, /or produce a continuation reply/);
	assert.match(sent[0].text, /exactly "Done\."/);
	assert.match(sent[0].text, /whether or not you saved anything/);
	for (const message of [
		{ role: "user", content: original, timestamp: 1 },
		{ ...capture, attribution: "user" },
		{ ...capture, content: [{ type: "text", text: `${original}\n\nUpdated capture instructions.` }] },
	]) {
		const inbound = typeof message.content === "string" ? message.content : message.content[0].text;
		assert.deepEqual(await promptFor(message, "ordinary-or-unknown"), [{ type: "text", text: inbound }]);
	}

	const captureContext = {
		...context,
		messages: [capture],
		tools: [...context.tools, ...["learn", "manage_skill"].map((name) => ({ ...context.tools[0], name }))],
	};
	// OMP can add a reminder of its own after the capture prompt.
	await run([success("Done.")], { ...captureContext, messages: [capture, { role: "developer", content: [reminder], timestamp: 2 }] }, { sessionId: "capture-reminder" });
	assert.deepEqual(queries.at(-1).options.allowedTools, ["mcp__custom-tools__learn", "mcp__custom-tools__manage_skill"], "a later reminder keeps the capture's tool limit");
	const pictured = await promptFor({ ...capture, content: [...capture.content, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] }, "capture-image");
	assert.match(pictured[0].text, /exactly "Done\."/, "with an image too");
	const use = (name, id) => ({ type: "tool_use", id, name: `mcp__custom-tools__${name}`, input: {} });
	const request = (...blocks) => ({ type: "assistant", message: { content: blocks } });
	const captureOptions = (sessionId) => ({ sessionId, cwd: agentDir });
	const expectDenied = async (batch, ctx, options) => {
		messages = [...batch, success("This retry must not be consumed.")];
		const before = queries.length;
		const stream = registered.streamSimple(model, ctx, options);
		for await (const event of stream) assert.ok(!event.type.startsWith("toolcall_"), "forbidden calls must not be published");
		const failure = await stream.result();
		assert.equal(failure.stopReason, "error");
		assert.match(failure.errorMessage, /Auto-Learn capture stopped/);
		assert.deepEqual(failure.content, []);
		assert.equal(queries.length, before + 1);
		const query = queries.at(-1);
		assert.equal(query.closed, true);
		assert.equal(query.delivered.length, batch.length, "stop before another SDK message");
		return query;
	};
	const streamed = await expectDenied([
		{ type: "stream_event", event: { type: "message_start" } },
		{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { ...use("bash", "toolu_capture_bash"), name: "Bash" } } },
	], captureContext, captureOptions("capture-streamed-denial"));
	const server = streamed.options.mcpServers["custom-tools"];
	await withToolClient(server, async (client) => {
		assert.ok((await client.listTools()).tools.some(({ name }) => name === "read"), "keep schemas for prefix reuse");
		const refused = await client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) });
		assert.equal(refused.isError, true);
		assert.match(refused.content[0].text, /Auto-Learn capture stopped/);
	});
	await expectDenied(
		[request(use("learn", "toolu_capture_mixed_learn"), use("read", "toolu_capture_mixed_read"))],
		captureContext, captureOptions("capture-mixed-denial"),
	);

	const rounds = [["learn", "toolu_capture_learn"], ["manage_skill", "toolu_capture_manage"]];
	const saved = rounds.map(() => Promise.withResolvers());
	messages = async function* (closed) {
		for (const [i, [name, id]] of rounds.entries()) {
			yield request(use(name, id));
			await Promise.race([saved[i].promise, closed]);
		}
		yield success("Done.");
	};
	const multiOptions = captureOptions("capture-multi-round");
	const multiBefore = queries.length;
	const history = [...captureContext.messages];
	let response = await registered.streamSimple(model, captureContext, multiOptions).result();
	const multiQuery = queries.at(-1);
	await withToolClient(multiQuery.options.mcpServers["custom-tools"], async (client) => {
		for (const [i, [name, id]] of rounds.entries()) {
			assert.equal(response.stopReason, "toolUse");
			assert.equal(response.content[0].name, name);
			const text = `Persisted by OMP: ${name}`;
			history.push(response, toolResult(id, text));
			const result = client.callTool({ name, arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) });
			const followup = registered.streamSimple(model, { ...captureContext, messages: history.slice() }, multiOptions).result();
			const delivered = await result;
			assert.ok(!delivered.isError);
			assert.equal(delivered.content[0].text, text);
			saved[i].resolve();
			response = await followup;
		}
	});
	assert.equal(response.stopReason, "stop");
	assert.equal(response.content[0]?.text, "Done.");
	assert.equal(queries.length, multiBefore + 1);

	const cold = await expectDenied([toolRequest("toolu_capture_cold_read")],
		{ ...captureContext, messages: history }, captureOptions("capture-cold-denial"));
	assert.ok(cold.options.resume, "a cold tool-result tail rebuilds with the capture policy");
	assert.match(cold.input[0].text, /Continue the task/);

	const rewriteOptions = captureOptions("capture-rewrite-denial");
	const rewriteId = "toolu_capture_rewrite_learn";
	messages = async function* (closed) {
		yield request(use("learn", rewriteId));
		await closed;
	};
	const parkedCall = await registered.streamSimple(model, captureContext, rewriteOptions).result();
	assert.equal(parkedCall.stopReason, "toolUse");
	const parkedQuery = queries.at(-1);
	const rewritten = {
		...captureContext,
		messages: [{ role: "user", content: "Compacted prefix", historyRewriteAt: 2, timestamp: 2 }, parkedCall, toolResult(rewriteId, "Saved before rebuild")],
	};
	const replacement = await expectDenied([toolRequest("toolu_capture_replacement_read")], rewritten, rewriteOptions);
	assert.equal(parkedQuery.closed, true);
	assert.ok(replacement.options.resume);
	assert.notEqual(replacement.options.resume, parkedQuery.options.sessionId);
	assert.equal(__test.getSharedSession(rewriteOptions.sessionId), null, "drop the rebuilt private mirror");

	const pasted = { role: "user", content: original, timestamp: 5 };
	const ordinary = await run([toolRequest("toolu_regular_read"), success("No retries")],
		{ ...captureContext, messages: [...history, response, pasted] }, multiOptions);
	assert.equal(ordinary.stopReason, "toolUse", "neither quoted capture text nor earlier capture history restricts new user turns");
	assert.equal(ordinary.content[0]?.name, "read");
}
console.log("ok   private Auto-Learn captures allow persistence rounds and stop on other tools, even after a rebuild");

const notices = [];
await parent.extensions[0].handlers.get("session_start")[0]({ type: "session_start" }, {
	model, ui: { notify: (message, level) => notices.push({ message, level }) },
});

// A failed SDK query must not poison the next fresh query on the same top-level
// context. In particular, an old reset-time message must not override a new answer.
for (const error of [
	"You've hit your session limit · resets 11:30pm (Europe/Budapest)",
	"Temporary upstream error",
]) {
	// The real stream sends the refusal as assistant text before the error result;
	// only the plan-limit refusal must be dropped from the failed turn's content
	// so OMP can retry it (committed text makes a failed turn non-replayable).
	const planLimit = error.includes("session limit");
	const resetsAt = Math.floor(Date.now() / 1000) + 3600;
	const rejected = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", utilization: 1.11, resetsAt } };
	const streamed = planLimit ? [rejected, assistant(error), rejected] : [];
	notices.length = 0;
	const failed = await run([...streamed, { type: "result", subtype: "error_during_execution", is_error: true, errors: [error] }]);
	assert.equal(failed.stopReason, "error");
	if (planLimit) {
		assert.deepEqual(failed.content, [], "the streamed refusal text is not kept as assistant output");
		assert.ok(failed.errorMessage.startsWith(error), "the original error stays visible");
		assert.match(failed.errorMessage, /Claude usage limit reached/);
		assert.ok(failed.errorMessage.includes(new Date(resetsAt * 1000).toISOString()), "OMP receives Claude's reset time");
		assert.deepEqual(notices, [], "OMP gets the failed turn without duplicate extension notifications");
	} else {
		assert.equal(failed.errorMessage, error);
	}
	const recovered = await run([assistant("NEW SUCCESSFUL ANSWER"), success("NEW SUCCESSFUL ANSWER")]);
	assert.equal(recovered.stopReason, "stop", "an earlier query error must not override a new successful query");
	assert.equal(recovered.errorMessage, undefined);
	assert.equal(recovered.content.map((block) => block.text ?? "").join(""), "NEW SUCCESSFUL ANSWER");
}
const blockedTurn = await run([overage, assistant("must not continue"), success("must not continue")]);
assert.equal(blockedTurn.stopReason, "error");
assert.match(blockedTurn.errorMessage, /Extra Usage/);
const afterBlock = await run([assistant("PLAN AVAILABLE AGAIN"), success("PLAN AVAILABLE AGAIN")]);
assert.equal(afterBlock.stopReason, "stop", "a prior Extra Usage stop must not preempt a new query");
assert.equal(afterBlock.errorMessage, undefined);
assert.equal(afterBlock.content.map((block) => block.text ?? "").join(""), "PLAN AVAILABLE AGAIN");
console.log("ok   fresh queries recover from previous limit, upstream and Extra Usage errors");

// Only the streamed refusal is dropped from a plan-limited turn. Real replies stay,
// even when they are a fragment of the error text or mention a limit themselves.
{
	const refusal = "You've hit your session limit \u00b7 resets 11:30pm (Europe/Budapest)";
	const kept = ["hit", "The session limit in auth.ts is 30 minutes."];
	const blocks = [...kept, refusal].map((text) => ({ type: "text", text }));
	const failed = await run([{ type: "assistant", message: { content: blocks } },
		{ type: "result", subtype: "error_during_execution", is_error: true, errors: [refusal] }]);
	assert.equal(failed.stopReason, "error");
	assert.deepEqual(failed.content.map((block) => block.text), kept);
}
console.log("ok   a plan-limit failure drops the refusal text and keeps real replies");

// OMP compacts between a tool call and its result. Claude must see the new
// context, not keep growing the SDK query that issued the tool call.
{
	const { sessionPath } = await import("../src/session-extend.ts");
	const options = { sessionId: "compact-during-tool", cwd: agentDir };
	const ancient = { role: "user", content: "OLD HISTORY TO DISCARD", timestamp: 1 };
	const start = { ...context, messages: [ancient, { role: "user", content: "START TOOL CALL", timestamp: 2 }] };
	messages = async function* (closed) {
		yield { type: "assistant", message: { content: [
			{ type: "tool_use", id: "toolu_first", name: "mcp__custom-tools__read", input: {} },
			{ type: "tool_use", id: "toolu_last", name: "mcp__custom-tools__read", input: {} },
		] } };
		await closed;
		throw new Error("retired process exited");
	};
	const call = await registered.streamSimple(model, start, options).result();
	assert.equal(call.stopReason, "toolUse");
	const oldQuery = queries.at(-1);
	for (const handler of parent.extensions[0].handlers.get("session_compact")) {
		await handler({ type: "session_compact", fromExtension: false }, { sessionManager: { getSessionId: () => options.sessionId } });
	}
	const compacted = { role: "user", content: "COMPACTED HISTORY", attribution: "agent", historyRewriteAt: 2, timestamp: 3 };
	const result = (id, text) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text }], timestamp: 3 });
	const steer = { role: "user", content: "KEEP THIS STEER", timestamp: 4 };
	const rewritten = { ...context, messages: [compacted, call, result("toolu_first", "FIRST RESULT"), steer, result("toolu_last", "LAST RESULT")] };
	messages = [assistant("CONTINUED"), success("CONTINUED")];
	const continued = registered.streamSimple(model, rewritten, options);
	assert.equal(oldQuery.closed, true, "must not hand results back to the SDK query with stale history");
	const newQuery = queries.at(-1);
	assert.ok(newQuery.options.resume, "resume a mirror built from the compacted context");
	assert.notEqual(newQuery.options.resume, oldQuery.options.resume, "the old process may still be writing");
	assert.equal((await continued.result()).content[0]?.text, "CONTINUED");
	const mirror = readFileSync(sessionPath(newQuery.options.resume, options.cwd), "utf8");
	assert.match(mirror, /COMPACTED HISTORY/);
	assert.match(mirror, /FIRST RESULT/);
	assert.match(mirror, /LAST RESULT/);
	assert.match(mirror, /KEEP THIS STEER/);
	assert.doesNotMatch(mirror, /no tool result recorded/);
	assert.doesNotMatch(mirror, /OLD HISTORY TO DISCARD/);
	await new Promise(setImmediate);
}
console.log("ok   in-turn compaction replaces the live SDK query and retains every tool result");
{
	const { sessionPath } = await import("../src/session-extend.ts");
	const old = { role: "user", content: "old fixture", timestamp: 1 };
	const redacted = { ...old, content: "new fixture" };
	const prompt = { role: "user", content: "continue this conversation", timestamp: 2 };
	const original = { ...context, messages: [old, prompt] };
	for (const [suffix, next] of [
		["reuse", []],
		["extend", [{ role: "user", content: "intervening message", timestamp: 3 }]],
	]) {
		const options = { sessionId: `redacted-fresh-turn-${suffix}`, cwd: agentDir };
		const answer = await run([success("initial")], original, options);
		const followup = { ...context, messages: [redacted, prompt, answer, ...next, { ...prompt, timestamp: 4 }] };
		assert.equal((await run([success("continued")], followup, options)).stopReason, "stop");
		const mirror = readFileSync(sessionPath(queries.at(-1).options.resume, options.cwd), "utf8");
		assert.match(mirror, /new fixture/);
		assert.doesNotMatch(mirror, /old fixture/);
	}

	for (const rewrite of ["history", "tool arguments"]) {
		const options = { sessionId: `redacted-parked-turn-${rewrite}`, cwd: agentDir };
		messages = async function* (closed) {
			yield toolRequest("toolu_redacted");
			await closed;
		};
		const call = await registered.streamSimple(model, original, options).result();
		assert.equal(call.stopReason, "toolUse");
		const parked = queries.at(-1);
		const previous = rewrite === "history" ? redacted : old;
		const toolAssistant = rewrite === "history" ? call : { ...call, content: call.content.map((block) =>
			block.type === "toolCall" ? { ...block, arguments: { intent: "new tool input" } } : block
		) };
		const filtered = { ...context, messages: [previous, prompt, toolAssistant, toolResult("toolu_redacted", "approved output")] };
		messages = [success("continued")];
		const continued = registered.streamSimple(model, filtered, options);
		assert.equal(parked.closed, true, "no tool result can release the old query");
		const replacement = queries.at(-1);
		assert.notEqual(replacement.options.resume, parked.options.resume);
		const mirror = readFileSync(sessionPath(replacement.options.resume, options.cwd), "utf8");
		assert.match(mirror, /approved output/);
		if (rewrite === "history") {
			assert.match(mirror, /new fixture/);
			assert.doesNotMatch(mirror, /old fixture/);
		} else assert.match(mirror, /new tool input/);
		assert.equal((await continued.result()).stopReason, "stop");
	}
}
console.log("ok   changed outbound history replaces stale mirrors and parked tool rounds");

const oneShot = await run([overage, assistant("must not continue"), success("must not continue")], summaryContext);
assert.equal(oneShot.stopReason, "error");
assert.match(oneShot.errorMessage, /Extra Usage/);
assert.deepEqual(queries.at(-1).delivered, ["rate_limit_event"]);
assert.equal(queries.at(-1).closed, true);
console.log("ok   one-shot Extra Usage stops before subsequent response messages");
assert.deepEqual(queries.at(-1).options.settingSources, ["user"], "a login from the user's settings also works for one-shot calls");
assert.equal(queries.at(-1).options.settings.disableAllHooks, true, "without running the user's hooks");
console.log("ok   one-shot calls use the user's login settings, not their hooks");

{
	const literal = "/fixture @notes.txt";
	const summary = { ...summaryContext, messages: [{ role: "user", content: literal, timestamp: 1 }] };
	assert.equal((await run([success("literal input")], summary)).stopReason, "stop");
	assert.equal(queries.at(-1).input, literal);
	assert.equal(queries.at(-1).options.verbatimPrompts, true);
}

const ask = parent.extensions[0].tools.get("AskClaude").definition;
assert.equal(ask.approval, "read");
const askContext = {
	cwd: process.env.PI_CODING_AGENT_DIR,
	model: { provider: "openai-codex" },
	sessionManager: { getSessionId: () => "ask-test", getSessionFile: () => "fixture.jsonl" },
	getSystemPrompt: () => ["You are omp's trusted coding assistant.\n\n⁂ Runtime\n# Skills & Rules\n- audit: fixture skill"],
};
const { Settings, withActiveSettings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
const askSettings = Settings.isolated({ "secrets.enabled": false });
async function startBinding(binding, ctx, settings = askSettings) {
	for (const handler of binding.extensions[0].handlers.get("session_start")) {
		await withActiveSettings(settings, () => handler({ type: "session_start" }, ctx));
	}
}
const { ExtensionRunner } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/runner");
const { SessionManager } = await import("@oh-my-pi/pi-coding-agent/session/session-manager");
async function hostBinding(binding, manager, identity, settings = askSettings) {
	const runner = new ExtensionRunner(binding.extensions, binding.runtime, manager.getCwd(), manager, registry,
		undefined, settings, undefined, undefined, identity);
	await runner.emit({ type: "session_start" });
	return {
		runner,
		binding,
		options: {
			cwd: manager.getCwd(),
			sessionId: manager.getSessionId(),
			providerSessionState: new Map(),
			onPayload: runner.emitBeforeProviderRequest.bind(runner),
		},
	};
}
await startBinding(parent, askContext);
{
	const { readdirSync } = await import("node:fs");
	const { sessionPath } = await import("../src/session-extend.ts");
	const opus = registry.find("claude-bridge", "claude-opus-5-5");
	assert.ok(opus);
	const resultMarker = "completed settings-round result";
	const park = async (options, id, reminder, closeInput = false) => {
		messages = async function* (_, input) {
			if (closeInput) await input.return();
			const { mcpServers } = queries.at(-1).options;
			yield toolRequest(id);
			if (reminder) {
				const { value } = await input.next();
				assert.deepEqual(value.message.content, reminder.content);
				void input.next(); // Advancing the SDK reader acknowledges the reminder write.
				yield { type: "user", isReplay: true, uuid: value.uuid };
			}
			const result = await withToolClient(mcpServers["custom-tools"], (client) =>
				client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
			yield success(result.content[0]?.text);
		};
		const call = await registered.streamSimple(opus, context, { ...options, reasoning: "high" }).result();
		assert.equal(call.stopReason, "toolUse");
		return { ...context, messages: [...context.messages, call, toolResult(id, resultMarker)] };
	};
	for (const change of ["model", "thinking-display", "limit"]) {
		const options = { cwd: agentDir, sessionId: `parked-settings-${change}` };
		const continuation = await park(options, `toolu_${change}`);
		const parked = queries.at(-1);
		messages = [success("continued on new settings")];
		const selected = change === "model" ? model : opus;
		const stream = registered.streamSimple(selected, continuation, {
			...options, reasoning: "high", hideThinkingSummary: change === "thinking-display",
			maxTokens: change === "limit" ? 128 : undefined,
		});
		const answer = await stream.result();
		assert.equal(answer.content[0]?.text, "continued on new settings", answer.errorMessage);
		assert.ok(parked.closed);
		const next = queries.at(-1).options;
		if (change === "model") assert.match(next.model, /^claude-haiku-5-5(?:\[1m\])?$/);
		else if (change === "limit") assert.equal(next.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "128");
		else assert.deepEqual(next.thinking, { type: "adaptive", display: "omitted" });
		assert.ok(next.resume);
		const mirror = readFileSync(sessionPath(next.resume, options.cwd), "utf8");
		assert.equal(mirror.split(resultMarker).length, 2);
		assert.doesNotMatch(mirror, /no tool result recorded/);
	}

	{
		const options = { cwd: agentDir, sessionId: "deferred-image", reasoning: "medium" };
		const continuation = await park(options, "toolu_deferred_image", undefined, true);
		const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		continuation.messages.push({ role: "user", content: [image], timestamp: 3 });
		messages = [success("image received")];
		const answer = await registered.streamSimple(opus, continuation, options).result();
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		const replay = queries.at(-1);
		assert.equal(replay.options.effort, "medium");
		assert.deepEqual(replay.input, [{ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } }]);
	}

	{
		const options = { cwd: agentDir, sessionId: "saved-effort-reminder", reasoning: "medium" };
		const reminder = { role: "developer", attribution: "agent", content: [{ type: "text", text: "10 todo items still open." }], timestamp: 3 };
		const continuation = await park(options, "toolu_reminder", reminder);
		continuation.messages.push(reminder);
		messages = [success("unexpected replacement query")];
		const answer = await registered.streamSimple(opus, continuation, options).result();
		assert.equal(answer.content[0]?.text, resultMarker, answer.errorMessage);
	}

	{
		const options = { cwd: agentDir, sessionId: "saved-effort-change", reasoning: "medium" };
		const continuation = await park(options, "toolu_saved_effort");
		const parked = queries.at(-1);
		const count = queries.length;
		messages = [success("unexpected replacement query")];
		const answer = await registered.streamSimple(opus, continuation, options).result();
		assert.equal(answer.content[0]?.text, resultMarker, answer.errorMessage);
		assert.equal(queries.length, count, "the completed tool result must reach the original query");
		assert.deepEqual(parked.settings, [{ effortLevel: "medium" }]);

		const mirrorId = parked.options.sessionId ?? parked.options.resume;
		const mirrorFile = sessionPath(mirrorId, options.cwd);
		writeFileSync(mirrorFile, JSON.stringify({ type: "marker", sessionId: mirrorId, note: "kept-across-effort-change" }) + "\n");
		messages = [success("next prompt")];
		const follow = await registered.streamSimple(opus, {
			...continuation,
			messages: [...continuation.messages, answer, { role: "user", content: "Next?", timestamp: 4 }],
		}, options).result();
		assert.equal(follow.content[0]?.text, "next prompt", follow.errorMessage);
		assert.equal(queries.at(-1).options.effort, "medium");
		assert.equal(queries.at(-1).options.resume, mirrorId);
		assert.match(readFileSync(mirrorFile, "utf8"), /kept-across-effort-change/);
	}

	const { runner, options } = await hostBinding(await bind(), SessionManager.inMemory(agentDir));
	const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
	const beforeFiles = readdirSync(projects, { recursive: true }).sort();
	try {
		const capped = { ...options, maxTokens: 256, reasoning: "low" };
		const round = await park(capped, "toolu_limit");
		const child = queries.at(-1);
		const refused = await registered.streamSimple(opus, round, { ...capped, maxTokens: 512 }).result();
		assert.match(refused.errorMessage, /cannot change maxTokens/);
		assert.equal(child.closed, false);
		assert.equal((await registered.streamSimple(opus, round, capped).result()).content[0]?.text, resultMarker);
		assert.equal(queries.at(-1), child);
		const continuation = await park(options, "toolu_unsaved_effort");
		const parked = queries.at(-1);
		const count = queries.length;
		const answer = await registered.streamSimple(opus, continuation, { ...options, reasoning: "medium" }).result();
		assert.equal(answer.content[0]?.text, resultMarker, answer.errorMessage);
		assert.deepEqual(parked.settings, [{ effortLevel: "medium" }]);
		assert.equal(queries.length, count);
		assert.deepEqual(readdirSync(projects, { recursive: true }).sort(), beforeFiles);
	} finally {
		await runner.emit({ type: "session_shutdown" });
	}
}
console.log("ok   live effort changes preserve saved and unsaved tool rounds and deferred images");
{
	// An in-memory session keeps its idle query for the next prompt. A hidden context
	// message after the user's prompt is part of that prompt, not a reason to leave.
	const { runner, options } = await hostBinding(await bind(), SessionManager.inMemory(agentDir));
	try {
		const followUpSent = Promise.withResolvers();
		messages = async function* (closed, input) {
			yield success("first answer");
			followUpSent.resolve((await input.next()).value?.message.content);
			yield success("second answer");
			await closed;
		};
		const opus = registry.find("claude-bridge", "claude-opus-5-5");
		const first = await registered.streamSimple(opus, context, { ...options, reasoning: "high" }).result();
		assert.equal(first.content[0]?.text, "first answer", first.errorMessage);
		const count = queries.length;
		const hidden = { role: "developer", content: [{ type: "text", text: "<memories>warm recall</memories>" }], attribution: "agent", timestamp: 4 };
		const turn = { ...context, messages: [...context.messages, first, { role: "user", content: "warm follow-up", timestamp: 3 }, hidden] };
		const second = await registered.streamSimple(opus, turn, { ...options, reasoning: "medium" }).result();
		assert.equal(second.content[0]?.text, "second answer", second.errorMessage);
		assert.deepEqual(queries.at(-1).settings, [{ effortLevel: "medium" }]);
		assert.equal(queries.length, count, "the follow-up reuses the idle query");
		const sent = await followUpSent.promise;
		const sentText = typeof sent === "string" ? sent : sent.map((block) => block.text).join("\n\n");
		assert.equal(sentText, "warm follow-up\n\n<memories>warm recall</memories>");
	} finally {
		await runner.emit({ type: "session_shutdown" });
	}
}
console.log("ok   an idle in-memory query takes the user's prompt and its hidden context together");
{
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const configPath = join(cwd, "claude-bridge.json");
	const original = readFileSync(configPath, "utf8");
	const sessions = [];
	const bindings = [];
	const payloads = [];
	try {
		for (const window of ["1m", "200k"]) {
			const config = JSON.parse(original);
			config.provider = { ...config.provider, contextWindow: window };
			writeFileSync(configPath, JSON.stringify(config));
			const observer = {
				path: "fixture-model-observer", resolvedPath: "fixture-model-observer", error: null,
				factory: (pi) => pi.on("before_provider_request", ({ payload }) => { payloads.push(payload); }),
			};
			const binding = await bindPreparedExtensions([...prepared, observer], cwd);
			bindings.push(binding);
			sessions.push(await hostBinding(binding, SessionManager.create(cwd, join(agentDir, `journal-window-${window}`))));
		}
		for (const [i, cliModel] of [`${model.id}[1m]`, model.id].entries()) {
			applyExtensionProviders(bindings[1 - i]);
			messages = [success("first dispatch")];
			const apiKey = await registry.getApiKey(model);
			const answer = await streamSimple(model, context, { ...sessions[i].options, apiKey }).result();
			assert.equal(answer.content[0]?.text, "first dispatch", answer.errorMessage);
			assert.equal(queries.at(-1).options.model, cliModel, "the initiating session still chooses the SDK model");
		}
		assert.deepEqual(payloads, [{ requestedModel: model.id }, { requestedModel: model.id }]);
	} finally {
		for (const { runner } of sessions) await runner.emit({ type: "session_shutdown" });
		applyExtensionProviders(parent);
		writeFileSync(configPath, original);
	}
}
console.log("ok   first provider hooks report the requested model without borrowing another session's window");
{
	let hookCalls = 0;
	const replacePayload = (pi) => pi.on("before_provider_request", () => {
		hookCalls++;
		return { fixture: "replacement payload" };
	});
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const replacement = { path: "fixture-payload-replacer", resolvedPath: "fixture-payload-replacer", factory: replacePayload, error: null };
	const binding = await bindPreparedExtensions([replacement, ...prepared], cwd);
	const { runner, options } = await hostBinding(binding, SessionManager.create(cwd, join(agentDir, "journal-provider-replacement")));
	try {
		let history = { ...context, messages: [...answeredHistory("persisted fixture"), ...context.messages] };
		const before = queries.length;
		let dispatches = 0;
		const request = { ...options, sessionId: "overridden-provider-key",
			onPayload: (...args) => {
				assert.equal(queries.length, before + dispatches, "notify before the SDK starts the request");
				dispatches++;
				return options.onPayload(...args);
			},
		};
		for (const text of ["first", "second"]) {
			const answer = await run([success(text)], history, request);
			assert.equal(answer.stopReason, "stop", answer.errorMessage);
			assert.equal(answer.content[0].text, text);
			assert.ok(queries.at(-1).options.resume);
			history = { ...history, messages: [...history.messages, answer, { role: "user", content: "next fixture", timestamp: 2 }] };
		}
		assert.equal(dispatches, 2);
		assert.equal(hookCalls, 2);
	} finally {
		await runner.emit({ type: "session_shutdown" });
	}
}
{
	const { createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
	const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	for (const [kind, text] of [
		["customSystemPrompt", "# Personality\nCLI prompt: keep this exact fixture\n⁂ Runtime\n# Skills & Rules\nOrdinary custom text"],
		["systemPrompt", "SDK fixed prompt: keep this exact fixture"],
		["systemPrompt", ["SDK fixed prompt: keep every block", projectlessSubagent, "Do not edit files"]],
	]) {
		const { session } = await createAgentSession({
			cwd, agentDir: cwd, model, modelRegistry: registry, authStorage: auth, [kind]: text,
			sessionManager: SessionManager.create(cwd, join(agentDir, `journal-${kind}`)),
			settings: Settings.isolated({ "secrets.enabled": false }),
			preloadedPreparedExtensions: prepared, disableExtensionDiscovery: true, cacheWarming: "off",
			deferStartupModelCacheHydration: true, deferInteractiveStartupWork: true, deferRetryFallbackValidation: true,
		});
		try {
			await initializeExtensions(session, { reportSendError: (_, error) => { throw error; }, reportRuntimeError: (error) => { throw error; } });
			messages = [success("agent path")];
			const before = queries.length;
			await session.prompt("fixture conversation");
			assert.equal(queries.length, before + 1);
			const sdk = queries.at(-1).options;
			assert.equal(sdk.systemPrompt.append.split([text].flat().join("\n\n")).length, 2, "custom text is forwarded verbatim once");
			assert.equal(sdk.plugins, undefined, "the custom head is not an output style");
			const tools = await withToolClient(sdk.mcpServers["custom-tools"], (client) => client.listTools());
			assert.ok(tools.tools.some((tool) => tool.name === "read"));
		} finally {
			await session.dispose();
		}
	}
	// A subagent session (the task tool adds the block this way) whose hook removes the project block.
	const dropProject = (pi) => pi.on("before_agent_start", ({ systemPrompt }) => ({
		systemPrompt: [...systemPrompt.filter((block) => !block.startsWith("<project-context>")), "PRIVATE EXTENSION LINE"],
	}));
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, model, modelRegistry: registry, authStorage: auth,
		systemPrompt: (blocks) => [...blocks, projectlessSubagent],
		skills: [{ name: "audit", description: "fixture skill", filePath: join(cwd, "audit", "SKILL.md"), baseDir: join(cwd, "audit"), source: "user" }],
		sessionManager: SessionManager.create(cwd, join(agentDir, "journal-projectless")),
		settings: Settings.isolated({ "secrets.enabled": false }),
		preloadedPreparedExtensions: [...prepared, { path: "fixture-drop-project", resolvedPath: "fixture-drop-project", factory: dropProject, error: null }],
		disableExtensionDiscovery: true, cacheWarming: "off",
		deferStartupModelCacheHydration: true, deferInteractiveStartupWork: true, deferRetryFallbackValidation: true,
	});
	try {
		await initializeExtensions(session, { reportSendError: (_, error) => { throw error; }, reportRuntimeError: (error) => { throw error; } });
		messages = [success("projectless subagent")];
		const before = queries.length;
		await session.prompt("fixture task");
		assert.equal(queries.length, before + 1);
		assert.ok(!session.systemPrompt.some((block) => block.startsWith("<project-context>")), "the hook removed the project block");
		assertProjectlessProjection();
	} finally {
		await session.dispose();
	}
	await run([success("utility path")], summaryContext);
	assert.equal(queries.at(-1).options.systemPrompt, "Summarize the input.");
	assert.equal(queries.at(-1).options.mcpServers, undefined);
}
{
	const { buildSystemPrompt } = await import("@oh-my-pi/pi-coding-agent/system-prompt");
	const configPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const original = readFileSync(configPath, "utf8");
	const config = JSON.parse(original);
	config.provider = { ...config.provider, forward: { capabilities: false, projectContext: false, appendText: false } };
	try {
		writeFileSync(configPath, JSON.stringify(config));
		const provider = providerFor(await bind());
		const { systemPrompt } = await buildSystemPrompt({
			cwd: agentDir, personality: "none", skills: [], rules: [], alwaysApplyRules: [],
			contextFiles: [{ path: join(agentDir, "fixture.md"), content: "# Personality\nProject tone notes" }],
			appendSystemPrompt: "# Skills & Rules\nAppend formatting notes",
		});
		const result = await run([success("policy preserved")], {
			...context, systemPrompt,
			messages: [{ role: "user", content: "Check the prompt projection.", timestamp: 1 }],
		}, { sessionId: "prompt-projection-policy", cwd: agentDir }, provider);
		assert.equal(result.stopReason, "stop");
		const turn = queries.at(-1).options;
		assert.equal(turn.systemPrompt.append, undefined);
		assert.equal(turn.plugins, undefined, "disabled project text must not become a persona style");
	} finally {
		writeFileSync(configPath, original);
	}
}
console.log("ok   disabled project and append text do not become harness sections or a persona style");
{
	const configPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const original = readFileSync(configPath, "utf8");
	const withForward = async (forward) => {
		const config = JSON.parse(original);
		config.provider = { ...config.provider, forward };
		writeFileSync(configPath, JSON.stringify(config));
		return bind();
	};
	const recall = "<memories>\nRecalled facts\n\n- RECALL FIXTURE\n</memories>";
	const head = (docs) => `You are omp's trusted coding assistant.\n\n⁂ Runtime\n# Internal URLs\n- agent://peers\n\n# Tool Commands\n${docs}\n\n⁂ Tool Policy\nharness`;
	const project = "<project-context>PROJECT FIXTURE</project-context>\n\n<critical>\n- x\n</critical>\n\n" +
		`# Memory\nThis agent has long-term memory.\n\n<mental_models>\nPRIVATE MODEL\n</mental_models>\n\n${recall}`;
	try {
		// Capabilities are on by default and don't bring disabled project text along.
		const enabled = providerFor(await withForward({ projectContext: false, appendText: false }));
		await run([success("ok")], { ...context, systemPrompt: [head("DOCS"), project] }, { sessionId: "capabilities-on", cwd: agentDir }, enabled);
		let append = queries.at(-1).options.systemPrompt.append;
		assert.match(append, /agent:\/\/peers[\s\S]*DOCS[\s\S]*RECALL FIXTURE/);
		assert.doesNotMatch(append, /PROJECT FIXTURE|harness|__bash/, "no disabled text, and no pointer to a tool the turn lacks");

		const quiet = await withForward({ capabilities: false, memories: false });
		await run([success("ok")], { ...context, systemPrompt: [head("DOCS"), project] }, { sessionId: "recall-off", cwd: agentDir }, providerFor(quiet));
		append = queries.at(-1).options.systemPrompt.append;
		assert.match(append, /PROJECT FIXTURE/);
		assert.doesNotMatch(append, /RECALL FIXTURE|DOCS/);

		// A fixed SDK prompt has no project block; OMP still promotes the recall after it.
		const fixed = ["FIXED SDK PROMPT", recall];
		const host = await hostBinding(quiet, SessionManager.create(agentDir, join(agentDir, "journal-fixed-prompt")));
		host.runner.initialize({}, { getSystemPrompt: () => fixed });
		try {
			await run([success("ok")], { ...context, systemPrompt: fixed }, host.options, providerFor(quiet));
			assert.equal(queries.at(-1).options.systemPrompt.append, "FIXED SDK PROMPT");
		} finally {
			await host.runner.emit({ type: "session_shutdown" });
		}

		// An unsaved conversation has no transcript to resume: OMP updating its tool commands, or a
		// change Claude is never sent, must not end it.
		for (const forward of [{ capabilities: false }, {}]) {
			const unsaved = await withForward(forward);
			const provider = providerFor(unsaved);
			const { runner, options } = await hostBinding(unsaved, SessionManager.inMemory(agentDir));
			try {
				let delivered;
				messages = async function* (closed, input) {
					yield success("first answer");
					await input.next();
					yield { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_docs", name: "mcp__custom-tools__read", input: {} }] } };
					delivered = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
						client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
					yield success("second answer");
					await closed;
				};
				const send = (docs, messages) => provider.streamSimple(model, { ...context, systemPrompt: [head(docs), project], messages }, options).result();
				const first = await send("DOCS", context.messages);
				assert.equal(first.content[0]?.text, "first answer", first.errorMessage);
				const count = queries.length;
				const followUp = [...context.messages, first, { role: "user", content: "follow-up", timestamp: 3 }];
				const call = await send("NEW DOCS", followUp);
				assert.equal(call.stopReason, "toolUse", call.errorMessage);
				const second = await send("NEWER DOCS", [...followUp, call, toolResult("toolu_docs", "docs result")]);
				assert.equal(second.content[0]?.text, "second answer", second.errorMessage);
				assert.equal(delivered.content[0]?.text, "docs result");
				assert.equal(queries.length, count, "the prompt and the tool result reach the running query");
			} finally {
				await runner.emit({ type: "session_shutdown" });
			}
		}

		const delegation = { ...askContext, getSystemPrompt: () => [head("DOCS"), project, recall],
			sessionManager: { ...askContext.sessionManager, getBranch: () => [] } };
		await startBinding(parent, delegation);
		messages = [success("delegated")];
		const answer = await ask.execute("recall", { prompt: "test", isolated: true }, undefined, undefined, delegation);
		assert.equal(answer.content[0].text, "delegated");
		append = queries.at(-1).options.systemPrompt.append;
		assert.match(append, /PROJECT FIXTURE/);
		assert.doesNotMatch(append, /RECALL FIXTURE|PRIVATE MODEL|DOCS|agent:\/\/peers/);
	} finally {
		writeFileSync(configPath, original);
		await startBinding(parent, askContext);
	}
}
console.log("ok   recall and capabilities obey their switches in every prompt shape, and AskClaude gets neither");
{
	const literal = "/fixture @notes.txt";
	messages = [success("literal input")];
	const answer = await ask.execute("literal", { prompt: literal, isolated: true }, undefined, undefined, askContext);
	assert.equal(answer.content[0].text, "literal input");
	assert.equal(queries.at(-1).input, literal);
	assert.equal(queries.at(-1).options.verbatimPrompts, true);
}
{
	const invoke = (signal) => ask.execute("cancelled", { prompt: "test cancellation", isolated: true }, signal, undefined, askContext);
	const before = queries.length;
	const preAborted = await invoke(AbortSignal.abort());
	assert.equal(preAborted.isError, true);
	assert.equal(preAborted.details.error, true);
	assert.match(preAborted.content[0].text, /cancelled/i);
	assert.equal(queries.length, before, "a pre-aborted delegation never opens a query");

	const partial = { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "PARTIAL WORK" } } };
	for (const batch of [[], [partial]]) {
		const waiting = Promise.withResolvers();
		messages = async function* (closed) {
			yield* batch;
			waiting.resolve();
			await closed;
		};
		const controller = new AbortController();
		const answer = invoke(controller.signal);
		await waiting.promise;
		controller.abort();
		assert.equal(queries.at(-1).closed, true, "abort closes the stuck iterator without waiting on interrupt");
		const result = await answer;
		assert.equal(result.isError, true);
		assert.equal(result.details.error, true);
		assert.match(result.content[0].text, /cancelled/i);
		assert.doesNotMatch(result.content[0].text, /PARTIAL WORK/);
	}
	messages = [partial];
	const incomplete = await invoke(undefined);
	assert.equal(incomplete.isError, true);
	assert.equal(incomplete.details.error, true);
	assert.match(incomplete.content[0].text, /terminal result/);
}
console.log("ok   AskClaude does not spawn when cancelled, closes blocked work, and rejects partial EOF");
{
	const interval = globalThis.setInterval;
	let tick;
	messages = async function* () {
		yield { type: "assistant", message: { content: [{
			type: "tool_use", id: "toolu_checklist", name: "TodoWrite",
			input: { todos: [null, { status: "in_progress", content: 42 }, { status: "pending", content: "Review fixture notes" }] },
		}] } };
		tick();
		yield success("review complete");
	};
	const status = [];
	let answer;
	try {
		globalThis.setInterval = (update, delay) => {
			tick = update;
			return interval(update, delay);
		};
		answer = ask.execute("checklist", { prompt: "Review the fixture", isolated: true }, undefined,
			(update) => status.push(update.content[0].text), askContext);
	} finally {
		globalThis.setInterval = interval;
	}
	const result = await answer;
	assert.ok(status.some((text) => text.endsWith("— Review fixture notes")));
	assert.equal(result.content[0].text, "review complete\n\n[Claude actions: Review fixture notes]");
}
console.log("ok   malformed checklist entries don't interrupt AskClaude progress or its answer");
{
	const file_path = join(askContext.cwd, "src", "nested", "deep", "a.ts");
	messages = [{ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_path", name: "Read", input: { file_path } }] } }, success("read it")];
	const result = await ask.execute("paths", { prompt: "Read the fixture", isolated: true }, undefined, undefined, askContext);
	assert.equal(result.content[0].text, "read it\n\n[Claude actions: Read(src/nested/deep/a.ts)]");
}
console.log("ok   AskClaude shortens action paths against the session's directory, not the process's");
{
	const { wrapRegisteredTool } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper");
	const manager = SessionManager.inMemory(agentDir);
	const { runner } = await hostBinding(parent, manager);
	const tool = wrapRegisteredTool(parent.extensions[0].tools.get("AskClaude"), runner);
	messages = [{ type: "result", subtype: "error_during_execution", errors: ["Delegation failed offline"] }];
	const result = await tool.execute("host-wrapper", { prompt: "test", isolated: true });
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /Delegation failed offline/);
}
console.log("ok   OMP’s registered tool adapter receives a failed AskClaude result");
{
	const { createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
	const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
	const { BUILTIN_LIFECYCLE_SLASH_COMMANDS } = await import("@oh-my-pi/pi-coding-agent/slash-commands/builtin-lifecycle");
	const { wrapRegisteredTool } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper");
	const { setProjectDir } = await import("@oh-my-pi/pi-utils");
	const move = BUILTIN_LIFECYCLE_SLASH_COMMANDS.find((command) => command.name === "move").handle;
	const bridgeDir = process.env.PI_CODING_AGENT_DIR;
	const configPath = join(bridgeDir, "claude-bridge.json");
	const originalConfig = readFileSync(configPath, "utf8");
	const originalCwd = process.cwd();
	const workspace = (name, askClaude) => {
		const cwd = join(agentDir, name);
		mkdirSync(join(cwd, ".omp"), { recursive: true });
		writeFileSync(join(cwd, ".omp", "claude-bridge.json"), JSON.stringify({ askClaude }));
		return cwd;
	};
	const full = workspace("move-full", {});
	const disabled = workspace("move-disabled", { enabled: false });
	const read = workspace("move-read", { allowFullMode: false, defaultMode: "read" });
	const activeModel = { ...model, provider: "offline-fixture", id: "move-fixture", baseUrl: "https://example.invalid" };
	const withSession = async (cwd, approval, check) => {
		setProjectDir(cwd);
		const settings = Settings.isolated({ "secrets.enabled": false, extensions: [source] });
		const sessionManager = SessionManager.create(cwd, join(agentDir, `journal-move-${approval}`));
		const { session } = await createAgentSession({
			cwd, agentDir: bridgeDir, model: activeModel, modelRegistry: registry, authStorage: auth, settings, sessionManager,
			preloadedPreparedExtensions: prepared, cacheWarming: "off",
			deferStartupModelCacheHydration: true, deferInteractiveStartupWork: true, deferRetryFallbackValidation: true,
		});
		try {
			await initializeExtensions(session, { reportSendError: (_, error) => { throw error; }, reportRuntimeError: (error) => { throw error; } });
			const runner = session.extensionRunner;
			const registration = runner.getRegisteredTool("AskClaude");
			assert.equal(registration.definition.approval, approval);
			const tool = wrapRegisteredTool(registration, runner);
			await check(async (destination) => {
				const output = [];
				const result = await move({ name: "move", text: `/move ${destination}`, args: destination }, {
					session, sessionManager, settings, cwd: sessionManager.getCwd(), output: (text) => output.push(text),
				});
				assert.notEqual(result?.failed, true, output.join("\n"));
				assert.equal(sessionManager.getCwd(), destination);
				assert.equal(session.extensionRunner.getRegisteredTool("AskClaude"), registration,
					"/move must keep the original global extension registration");
			}, tool);
		} finally {
			await session.dispose();
		}
	};
	const expectBlocked = async (tool, mode, error) => {
		const before = queries.length;
		const result = await tool.execute("moved", { prompt: "offline move fixture", mode, isolated: true });
		assert.equal(queries.length, before, "blocked delegation must not reach the SDK");
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, error);
	};
	try {
		writeFileSync(configPath, JSON.stringify({ ...JSON.parse(originalConfig), askClaude: { defaultMode: "full" } }));
		messages = [success("offline move answer")];
		await withSession(full, "exec", async (moveTo, tool) => {
			await moveTo(disabled);
			await expectBlocked(tool, "read", /AskClaude is disabled/);
			await moveTo(read);
			await expectBlocked(tool, "full", /full mode is disabled/);
		});
		await withSession(read, "read", async (moveTo, tool) => {
			await moveTo(full);
			await expectBlocked(tool, "full", /full mode is disabled/);
			const result = await tool.execute("moved-default", { prompt: "offline move fixture", isolated: true });
			assert.equal(result.content[0].text, "offline move answer");
			assert.equal(queries.at(-1).options.cwd, full);
			assert.equal(queries.at(-1).options.permissionMode, "dontAsk",
				"a full workspace default cannot elevate a read-tier registration");
		});
	} finally {
		setProjectDir(originalCwd);
		writeFileSync(configPath, originalConfig);
	}
}
console.log("ok   AskClaude uses the destination workspace policy after /move without widening its approval tier");
{
	const firstDir = process.env.CLAUDE_CONFIG_DIR;
	const firstInfo = { apiProvider: "firstParty", apiKeySource: "none", email: "first@example.invalid", subscriptionType: "pro" };
	const secondInfo = { apiProvider: "firstParty", apiKeySource: "none", email: "second@example.invalid", subscriptionType: "max" };
	const limit = (rateLimitType, utilization) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType, utilization } });
	const panel = async (email, rows) => {
		const report = await registered.usage.fetchUsage();
		assert.equal(report?.metadata.email, email);
		assert.deepEqual(report?.limits.map((l) => [l.label, l.amount.usedFraction]), rows);
	};
	const old = Promise.withResolvers();
	const observed = Promise.withResolvers();
	try {
		accountInfo = old.promise;
		messages = async function* () {
			yield limit("seven_day_opus", 0.8);
			observed.resolve();
			yield success("older query");
		};
		const older = registered.streamSimple(model, summaryContext).result();
		await observed.promise;
		await Bun.sleep(5);
		accountInfo = firstInfo;
		await run([limit("five_hour", 0.2), success("first account")], summaryContext);
		old.resolve(secondInfo);
		await older;
		await new Promise(setImmediate);
		await panel("first@example.invalid (pro)", [["5 hours", 0.2]]);

		process.env.CLAUDE_CONFIG_DIR = join(agentDir, "only-ask-profile");
		accountInfo = secondInfo;
		messages = [limit("seven_day", 0.4), success("delegation only")];
		const result = await ask.execute("usage", { prompt: "test", isolated: true }, undefined, undefined, askContext);
		assert.notEqual(result.isError, true);
		await panel("second@example.invalid (max)", [["7 days", 0.4]]);
		process.env.CLAUDE_CONFIG_DIR = firstDir;
		await panel("first@example.invalid (pro)", [["5 hours", 0.2]]);
	} finally {
		old.resolve(undefined);
		process.env.CLAUDE_CONFIG_DIR = firstDir;
		accountInfo = {};
	}
}
console.log("ok   Usage uses each query’s own identity and keeps Claude configuration directories separate");
messages = [success("read-only answer")];
const defaultRead = await ask.execute("read", { prompt: "test", isolated: true }, undefined, undefined, askContext);
assert.equal(defaultRead.details.error, undefined);
assert.equal(queries.at(-1).options.permissionMode, "dontAsk");
assert.equal(queries.at(-1).options.allowDangerouslySkipPermissions, undefined);
assert.ok(queries.at(-1).options.allowedTools.includes("Read"));
assert.equal(queries.at(-1).options.model, "claude-opus-5-6");
assert.equal(queries.at(-1).options.strictMcpConfig, true);
for (const [family, expectedLimit] of [["sonnet", undefined], ["opus-200k", "1"]]) {
	messages = [success("delegated")];
	const result = await ask.execute("family", { prompt: "test", model: family, thinking: "off", isolated: true }, undefined, undefined, askContext);
	assert.equal(result.content[0].text, "delegated");
	const { options } = queries.at(-1);
	assert.equal(options.model, `claude-${family.split("-")[0]}-5-6`);
	assert.equal(options.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, expectedLimit);
	assert.equal(options.effort, "low");
	assert.deepEqual(options.thinking, { type: "adaptive", display: "omitted" });
}
const before = queries.length;
const denied = await ask.execute("full", { prompt: "test", mode: "full", isolated: true }, undefined, undefined, askContext);
assert.equal(denied.isError, true);
assert.equal(denied.details.error, true);
assert.match(denied.content[0].text, /full mode is disabled/);
assert.equal(queries.length, before);
messages = [success("no tools")];
await ask.execute("none", { prompt: "test", mode: "none", isolated: true }, undefined, undefined, askContext);
assert.deepEqual(queries.at(-1).options.tools, []);
assert.equal(queries.at(-1).options.mcpServers, undefined);
assert.ok(!queries.at(-1).options.systemPrompt.append?.includes("mcp__custom-tools__read"));
console.log("ok   restricted defaults and explicit full calls cannot enable permission bypass; none has no resolver");

{
	const bindings = [];
	for (const [name, askClaude] of [
		["disabled", { enabled: false }],
		["restricted", { name: "ProjectAsk", allowFullMode: false }],
	]) {
		const cwd = join(agentDir, name);
		mkdirSync(join(cwd, ".omp"), { recursive: true });
		writeFileSync(join(cwd, ".omp", "claude-bridge.json"), JSON.stringify({ askClaude }));
		bindings.push({ cwd, binding: await bindPreparedExtensions(prepared, cwd) });
	}
	assert.equal(bindings[0].binding.extensions[0].tools.has("AskClaude"), false);
	const { binding, cwd } = bindings[1];
	const tool = binding.extensions[0].tools.get("ProjectAsk").definition;
	assert.equal(tool.approval, "read");
	const ctx = { ...askContext, cwd };
	await startBinding(binding, ctx);
	const count = queries.length;
	const answer = await tool.execute("full-disabled", { prompt: "fixture", mode: "full", isolated: true }, undefined, undefined, ctx);
	assert.equal(answer.isError, true);
	assert.match(answer.content[0].text, /full mode is disabled/);
	assert.equal(queries.length, count);
}
// When OMP cannot supply a session-local catalog, delegation must not offer
// instruction reads or tell Claude it can use them. Other prompt sections survive.
for (const isolated of [false, true]) {
	const delegationContext = {
		...askContext,
		getSystemPrompt: () => [
			"You are omp's trusted coding assistant.\n\n⁂ Runtime\n# Skills & Rules\n- audit: session instruction fixture",
			"<project-context>session project fixture</project-context>",
			"⁂ Role\ncalling subagent fixture\n\n⁂ Coop\nfixture\n\n⁂ Completion\nyour final message is your result",
		],
		sessionManager: { ...askContext.sessionManager, getBranch: () => [] },
	};
	await startBinding(parent, delegationContext);
	messages = [success("delegation without a catalog")];
	const answer = await ask.execute("no-catalog", { prompt: "test", isolated }, undefined, undefined, delegationContext);
	assert.equal(answer.content[0].text, "delegation without a catalog");
	const options = queries.at(-1).options;
	assert.equal(options.mcpServers, undefined);
	assert.ok(!options.allowedTools.includes("mcp__custom-tools__read"));
	assert.doesNotMatch(options.systemPrompt.append, /skill:\/\/|rule:\/\/|session instruction fixture/);
	assert.doesNotMatch(options.systemPrompt.append, /calling subagent fixture|your final message/,
		"a calling subagent's own prompt is not the delegated Claude's");
	assert.match(options.systemPrompt.append, /session project fixture/);
}
console.log("ok   AskClaude omits unscoped instruction reads in shared and isolated delegations");

// Shared delegations must select the mirror belonging to their actual OMP session,
// even when two branches have the same message count and use the same working dir.
const { sessionPath: askMirrorPath } = await import("../src/session-extend.ts");
const askMirrors = new Set();
for (const sessionId of ["omp-a", "omp-b"]) {
	const sharedContext = {
		...askContext,
		getSystemPrompt: () => [],
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => "fixture.jsonl",
			getBranch: () => [{
				type: "message", id: "message-1", parentId: null, timestamp: "2026-11-14T00:00:00.000Z",
				message: { role: "user", content: `history for ${sessionId}`, timestamp: 1 },
			}],
		},
	};
	await startBinding(parent, sharedContext);
	const invoke = () => ask.execute(`shared-${sessionId}`, { prompt: "test", isolated: false }, undefined, undefined, sharedContext);
	messages = [success(`answer for ${sessionId}`)];
	assert.equal((await invoke()).details.error, undefined);
	const mirror = queries.at(-1).options.resume;
	assert.ok(mirror && !askMirrors.has(mirror));
	askMirrors.add(mirror);
	const file = askMirrorPath(mirror, askContext.cwd);
	assert.match(readFileSync(file, "utf8"), new RegExp(`history for ${sessionId}`));
	assert.equal(queries.at(-1).options.forkSession, true);
	rmSync(file);
	assert.equal((await invoke()).details.error, undefined);
	assert.match(readFileSync(askMirrorPath(queries.at(-1).options.resume, askContext.cwd), "utf8"), new RegExp(`history for ${sessionId}`));
	const current = askMirrorPath(queries.at(-1).options.resume, askContext.cwd);
	rmSync(current);
	mkdirSync(current);
	const failed = await invoke();
	assert.equal(failed.details.error, true, "unexpected mirror I/O failures are not treated as absence");
	assert.match(failed.content[0].text, /not a regular file/);
}
console.log("ok   shared delegations keep separate mirrors, rebuild missing files, and surface other I/O failures");
{
	const manager = SessionManager.create(askContext.cwd, join(agentDir, "journal-ask-summaries"));
	const ctx = { ...askContext, sessionManager: manager };
	await startBinding(parent, ctx);
	manager.appendMessage({ role: "user", content: "discarded before compaction", timestamp: 1 });
	const kept = manager.appendMessage({ role: "user", content: "retained journal tail", timestamp: 2 });
	const compacted = manager.appendCompaction("compacted journal summary", undefined, kept, 100);
	manager.appendMessage({ role: "user", content: "discarded on the old branch", timestamp: 3 });
	manager.branchWithSummary(compacted, "branched journal summary");
	manager.appendCustomMessageEntry("fixture", "visible journal note", false);
	manager.appendCustomMessageEntry("fixture", "private journal note", true, undefined, undefined, undefined, true);
	messages = [success("delegation answer")];
	const answer = await ask.execute("summaries", { prompt: "test", isolated: false }, undefined, undefined, ctx);
	assert.equal(answer.content[0].text, "delegation answer");
	const mirror = readFileSync(askMirrorPath(queries.at(-1).options.resume, ctx.cwd), "utf8");
	for (const marker of ["compacted journal summary", "branched journal summary", "retained journal tail", "visible journal note"]) {
		assert.equal(mirror.split(marker).length - 1, 1, marker);
	}
	assert.doesNotMatch(mirror, /discarded before compaction|discarded on the old branch|private journal note/);
}
console.log("ok   shared AskClaude replays OMP journal summaries and eligible custom messages");
{
	const { createSyntheticToolResultMessage } = await import("@oh-my-pi/pi-agent-core");
	const { INTERRUPTED_THINKING_MESSAGE_TYPE } = await import("@oh-my-pi/pi-coding-agent/session/messages");
	const manager = SessionManager.create(askContext.cwd, join(agentDir, "journal-ask-provider-errors"));
	const ctx = { ...askContext, sessionManager: manager };
	await startBinding(parent, ctx);
	const provider = { api: "openai-responses", provider: "openai" };
	// Normal restores drop failed turns. A saved continuity marker can retain
	// a failed turn, in which case the outbound replay policy still applies.
	const retainForContinuity = () => manager.appendCustomMessageEntry(INTERRUPTED_THINKING_MESSAGE_TYPE, "saved continuity note", false);
	manager.appendMessage({ role: "user", content: "first question", timestamp: 1 });
	manager.appendMessage({ ...provider, role: "assistant", timestamp: 2, stopReason: "error",
		stopDetails: { type: "refusal" }, content: [{ type: "text", text: "fixture refusal explanation" }] });
	retainForContinuity();
	manager.appendMessage({ role: "user", content: "second question", timestamp: 3 });
	const call = { type: "toolCall", id: "toolu_provider_error", name: "read", arguments: { path: "fixture.txt" } };
	manager.appendMessage({ ...provider, role: "assistant", timestamp: 4, stopReason: "error", content: [call] });
	retainForContinuity();
	manager.appendMessage(createSyntheticToolResultMessage(call, "error", "fixture upstream error"));
	manager.appendCustomMessageEntry("fixture", "eligible note after failure", false);
	messages = [success("delegation answer")];
	const answer = await ask.execute("provider-errors", { prompt: "test", isolated: false }, undefined, undefined, ctx);
	assert.equal(answer.content[0].text, "delegation answer");
	const mirror = readFileSync(askMirrorPath(queries.at(-1).options.resume, ctx.cwd), "utf8");
	assert.match(mirror, /eligible note after failure/);
	assert.doesNotMatch(mirror, /fixture refusal explanation|fixture upstream error/);
	const results = mirror.trim().split("\n").flatMap((line) => {
		const content = JSON.parse(line).message?.content;
		return Array.isArray(content) ? content.filter((block) => block.type === "tool_result") : [];
	});
	assert.deepEqual(results, [{
		type: "tool_result", tool_use_id: call.id, is_error: true,
		content: "Tool call was not executed because the provider stream ended with an error before the tool could run.",
	}]);
}
console.log("ok   shared AskClaude follows OMP's replay policy for refusals and synthetic provider errors");
{
	const manager = SessionManager.create(askContext.cwd, join(agentDir, "journal-ask-tool-ids"));
	const ctx = { ...askContext, sessionManager: manager };
	await startBinding(parent, ctx);
	const addRound = (ids, time) => {
		manager.appendMessage({ role: "user", content: `tool round ${time}`, timestamp: time });
		manager.appendMessage({ role: "assistant", api: "openai-responses", provider: "openai", timestamp: time + 1,
			content: ids.map((id, i) => ({ type: "toolCall", id, name: "read", arguments: { path: `${time}-${i}` } })),
		});
		for (const [i, id] of ids.entries()) manager.appendMessage(toolResult(id, `result ${time}-${i}`));
	};
	const inspect = async () => {
		messages = [success("delegation answer")];
		const answer = await ask.execute("replay-ids", { prompt: "test", isolated: false }, undefined, undefined, ctx);
		assert.equal(answer.content[0].text, "delegation answer");
		const mirror = queries.at(-1).options.resume;
		const blocks = readFileSync(askMirrorPath(mirror, ctx.cwd), "utf8").trim().split("\n").flatMap((line) => {
			const content = JSON.parse(line).message?.content;
			return Array.isArray(content) ? content : [];
		});
		const calls = blocks.filter((block) => block.type === "tool_use");
		const ids = calls.map((block) => block.id);
		assert.ok(ids.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)), "all replay IDs meet Anthropic's contract");
		assert.equal(new Set(ids).size, ids.length, "distinct calls have distinct IDs");
		assert.deepEqual(
			blocks.filter((block) => block.type === "tool_result").map((block) => [block.tool_use_id, block.content]),
			calls.map((block) => [block.id, `result ${block.input.path}`]),
		);
		assert.equal(calls.find((block) => block.input.path === "1-3").id, "a_b");
		return { mirror, ids };
	};
	addRound([`call_${"a".repeat(40)}|fc_${"b".repeat(40)}`, "a:b", "a/b", "a_b"], 1);
	const initial = await inspect();
	assert.equal(initial.ids.length, 4);
	addRound(["a.b"], 4);
	const extended = await inspect();
	assert.equal(extended.mirror, initial.mirror);
	assert.deepEqual(extended.ids.slice(0, 4), initial.ids);
	assert.equal(extended.ids.length, 5);
}
console.log("ok   replayed tool IDs remain valid, unique, and paired across a cold import and an append");
{
	const manager = SessionManager.create(askContext.cwd, join(agentDir, "journal-ask-pending"));
	const ctx = { ...askContext, sessionManager: manager };
	await startBinding(parent, ctx);
	manager.appendMessage({ role: "user", content: "delegation history", timestamp: 1 });
	const ids = ["toolu_early", "toolu_late"];
	manager.appendMessage({ role: "assistant", provider: "claude-bridge", timestamp: 2,
		content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })),
	});
	const results = async () => {
		messages = [success("delegation answer")];
		const result = await ask.execute("pending-batch", { prompt: "test", isolated: false }, undefined, undefined, ctx);
		assert.equal(result.content[0].text, "delegation answer");
		const file = askMirrorPath(queries.at(-1).options.resume, ctx.cwd);
		const blocks = readFileSync(file, "utf8").trim().split("\n").flatMap((line) => {
			const content = JSON.parse(line).message?.content;
			return Array.isArray(content) ? content : [];
		});
		return blocks.filter((block) => block.type === "tool_result").map((block) => [block.tool_use_id, block.content]);
	};
	// OMP prunes unpaired calls from the branch snapshot before the bridge sees it.
	assert.deepEqual(await results(), []);
	manager.appendMessage(toolResult(ids[0], "first actual result"));
	assert.deepEqual(await results(), [[ids[0], "first actual result"]]);
	manager.appendMessage(toolResult(ids[1], "second actual result"));
	assert.deepEqual(await results(), [[ids[0], "first actual result"], [ids[1], "second actual result"]]);
}
console.log("ok   shared mirrors contain only real results as OMP journals an unfinished tool batch");
{
	const id = "shared-block-images";
	const bytes = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWvQAAAAASUVORK5CYII=";
	const image = { type: "image", mimeType: "image/png", data: bytes };
	const call = { role: "assistant", provider: "claude-bridge", content: [
		{ type: "toolCall", id: "toolu_fixture", name: "read", arguments: {} },
	], timestamp: 2 };
	const history = [
		{ role: "user", content: [{ type: "text", text: "keep me" }, image], timestamp: 1 },
		call,
		{ ...toolResult("toolu_fixture", "keep this too"), content: [{ type: "text", text: "keep this too" }, image] },
	];
	const ctx = { ...askContext, sessionManager: {
		...askContext.sessionManager, getSessionId: () => id,
		getBranch: () => history.map((message, index) => ({
			type: "message", id: String(index), parentId: index === 0 ? null : String(index - 1),
			timestamp: new Date(index).toISOString(), message,
		})),
	} };
	const inspect = async (blocked) => {
		await startBinding(parent, ctx, Settings.isolated({ "secrets.enabled": false, "images.blockImages": blocked }));
		messages = [success("delegation answer")];
		const result = await ask.execute(id, { prompt: "test", isolated: false }, undefined, undefined, ctx);
		assert.equal(result.content[0].text, "delegation answer");
		return readFileSync(askMirrorPath(queries.at(-1).options.resume, ctx.cwd), "utf8");
	};
	assert.ok((await inspect(false)).includes(bytes));
	const sanitized = await inspect(true);
	assert.ok(!sanitized.includes(bytes));
	assert.match(sanitized, /keep me/);
	assert.match(sanitized, /keep this too/);
}

// After a large cache write, tool results are held until the write is readable, so the
// request they trigger reads it instead of writing it again. The steer still goes first,
// and a hold that outlives its query (abort, replacement) delivers nothing into it.
{
	const { QueryContext } = await import("../src/query-state.ts");
	const holding = (holdMs) => {
		const qc = new QueryContext();
		const seen = [];
		qc.activeQuery = {};
		qc.cacheReadableAt = Date.now() + holdMs;
		qc.promptStream = { push: async () => { seen.push("steer"); } };
		qc.pendingToolCalls.set("tool-1", { toolName: "read", resolve: () => seen.push(`result@${Date.now()}`) });
		return { qc, seen };
	};
	const result = { toolCallId: "tool-1", content: [{ type: "text", text: "file body" }] };
	const steer = [{ type: "text", text: "also check the tests" }];

	const { qc, seen } = holding(150);
	const before = Date.now();
	await __test.deliverToolResults(qc, [result], steer);
	assert.equal(seen[0], "steer", "the steer is written before the result releases Claude Code");
	assert.ok(Number(seen[1]?.split("@")[1]) - before >= 140, `result released after the hold: ${JSON.stringify(seen)}`);
	assert.ok(qc.heldMs > 0, "the hold is recorded for the next request's ledger entry");

	for (const [label, endQuery] of [["aborted", (c) => { c.aborted = true; }], ["replaced", (c) => { c.activeQuery = {}; }]]) {
		const ended = holding(80);
		const delivery = __test.deliverToolResults(ended.qc, [result], steer);
		endQuery(ended.qc);
		await delivery;
		assert.deepEqual(ended.seen, [], `a query ${label} during the hold receives neither steer nor result`);
	}
}
console.log("ok   tool results wait for a large cache write to be readable; an ended query receives nothing");

// Aborting the turn ends the hold at once instead of leaving it on its 5s timer.
{
	const opts = { sessionId: "abort-during-cache-hold", cwd: agentDir };
	messages = async function* (closed) {
		for (const event of [
			{ type: "message_start", message: { id: "msg_hold", usage: {
				input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 1 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_hold", name: "mcp__custom-tools__read", input: {} } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
			{ type: "message_stop" },
		]) yield { type: "stream_event", event };
		await closed;
	};
	const call = await registered.streamSimple(model, context, opts).result();
	assert.equal(call.stopReason, "toolUse", call.errorMessage);
	const logged = readFileSync(debugPath, "utf8").length;
	const log = () => readFileSync(debugPath, "utf8").slice(logged);
	const until = async (pattern, ms) => {
		for (const end = Date.now() + ms; !pattern.test(log()) && Date.now() < end;) await Bun.sleep(5);
		return pattern.test(log());
	};
	const controller = new AbortController();
	const turn = registered.streamSimple(model, { ...context, messages: [...context.messages, call, toolResult("toolu_hold", "body")] },
		{ ...opts, signal: controller.signal }).result();
	assert.ok(await until(/holding 1 tool result/, 2000), "the tool result is held");
	controller.abort();
	assert.equal((await turn).stopReason, "aborted");
	assert.ok(await until(/query ended while tool results were held/, 1000), "the abort releases the hold without waiting for its timer");
}
console.log("ok   an abort cancels a cache hold immediately");

// A /btw side conversation resumes its own mirror on follow-ups, keeping what Claude
// Code wrote there, until the main conversation it carries changes. One-off side
// requests still drop their mirror.
{
	const { appendFileSync, readFileSync } = await import("node:fs");
	const { sessionPath } = await import("../src/session-extend.ts");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const key = "omp-main:side:conversation:btw:q1:0";
	const btw = { sessionId: key, parentSessionId: "omp-main", cwd };
	const user = (text, timestamp) => ({ role: "user", content: [{ type: "text", text }], timestamp });
	const reply = (text, timestamp) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp });
	const sideNote = (timestamp) => ({ role: "developer", content: [{ type: "text", text: "side question" }], timestamp });
	const main = [user("main question", 1), reply("main answer", 2)];
	const ask = (history, answer) => run([assistant(answer), success(answer)], { ...context, messages: history }, btw);

	await ask([...main, sideNote(3), user("Q1", 4)], "A1");
	const mirror = queries.at(-1).options.resume;
	assert.ok(mirror, "the first side turn imports the main history into its own mirror");
	const file = sessionPath(mirror, cwd);
	appendFileSync(file, JSON.stringify({ type: "marker", sessionId: mirror, note: "written by Claude Code" }) + "\n");

	// OMP rebuilds the side history on every follow-up, with fresh timestamps.
	await ask([...main, sideNote(30), user("Q1", 40), reply("A1", 50), user("Q2", 60)], "A2");
	assert.equal(queries.at(-1).options.resume, mirror);
	assert.match(readFileSync(file, "utf-8"), /written by Claude Code/, "a follow-up resumes the mirror instead of rebuilding it");

	const moved = [...main, user("main follow-up", 70), reply("main answer 2", 80)];
	await ask([...moved, sideNote(90), user("Q1", 100), reply("A1", 110), user("Q2", 120), reply("A2", 130), user("Q3", 140)], "A3");
	const rebuilt = readFileSync(sessionPath(queries.at(-1).options.resume, cwd), "utf-8");
	assert.doesNotMatch(rebuilt, /written by Claude Code/, "a changed main conversation rebuilds the mirror");
	assert.match(rebuilt, /main follow-up/);

	await run([assistant("once"), success("once")], { ...context, messages: [...main, user("one-off", 3)] },
		{ sessionId: "omp-main:side:one-off", parentSessionId: "omp-main", cwd });
	const oneOffMirror = queries.at(-1).options.resume;
	assert.ok(oneOffMirror, "the one-off also imports its own history");
	assert.equal(existsSync(sessionPath(oneOffMirror, cwd)), false, "a one-off side request drops its mirror");

	// A closing Claude Code process can still write, which creates the file again.
	writeFileSync(sessionPath(oneOffMirror, cwd), "{}\n");
	for (let i = 0; i < 150 && existsSync(sessionPath(oneOffMirror, cwd)); i++) await Bun.sleep(20);
	assert.equal(existsSync(sessionPath(oneOffMirror, cwd)), false, "a late write does not leave the mirror behind");

	const asideMirror = queries.findLast(({ options }) => existsSync(sessionPath(options.resume ?? "none", cwd))).options.resume;
	await run([assistant("A4"), success("A4")], { ...context, messages: [...main, sideNote(150), user("Q4", 160)] }, { ...btw, cwd: agentDir });
	assert.equal(existsSync(sessionPath(asideMirror, cwd)), false, "an aside that moves to another directory drops its old mirror");
}
console.log("ok   /btw follow-ups resume their mirror until the main conversation changes; one-off side requests drop theirs");

// Recaps, prompt suggestions, completion probes and first /btw questions carry the main
// conversation. Their mirror starts as a copy of Claude Code's own records for it, so they
// read the main prompt cache; the main mirror is only read.
{
	const { sessionPath } = await import("../src/session-extend.ts");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const mainKey = "omp-side-main";
	const user = (text, timestamp) => ({ role: "user", content: [{ type: "text", text }], timestamp });
	const sideNote = { role: "developer", content: [{ type: "text", text: "side question" }], timestamp: 90 };
	const line = (record) => JSON.stringify(record) + "\n";
	let sideKeys = 0;
	const side = async (history, key = `${mainKey}:side:${++sideKeys}`, parent = mainKey) => {
		let text;
		messages = async function* () {
			const { resume } = queries.at(-1).options;
			text = resume && readFileSync(sessionPath(resume, cwd), "utf-8");
			yield assistant("aside"); yield success("aside");
		};
		const answer = await registered.streamSimple(model, { ...context, messages: [...history, sideNote, user("aside?", 91)] },
			{ sessionId: key, parentSessionId: parent }).result();
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		await new Promise(setImmediate);
		return { options: queries.at(-1).options, text };
	};
	const checkCopy = ({ options, text }, label) => {
		const main = __test.getSharedSession(mainKey);
		assert.ok(options.resume && options.resume !== main.sessionId, `${label}: resumes its own mirror`);
		assert.match(text, /CC ENVIRONMENT/, `${label}: keeps the records only Claude Code has`);
		assert.ok(!text.includes(main.sessionId), `${label}: under its own ID`);
		assert.equal(options.cwd, cwd, `${label}: runs in the main conversation's directory, which OMP doesn't send`);
	};

	// A first turn that is still running its second tool round.
	const release = Promise.withResolvers();
	const finalUuid = "00000000-0000-4000-8000-00000000f1a2";
	messages = async function* () {
		yield toolRequest("toolu_side_1");
		await release.promise;
		yield { ...assistant("main answer"), uuid: finalUuid };
		yield success("main answer");
	};
	const question = [user("main question", 1)];
	const call = await registered.streamSimple(model, { ...context, messages: question }, { sessionId: mainKey, cwd }).result();
	assert.equal(call.stopReason, "toolUse", call.errorMessage);
	const mainId = __test.getSharedSession(mainKey).sessionId;
	const file = sessionPath(mainId, cwd);
	mkdirSync(dirname(file), { recursive: true });
	const base = { sessionId: mainId, cwd, isSidechain: false, userType: "external", version: "2.1.358" };
	writeFileSync(file, line({ ...base, type: "user", uuid: "m1", parentUuid: null, message: { role: "user", content: "main question" } }) +
		line({ ...base, type: "attachment", uuid: "m2", parentUuid: "m1", attachment: { type: "environment", text: "CC ENVIRONMENT" } }) +
		line({ ...base, type: "assistant", uuid: "m3", parentUuid: "m2", message: { role: "assistant", id: "msg_m", content: [{ type: "tool_use", id: "toolu_side_1", name: "mcp__custom-tools__read", input: {} }] } }));
	const round = [...question, call, toolResult("toolu_side_1", "file body")];
	const finished = registered.streamSimple(model, { ...context, messages: round }, { sessionId: mainKey, cwd }).result();
	await new Promise(setImmediate);
	const mid = await side(round);
	checkCopy(mid, "mid-turn");
	assert.ok(mid.options.hooks?.PreToolUse, "tools stay denied");
	assert.match(mid.text, /file body/, "a result Claude Code has not written yet comes from OMP");
	assert.equal(existsSync(sessionPath(mid.options.resume, cwd)), false, "a one-off copy is dropped");

	release.resolve();
	const answer = await finished;
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	await new Promise(setImmediate);
	const settled = [...round, answer];
	const early = await side(settled);
	checkCopy(early, "before Claude Code has written the final answer");
	assert.match(early.text, /file body[\s\S]*main answer/, "what Claude Code has not written comes from OMP");

	appendFileSync(file, line({ ...base, type: "user", uuid: "m4", parentUuid: "m3", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_side_1", content: "file body" }] } }) +
		line({ ...base, type: "assistant", uuid: finalUuid, parentUuid: "m4", message: { role: "assistant", id: "msg_n", content: [{ type: "text", text: "main answer" }] } }));
	const bytes = readFileSync(file, "utf-8");
	const state = __test.getSharedSession(mainKey);
	const after = await side(settled);
	checkCopy(after, "after the turn");
	assert.equal(after.text, bytes.replaceAll(mainId, after.options.resume), "the copy is Claude Code's transcript, nothing converted");

	const btwKey = `${mainKey}:side:conversation:btw:copy:0`;
	const btw = await side(settled, btwKey);
	checkCopy(btw, "/btw");
	const copy = btw.options.resume;
	assert.equal(__test.getSharedSession(btwKey).sessionId, copy, "/btw keeps its copy for follow-ups");
	const followUp = await side([...settled, sideNote, user("aside?", 91),
		{ role: "assistant", content: [{ type: "text", text: "aside" }], stopReason: "stop", timestamp: 92 }], btwKey);
	assert.equal(followUp.options.resume, copy, "the follow-up resumes the copy");
	checkCopy(followUp, "/btw follow-up");

	const other = await side([user("a rewritten question", 1), ...settled.slice(1)]);
	assert.doesNotMatch(other.text, /CC ENVIRONMENT|"main question"/, "a history that differs from the main mirror is rebuilt");
	assert.match(other.text, /a rewritten question/);

	assert.equal(__test.getSharedSession(mainKey), state, "the main mirror state is untouched");
	assert.equal(readFileSync(file, "utf-8"), bytes, "the main transcript is never written");
	await run([assistant("next"), success("next")], { ...context, messages: [...settled, user("next?", 95)] }, { sessionId: mainKey, cwd });
	assert.equal(queries.at(-1).options.resume, mainId, "the main conversation resumes its own mirror afterwards");

	// OMP drops redacted thinking from its copy of the reply. A first turn without tools has
	// no earlier point to copy from, so a reply that doesn't match rebuilds everything.
	const redactedKey = "omp-side-redacted";
	const redactedUuid = "00000000-0000-4000-8000-00000000f1a3";
	const opaque = { type: "redacted_thinking", data: "b3BhcXVl" };
	const sent = await run([{ type: "assistant", uuid: redactedUuid, message: { content: [opaque, { type: "text", text: "main answer" }] } }, success("main answer")],
		{ ...context, messages: question }, { sessionId: redactedKey, cwd });
	const stored = { ...sent, content: sent.content.filter((block) => block.type !== "redactedThinking") };
	assert.equal(stored.content.length, sent.content.length - 1, "the bridge's reply has the block");
	const redactedId = __test.getSharedSession(redactedKey).sessionId;
	const redactedBase = { ...base, sessionId: redactedId };
	const transcript = line({ ...redactedBase, type: "user", uuid: "r1", parentUuid: null, message: { role: "user", content: "main question" } }) +
		line({ ...redactedBase, type: "attachment", uuid: "r2", parentUuid: "r1", attachment: { type: "environment", text: "CC ENVIRONMENT" } }) +
		line({ ...redactedBase, type: "assistant", uuid: "r3", parentUuid: "r2", message: { role: "assistant", id: "msg_r", content: [opaque] } }) +
		line({ ...redactedBase, type: "assistant", uuid: redactedUuid, parentUuid: "r3", message: { role: "assistant", id: "msg_r", content: [{ type: "text", text: "main answer" }] } });
	writeFileSync(sessionPath(redactedId, cwd), transcript);
	const dropped = await side([...question, stored], `${redactedKey}:side:1`, redactedKey);
	assert.equal(dropped.text, transcript.replaceAll(redactedId, dropped.options.resume), "a reply OMP keeps without its redacted thinking is still copied");
	const edited = await side([...question, { ...stored, content: [{ type: "text", text: "edited" }] }], `${redactedKey}:side:2`, redactedKey);
	assert.match(edited.text, /edited/);
	assert.doesNotMatch(edited.text, /CC ENVIRONMENT|main answer/, "a reply edited in OMP is not");

	// Stopping a query answers its waiting tools with the bridge's own text, which Claude
	// Code can record as the result. OMP's result wins, from the moment of the abort.
	const stoppedKey = "omp-side-stopped";
	const child = Promise.withResolvers();
	messages = async function* () { yield toolRequest("toolu_side_1"); await child.promise; };
	const stoppedCall = await registered.streamSimple(model, { ...context, messages: question }, { sessionId: stoppedKey, cwd }).result();
	const stoppedId = __test.getSharedSession(stoppedKey).sessionId;
	const stoppedRound = [...question, stoppedCall, toolResult("toolu_side_1", "file body")];
	const abort = new AbortController();
	const aborted = registered.streamSimple(model, { ...context, messages: stoppedRound }, { sessionId: stoppedKey, cwd, signal: abort.signal }).result();
	await new Promise(setImmediate);
	writeFileSync(sessionPath(stoppedId, cwd), bytes.split("\n").slice(0, 4).join("\n").replaceAll(mainId, stoppedId).replace("file body", "Operation aborted") + "\n");
	abort.abort();
	for (const label of ["while the aborted child still runs", "after it ended"]) {
		const { text } = await side(stoppedRound, `${stoppedKey}:side:${label.length}`, stoppedKey);
		assert.match(text, /CC ENVIRONMENT[\s\S]*file body/, label);
		assert.doesNotMatch(text, /Operation aborted/, label);
		child.resolve();
		assert.equal((await aborted).stopReason, "aborted");
		await new Promise(setImmediate);
	}
}
console.log("ok   side requests start from a copy of the main mirror, during and after a turn, and leave it untouched");

// OMP's Auto-Learn capture runs on a copy of the main conversation under a new
// session ID, with the main session as its promptCacheKey. It forks the main
// mirror instead of rebuilding one, and the fork is dropped when it finishes.
{
	const { sessionPath } = await import("../src/session-extend.ts");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const mainKey = "omp-capture-main";
	const user = (text, timestamp) => ({ role: "user", content: [{ type: "text", text }], timestamp });
	const reply = (text, timestamp) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp });
	const capturePrompt = (timestamp) => ({ role: "developer", attribution: "agent", content: [{ type: "text", text: "capture lessons" }], timestamp });
	const mainHistory = [user("earlier", 1), reply("earlier answer", 2), user("main question", 3)];
	const finalUuid = "00000000-0000-4000-8000-00000000f1a1";
	const answer = await run([{ ...assistant("main answer"), uuid: finalUuid }, success("main answer")], { ...context, messages: mainHistory }, { sessionId: mainKey, cwd });
	const main = __test.getSharedSession(mainKey);
	assert.ok(main?.completed && main.finalAssistant && main.finalUuid === finalUuid, "the main turn leaves a completed mirror");
	const mainFile = sessionPath(main.sessionId, cwd);
	const captured = [...mainHistory, { ...answer, timestamp: 9 }];

	const capture = (key, history, opts = {}, batch = []) => run([...batch, assistant("Done."), success("Done.")],
		{ ...context, messages: [...history, capturePrompt(10)] }, { sessionId: key, promptCacheKey: mainKey, cwd, ...opts });
	await capture("capture-0", captured);
	assert.notEqual(queries.at(-1).options.forkSession, true, "no fork before Claude Code has written the final answer");

	appendFileSync(mainFile, JSON.stringify({ type: "assistant", uuid: finalUuid, sessionId: main.sessionId }) + "\n");
	await capture("capture-1", captured, {}, [{ type: "system", subtype: "init", session_id: main.sessionId }]);
	const forked = queries.at(-1).options;
	assert.equal(forked.resume, main.sessionId, "the capture resumes the main mirror");
	assert.equal(forked.forkSession, true, "as a fork, so the main mirror is never written");
	assert.equal(forked.resumeSessionAt, finalUuid, "up to the final answer, so later appends stay out");
	assert.ok(forked.sessionId && forked.sessionId !== main.sessionId, "the fork gets its own session ID");
	assert.equal(__test.getSharedSession("capture-1"), null, "the fork's mirror is dropped when it finishes");
	assert.equal(__test.getSharedSession(mainKey), main, "the main mirror is untouched");
	assert.ok(existsSync(mainFile), "the main mirror file is kept, whatever ID Claude Code reports");

	await capture("capture-2", [...mainHistory, reply("a different answer", 9)]);
	assert.notEqual(queries.at(-1).options.forkSession, true, "a history that differs from the main mirror is rebuilt");
	assert.notEqual(queries.at(-1).options.resume, main.sessionId);
}
console.log("ok   Auto-Learn captures fork the main mirror when their history matches it, and drop the fork afterwards");

{
	const { sessionPath } = await import("../src/session-extend.ts");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const { runner, options } = await hostBinding(parent, SessionManager.create(cwd, join(agentDir, "journal-switch")));
	const eligible = { ...context, messages: [...answeredHistory("history"), ...context.messages] };
	await run([success("ready")], eligible, options);
	const main = sessionPath(queries.at(-1).options.resume, cwd);
	const sideOpts = { ...options, parentSessionId: options.sessionId, sessionId: `${options.sessionId}:side:conversation:btw:scope:0` };
	await run([success("side")], eligible, sideOpts);
	const sideFile = sessionPath(queries.at(-1).options.resume, cwd);
	await runner.emit({ type: "session_switch", reason: "new" });
	assert.equal(existsSync(main), true, "ordinary mirrors are retained");
	assert.equal(existsSync(sideFile), false, "continued side mirrors are removed");
}
console.log("ok   session switches drop side mirrors and retain ordinary mirrors");

// Windows can keep a mirror busy for longer than one short retry.
{
	const { sessionPath } = await import("../src/session-extend.ts");
	const remove = fs.rmSync;
	let file;
	let refused = 0;
	const spy = spyOn(fs, "rmSync").mockImplementation((path, ...args) => {
		if (file === undefined || String(path) === file) {
			file ??= String(path);
			if (refused < 3) {
				refused++;
				throw Object.assign(new Error("busy"), { code: "EBUSY" });
			}
		}
		return remove(path, ...args);
	});
	try {
		await run([success("once")], { ...context, messages: [...answeredHistory("busy mirror"), ...context.messages] },
			{ sessionId: "busy-main:side:one-off", parentSessionId: "busy-main", cwd: agentDir });
		assert.equal(file, sessionPath(queries.at(-1).options.resume, agentDir), "the fixture refused the side mirror's deletion");
		assert.equal(existsSync(file), true);
		for (const end = Date.now() + 4000; existsSync(file) && Date.now() < end;) await Bun.sleep(20);
		assert.equal(existsSync(file), false, "a mirror that stays busy past the first retry is still removed");
		assert.equal(refused, 3);
	} finally {
		spy.mockRestore();
	}
}
console.log("ok   a busy mirror is deleted by a later retry");
const warmUsage = { type: "stream_event", event: { type: "message_start", message: { usage: {
	input_tokens: 2, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0, output_tokens: 1,
} } } };
const warmThinking = { type: "stream_event", event: {
	type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" },
} };
{
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const binding = await bind();
	const { runner, options } = await hostBinding(binding, SessionManager.create(cwd, join(agentDir, "journal-warming")));
	const warm = { ...options, maxTokens: 1 };
	const replay = (batch, opts = warm) => run(batch, context, opts);
	const previous = process.env.OCB_WARM_FIXTURE;
	try {
		process.env.OCB_WARM_FIXTURE = "turn";
		await replay([success("ready")], { ...options, reasoning: "low", maxTokens: 256 });
		const turn = queries.at(-1);
		const before = queries.length;
		assert.equal((await replay([], { ...warm, signal: AbortSignal.abort() })).stopReason, "aborted");
		assert.equal(queries.length, before, "pre-abort must not spawn a warm query");

		process.env.OCB_WARM_FIXTURE = "refresh";
		const updatedUsage = { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 3 } } };
		const textDelta = { type: "stream_event", event: {
			type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "never publish" },
		} };
		for (const [cutoff, preceding, output] of [[warmThinking, [], 1], [textDelta, [updatedUsage], 3], [{ type: "system", subtype: "thinking_tokens" }, [], 1]]) {
			const refreshed = await replay(async function* () {
				yield warmUsage;
				yield* preceding;
				yield cutoff;
				throw new Error("the bridge pulled again after generation started");
			});
			assert.equal(refreshed.stopReason, "stop", refreshed.errorMessage);
			assert.deepEqual([refreshed.usage.cacheRead, refreshed.usage.cacheWrite, refreshed.usage.output], [5000, 0, output]);
			assert.deepEqual(refreshed.content, [], "generation is never exposed to OMP");
			const child = queries.at(-1);
			assert.equal(child.closed, true);
			assert.equal(child.options.resume, turn.options.sessionId);
			assert.equal(child.options.forkSession, true);
			assert.equal(child.options.persistSession, false);
			assert.equal(child.options.sessionId, undefined);
			assert.equal(child.options.env.OCB_WARM_FIXTURE, "refresh");
			assert.equal(child.options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "256");
			for (const key of ["systemPrompt", "settings", "effort", "thinking", "tools", "allowedTools"]) {
				assert.deepEqual(child.options[key], turn.options[key], key);
			}
			assert.deepEqual(Object.keys(child.options.mcpServers), Object.keys(turn.options.mcpServers));
			assert.equal(child.options.model, turn.options.model);
			assert.equal(child.options.strictMcpConfig, true);
		}
		const ledger = readFileSync(join(cwd, "claude-bridge", "usage-ledger.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		assert.deepEqual(ledger.filter(row => row.kind === "warm").slice(-3).map(row => [row.cacheRead, row.cacheWrite, row.output]), [[5000, 0, 1], [5000, 0, 3], [5000, 0, 1]]);

		const early = await replay([warmUsage, overage, warmThinking, success("never read")]);
		assert.match(early.errorMessage, /Extra Usage/);
		assert.deepEqual(queries.at(-1).delivered, ["stream_event", "rate_limit_event"]);
		assert.equal(queries.at(-1).closed, true);
		const stopped = queries.length;
		assert.equal((await replay([])).stopReason, "error");
		assert.equal(queries.length, stopped, "do not warm this conversation again after Extra Usage");
		assert.equal((await replay([success("still works")], options)).stopReason, "stop");
		assert.equal((await replay([])).stopReason, "error");
		assert.equal(queries.length, stopped + 1, "a real turn does not re-enable warming for that conversation");
	} finally {
		if (previous === undefined) delete process.env.OCB_WARM_FIXTURE;
		else process.env.OCB_WARM_FIXTURE = previous;
		await runner.emit({ type: "session_shutdown" });
	}
}
console.log("ok   warm fork closes on thinking start or first delta, records usage, and stops on pre-cut-off Extra Usage");
{
	const { ensurePersonaStyle } = await import("../src/persona-style.ts");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const binding = await bind();
	const { runner, options } = await hostBinding(binding, SessionManager.create(cwd, join(agentDir, "journal-warm-persona")));
	const body = "Original refresh persona fixture";
	const ctx = { ...context, systemPrompt: [`You are omp's trusted coding assistant.\n\n# Personality\n${body}\n⁂ Runtime`, ...context.systemPrompt] };
	try {
		await run([success("ready")], ctx, options);
		const turn = queries.at(-1);
		const root = turn.options.plugins[0].path;
		const path = join(root, "output-styles", `omp-persona-${turn.options.settings.outputStyle.split(" ").at(-1)}.md`);
		utimesSync(path, 0, 0);
		for (let i = 0; i < 8; i++) ensurePersonaStyle(`# Personality\nNewer fixture ${i}`, root);
		assert.equal(existsSync(path), false, "newer styles evicted the original");
		const refreshed = await run([warmUsage, warmThinking], ctx, { ...options, maxTokens: 1 });
		assert.equal(refreshed.stopReason, "stop", refreshed.errorMessage);
		assert.equal(queries.at(-1).options.settings.outputStyle, turn.options.settings.outputStyle);
		assert.match(readFileSync(path, "utf8"), /Original refresh persona fixture/);
	} finally {
		await runner.emit({ type: "session_shutdown" });
	}
}
// OMP 19.5+ refreshes only providers its catalog assigns a refresh method; for the
// bridge it declines, and the bridge schedules the idle refreshes itself.
const { promptCacheRefresh } = await import("@oh-my-pi/pi-catalog/compat/prompt-cache-refresh").catch(() => ({}));
const ompWarmsBridge = !promptCacheRefresh || promptCacheRefresh(model) !== undefined;
realWarmer: {
	const { supportsOutputTokenLimit } = await import("@oh-my-pi/pi-catalog/compat/output-limits");
	assert.equal(supportsOutputTokenLimit(model), false, "OMP must not advertise a hard cap for this model");
	const before = queries.length;
	for (const opts of [{ maxTokens: 1 }, { maxTokens: 64, cacheReplay: true }, { prewarm: true }, { cacheReplay: true }]) {
		const replay = await run([success("not sent")], context, opts);
		assert.match(replay.errorMessage, /cache refresh/);
		assert.equal(queries.length, before);
	}
	process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = "768";
	try {
		for (const [ctx, opts, limit] of [
			[context, { maxTokens: 128 }, "128"],
			[summaryContext, { maxTokens: 512, disableReasoning: true }, "512"],
			[{ messages: context.messages }, { maxTokens: 1024, disableReasoning: true, temperature: 0 }, "768"],
			[context, { maxTokens: 256, parentSessionId: "s", sessionId: "s:side:hint" }, "256"],
		]) {
			const answer = await run([success("bounded")], ctx, opts);
			assert.equal(answer.content[0].text, "bounded", answer.errorMessage);
			const { options } = queries.at(-1);
			assert.equal(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, limit);
			assert.equal(options.settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, limit);
			assert.equal(options.settingsDelivery, "initialize");
		}
	} finally {
		delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
	}
	console.log("ok   ordinary limits reach Claude Code in every request path and stale refreshes send nothing");
	{
		const event = event => ({ type: "stream_event", event });
		const response = (id, text, output_tokens, stop_reason) => [
			event({ type: "message_start", message: { id, usage: { input_tokens: 40_000, cache_read_input_tokens: 5,
				cache_creation_input_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 3 }, output_tokens: 1 } } }),
			event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
			event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
			{ type: "assistant", message: { id, content: [{ type: "text", text }], stop_reason: null } },
			event({ type: "content_block_stop", index: 0 }),
			event({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens, output_tokens_details: { thinking_tokens: 4 } } }),
			event({ type: "message_stop" }),
		];
		const parts = ["first ", "second ", "third "].flatMap((text, i) => response(`msg_${i}`, text, 32, "max_tokens"));
		const total = { input_tokens: 160_000, cache_read_input_tokens: 20, cache_creation_input_tokens: 12, output_tokens: 121 };
		const complete = [...parts, ...response("last", "fourth", 25, "end_turn"),
			{ ...success("fourth"), usage: total, stop_reason: "end_turn", num_turns: 4 }];
		const errorText = "API Error: Claude's response exceeded the 32 output token maximum.";
		const exhausted = [...parts, ...response("last", "cut", 32, "max_tokens"),
			{ ...assistant(errorText), error: "max_output_tokens" },
			{ ...success(errorText), is_error: true, stop_reason: "stop_sequence", usage: { ...total, output_tokens: 128 } }];
		const opts = { cwd: agentDir, maxTokens: 32 };
		for (const ctx of [context, summaryContext]) {
			const done = await run(complete, ctx, opts);
			assert.equal(done.stopReason, "stop", done.errorMessage);
			assert.equal(done.content.map(b => b.text).join(""), "first second third fourth");
			assert.equal(done.usage.output, 121);
			assert.equal(done.usage.reasoningTokens, 16);
			assert.equal(done.usage.input, 160_000);
			assert.equal(done.usage.cttl.ephemeral5m, 12);
			assert.equal(done.usage.contextTokens, 40_033);
			assert.ok(Math.abs(done.usage.cost.input - 0.16 * model.cost.input) < 1e-10, "each request uses the short-context rate");
			const cut = await run(exhausted, ctx, opts);
			assert.equal(cut.stopReason, "length", cut.errorMessage);
			assert.equal(cut.content.map(b => b.text).join(""), "first second third cut");
			assert.equal(cut.usage.output, 128);
			const extra = await run([...parts, overage, success("not delivered")], ctx, opts);
			assert.match(extra.errorMessage, /Extra Usage/);
			assert.equal(extra.usage.output, 96);
			assert.equal(queries.at(-1).delivered.at(-1), "rate_limit_event");
		}
		const first = response("first", "before ", 32, "max_tokens");
		const open = [...first, response("second", "after", 25, "end_turn")[0]];
		for (const ctx of [context, summaryContext]) {
			const interrupted = await run([...open, overage], ctx, opts);
			assert.match(interrupted.errorMessage, /Extra Usage/);
			assert.equal(interrupted.usage.input, 80_000);
			assert.equal(interrupted.usage.output, 33);
			assert.equal(interrupted.usage.contextTokens, 40_009);
			if (ctx === summaryContext) {
				const ledger = readFileSync(join(process.env.PI_CODING_AGENT_DIR, "claude-bridge", "usage-ledger.jsonl"), "utf8");
				const row = JSON.parse(ledger.trimEnd().split("\n").at(-1));
				assert.deepEqual([row.kind, row.output, row.input], ["one-shot", 33, 80_000]);
			}

			const controller = new AbortController();
			const aborted = await run(async function* (closed) {
				yield* open;
				controller.abort();
				await closed;
				throw new Error("iterator interrupted");
			}, ctx, { ...opts, signal: controller.signal });
			assert.equal(aborted.stopReason, "aborted");
			assert.equal(aborted.usage.output, 33);
			assert.equal(aborted.usage.input, 80_000);

			const fallback = text => ({ type: "assistant", message: {
				id: "non-streaming", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 25 },
			} });
			const mixed = await run([...first, fallback("af"), fallback("ter"),
				{ ...success("after"), stop_reason: "end_turn", usage: { input_tokens: 40_012, output_tokens: 57 } }], ctx, opts);
			assert.equal(mixed.stopReason, "stop", mixed.errorMessage);
			assert.equal(mixed.content.map(b => b.text).join(""), "before after");
			assert.equal(mixed.usage.output, 57, "multiple blocks for the same fallback message are priced once");
			assert.equal(mixed.usage.input, 40_012);
			assert.equal(mixed.usage.contextTokens, 37);
		}
		const truncatedTool = await run([
			event({ type: "message_start", message: { id: "cut_tool", usage: { input_tokens: 5 } } }),
			event({ type: "content_block_start", index: 0, content_block: toolRequest("cut").message.content[0] }),
			event({ type: "content_block_stop", index: 0 }),
			event({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 32 } }),
			event({ type: "message_stop" }),
			...complete,
		], context, opts);
		assert.equal(truncatedTool.stopReason, "length");
		assert.equal(truncatedTool.usage.output, 32);
		assert.deepEqual(truncatedTool.content.map(({ type, id }) => [type, id]), [["toolCall", "cut"]], "OMP sees the cut call, and asks for a smaller one");
		const id = "toolu_before_continuation";
		const call = await run(async function* () {
			const server = queries.at(-1).options.mcpServers["custom-tools"];
			const tool = toolRequest(id);
			tool.message.usage = { input_tokens: 5, output_tokens: 6 };
			yield tool;
			await withToolClient(server, client => client.callTool({ name: "read", arguments: {} }));
			yield* complete;
		}, context, { ...opts, sessionId: id });
		const child = queries.at(-1);
		assert.equal(call.usage.output, 6);
		const after = await registered.streamSimple(model, { ...context, messages: [...context.messages, call, toolResult(id, "ok")] },
			{ ...opts, sessionId: id }).result();
		assert.equal(queries.at(-1), child);
		assert.equal(after.usage.output, 121, "the first tool round is not charged again");
		assert.equal(after.usage.contextTokens, 40_033);
	}
	console.log("ok   continuations preserve reply text, latest context, per-response cost, terminal length and late Extra Usage");
	if (!ompWarmsBridge) break realWarmer;
	const configPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const originalConfig = readFileSync(configPath, "utf8");
	const originalAccount = accountInfo;
	writeFileSync(configPath, JSON.stringify({ ...JSON.parse(originalConfig), provider: { billing: "subscription" } }));
	accountInfo = { apiProvider: "firstParty", subscriptionType: "max", tokenSource: "claude.ai" };
	const binding = await bind();
	const manager = SessionManager.create(agentDir, join(agentDir, "journal-real-warmer"));
	const { runner, options } = await hostBinding(binding, manager);
	const beforeSeed = queries.length;
	const seed = await run([success("real warmer fixture")], context, options);
	assert.equal(seed.stopReason, "stop", seed.errorMessage);
	messages = [warmUsage, warmThinking];
	const { CacheWarmer } = await import("@oh-my-pi/pi-coding-agent/session/cache-warmer");
	const onDecision = binding.extensions[0].handlers.get("cache_warming_decision")[0];
	let warmed = Promise.withResolvers();
	let decided = Promise.withResolvers();
	let pendingDecision;
	let streams = 0;
	let idle = false;
	const warmer = new CacheWarmer({
		getMode: () => idle ? "idle" : "streaming",
		getPromptTokens: () => 100_000,
		stream: (model, ctx, opts) => { streams++; return registered.streamSimple(model, ctx, opts); },
		decide: async (event) => {
			decided.resolve(event.action);
			if (pendingDecision) return pendingDecision.promise;
			return (await onDecision(event, { model, sessionManager: manager, isIdle: () => idle }))?.action ?? event.action;
		},
	});
	warmer.onWarmed = (message, _, refresh) => warmed.resolve({ message, refresh });
	const timeout = setTimeout(() => {
		decided.reject(new Error("no warmer decision"));
		warmed.resolve(undefined);
	}, 2000);
	try {
		const warmModel = { ...model, promptCache: { short: 300 }, cost: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 } };
		// Run the real decision at its scheduled slot without waiting for the cache TTL
		// or racing the warmer's strict wall-clock expiry margin.
		const schedule = globalThis.setTimeout;
		const takeScheduledSlot = async (drive) => {
			let slot;
			globalThis.setTimeout = (task, delay, ...args) => {
				if (delay < 60_000) return schedule(task, delay, ...args);
				assert.equal(slot, undefined, "only one refresh was scheduled");
				const timer = schedule(() => {}, 60_000);
				timer.unref();
				slot = () => { clearTimeout(timer); task(...args); };
				return timer;
			};
			try { await drive(); } finally { globalThis.setTimeout = schedule; }
			assert.ok(slot, "a refresh was scheduled");
			return slot;
		};
		const startAtScheduledSlot = () => takeScheduledSlot(() => {
			warmer.start({ model: warmModel, context, options: { ...options, cacheRetention: "short" } }, () => undefined);
			if (idle) warmer.onAgentSettled();
		});
		(await startAtScheduledSlot())();
		assert.equal(await decided.promise, "warm", "OMP otherwise would replay");
		assert.equal((await warmed.promise)?.message.usage.cacheRead, 5000, "OMP receives the refresh usage");
		assert.equal(streams, 1);
		assert.equal(queries.length, beforeSeed + 2, "only the real turn and one refresh reached the SDK");
		// Cancel while OMP is waiting on an extension decision. Even approving the
		// stale decision must not dispatch a refresh.
		decided = Promise.withResolvers();
		pendingDecision = Promise.withResolvers();
		(await startAtScheduledSlot())();
		await new Promise(setImmediate);
		assert.equal(await Promise.race([decided.promise, Promise.resolve(undefined)]), "warm");
		warmer.cancel();
		pendingDecision.resolve("warm");
		await new Promise(setImmediate);
		assert.equal(streams, 1, "late approval cannot replay after cancellation");
		assert.equal(queries.length, beforeSeed + 2);

		// Cancellation after the provider accepted the replay, before generation.
		const accepted = Promise.withResolvers();
		const cancelled = Promise.withResolvers();
		const ledgerPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge", "usage-ledger.jsonl");
		const warmRows = () => readFileSync(ledgerPath, "utf8").trim().split("\n").map(JSON.parse).filter(row => row.kind === "warm");
		const priorRows = warmRows().length;
		warmer.onRefreshEnd = cancelled.resolve;
		pendingDecision = undefined;
		warmed = Promise.withResolvers();
		messages = async function* (closed) {
			yield warmUsage;
			accepted.resolve();
			await closed;
		};
		(await startAtScheduledSlot())();
		await accepted.promise;
		warmer.cancel();
		assert.equal((await cancelled.promise).outcome, "aborted");
		const observed = await Promise.race([warmed.promise, Promise.resolve(undefined)]);
		assert.equal(observed?.message.stopReason, "aborted");
		assert.equal(observed.message.usage.cacheRead, 5000, "OMP can journal already-observed usage");
		assert.equal(observed.refresh, undefined);
		assert.equal(warmer.confirmedEntry, undefined, "cancelled usage does not renew the cache");
		assert.deepEqual(warmRows().slice(priorRows).map(({ aborted, cacheRead }) => [aborted, cacheRead]), [[true, 5000]]);

		// The first hit spends more than buying out the streaming wait. The
		// completed recipe is still eligible, but OMP's second decision must stand.
		messages = [{ ...warmUsage, event: { ...warmUsage.event, message: {
			usage: { ...warmUsage.event.message.usage, cache_read_input_tokens: 2_000_000 },
		} } }, warmThinking];
		const first = await startAtScheduledSlot();
		const next = await takeScheduledSlot(async () => {
			const ended = Promise.withResolvers();
			warmer.onRefreshEnd = ended.resolve;
			first();
			assert.equal((await ended.promise).outcome, "hit");
		});
		const spent = warmer.status.decision;
		assert.equal(spent.phase, "streaming");
		assert.equal(spent.action, "stop");
		assert.ok(spent.spentCost + spent.warmCost > spent.missCost && spent.expectedSavings > 0.05);
		const sent = streams;
		next();
		await new Promise(setImmediate);
		assert.equal(streams, sent, "subscription must not reverse the streaming spend stop");
		assert.equal(warmer.status.reason, "refresh spend reached the cost of losing the cache");

		idle = true;
		decided = Promise.withResolvers();
		warmed = Promise.withResolvers();
		messages = [warmUsage, warmThinking];
		(await startAtScheduledSlot())();
		assert.equal(await decided.promise, "stop", "OMP's idle dollar floor would stop");
		assert.equal((await warmed.promise)?.message.usage.cacheRead, 5000, "a profitable idle refresh still runs on a Claude plan");
		assert.equal(streams, sent + 1);

		// Switch the actual journal while the SDK is waiting after acceptance.
		// The host's persistence callback would write to the new journal.
		const switchAccepted = Promise.withResolvers();
		const switchEnded = Promise.withResolvers();
		const oldJournal = manager.getSessionId();
		const rowsBeforeSwitch = warmRows().length;
		messages = async function* (closed) {
			yield warmUsage;
			switchAccepted.resolve();
			await closed;
		};
		warmer.onRefreshEnd = switchEnded.resolve;
		warmer.onWarmed = (message, _, refresh) => manager.appendModelUsage({
			purpose: "cache-warm", api: message.api, model: message.model, provider: message.provider,
			usage: message.usage, stopReason: message.stopReason, cacheRefresh: refresh,
		}, { sessionId: manager.getSessionId(), parentId: manager.getLeafId() });
		(await startAtScheduledSlot())();
		await switchAccepted.promise;
		await manager.newSession();
		assert.notEqual(manager.getSessionId(), oldJournal);
		warmer.cancel();
		await runner.emit({ type: "session_switch", reason: "new" });
		assert.equal((await switchEnded.promise).outcome, "aborted");
		assert.ok(!manager.getEntries().some((entry) => entry.type === "model_usage"), "refresh usage must not reach the successor journal");
		assert.equal(warmer.confirmedEntry, undefined);
		assert.deepEqual(warmRows().slice(rowsBeforeSwitch).map(({ aborted, cacheRead, session }) => [aborted, cacheRead, session]),
			[[true, 5000, oldJournal.slice(-8)]]);
	} finally {
		clearTimeout(timeout);
		warmer.cancel();
		await runner.emit({ type: "session_shutdown" });
		accountInfo = originalAccount;
		writeFileSync(configPath, originalConfig);
	}
}
if (ompWarmsBridge) console.log("ok   real OMP warming journals cancelled usage, preserves streaming spend stops, and overrides the idle dollar floor");
if (!ompWarmsBridge) {
	const { warmDelayMs } = await import("../src/cache-warming.ts");
	const configPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const originalConfig = readFileSync(configPath, "utf8");
	const originalAccount = accountInfo;
	writeFileSync(configPath, JSON.stringify({ ...JSON.parse(originalConfig), provider: { billing: "subscription" } }));
	accountInfo = { apiProvider: "firstParty", subscriptionType: "max", tokenSource: "claude.ai" };
	const ledgerPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge", "usage-ledger.jsonl");
	const warmRows = () => readFileSync(ledgerPath, "utf8").trim().split("\n").map(JSON.parse).filter(row => row.kind === "warm");
	const priced = { ...model, cost: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 } };
	// Per-request usage comes from the stream, as in a real turn; it sizes the next refresh.
	const turnFrames = (written) => [
		{ type: "stream_event", event: { type: "message_start", message: { id: `msg_turn_${written}`,
			usage: { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: written, output_tokens: 1 } } } },
		{ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } },
		{ type: "stream_event", event: { type: "message_stop" } },
		success("turn"),
	];
	const turn = async (opts, written = 1_000_000, provider = registered) => {
		messages = turnFrames(written);
		const result = await provider.streamSimple(priced, context, opts).result();
		await new Promise(setImmediate);
		assert.equal(result.stopReason, "stop", result.errorMessage);
	};
	// Hold refresh timers (the 5-minute tier refreshes at 270s) so the test fires them itself.
	const expectedDelay = warmDelayMs((priced.promptCache?.short ?? 300) * 1000);
	const schedule = globalThis.setTimeout;
	const unschedule = globalThis.clearTimeout;
	const slots = [];
	globalThis.setTimeout = (task, delay, ...args) => {
		// The delay counts from the request, so it runs short of the full 270s by the length of the reply.
		if (!(delay > expectedDelay - 100_000 && delay <= expectedDelay)) return schedule(task, delay, ...args);
		const timer = schedule(() => {}, 0x7fffffff);
		timer.unref();
		// A real timer runs in the async context that set it.
		const slot = { delay, fire: AsyncLocalStorage.bind(() => { unschedule(timer); task(...args); }), timer, cancelled: false };
		slots.push(slot);
		return timer;
	};
	globalThis.clearTimeout = (timer) => {
		for (const slot of slots) if (slot.timer === timer) slot.cancelled = true;
		return unschedule(timer);
	};
	const settle = async (done) => {
		for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => schedule(resolve, 5));
		assert.ok(done(), "the bridge refresh settled");
	};
	const runners = [];
	try {
		const binding = await bind();
		const host = await hostBinding(binding, SessionManager.create(agentDir, join(agentDir, "journal-bridge-warmer")));
		runners.push(host.runner);
		await turn(host.options);
		assert.equal(slots.length, 1, "a completed turn arms one idle refresh");
		const before = queries.length;
		const rows = warmRows().length;
		messages = [warmUsage, warmThinking];
		slots[0].fire();
		await settle(() => slots.length === 2);
		assert.equal(queries.length, before + 1, "one refresh reached the SDK");
		const child = queries.at(-1);
		assert.equal(child.options.forkSession, true);
		assert.equal(child.options.persistSession, false);
		assert.equal(child.closed, true, "the refresh closes at the first content block");
		assert.deepEqual(warmRows().slice(rows).map(({ cacheRead, output }) => [cacheRead, output]), [[5000, 1]]);
		assert.equal(slots[1].cancelled, false, "a hit arms the next refresh");

		await turn(host.options);
		assert.equal(slots[1].cancelled, true, "a new turn cancels the pending refresh");
		assert.equal(slots.length, 3, "and arms its own");

		const sideOptions = { ...host.options, parentSessionId: host.options.sessionId,
			sessionId: `${host.options.sessionId}:side:conversation:btw:scope:0` };
		const pending = slots.at(-1);
		assert.match((await run([overage, success("never")], context, sideOptions)).errorMessage, /Extra Usage/);
		assert.equal(pending.cancelled, true, "a side overage cancels the main refresh timer");
		const blockedAt = queries.length;
		pending.fire();
		await new Promise((resolve) => schedule(resolve, 50));
		assert.equal(queries.length, blockedAt, "a queued callback cannot warm after a side overage");
		await turn(host.options);
		assert.equal(slots.length, 3, "a subsequent foreground turn cannot rearm warming");
		await host.runner.emit({ type: "session_switch", reason: "new" });
		await turn(host.options);
		assert.equal(slots.length, 4, "a new session can warm again");

		const accepted = Promise.withResolvers();
		messages = async function* (closed) {
			yield warmUsage;
			accepted.resolve();
			await closed;
		};
		slots.at(-1).fire();
		await accepted.promise;
		const active = queries.at(-1);
		assert.match((await run([overage, success("never")], context, sideOptions)).errorMessage, /Extra Usage/);
		assert.equal(active.closed, true, "a side overage closes an active refresh");
		await host.runner.emit({ type: "session_switch", reason: "new" });
		await turn(host.options);

		// Too small to be worth a refresh even on the Claude-plan break-even rule.
		await turn(host.options, 1_000);
		const small = slots.at(-1);
		const quiet = queries.length;
		small.fire();
		await new Promise((resolve) => schedule(resolve, 50));
		assert.equal(queries.length, quiet, "an unprofitable refresh is not sent");

		// OMP's Cache Warming setting turned off stops the bridge too.
		const offBinding = await bind();
		const off = await hostBinding(offBinding, SessionManager.create(agentDir, join(agentDir, "journal-bridge-warmer-off")),
			undefined, Settings.isolated({ "secrets.enabled": false, "providers.cacheWarming": "off" }));
		runners.push(off.runner);
		await turn(off.options);
		const offSlot = slots.at(-1);
		const offBefore = queries.length;
		offSlot.fire();
		await new Promise((resolve) => schedule(resolve, 50));
		assert.equal(queries.length, offBefore, "cache warming off sends nothing");

		// Nor does a refresh go out without cache retention, or right before a prompt that is already queued.
		for (const [name, settings, queued] of [["retention", { "providers.cacheRetention": "none" }, false], ["queued", {}, true]]) {
			const quietHost = await hostBinding(await bind(), SessionManager.create(agentDir, join(agentDir, `journal-bridge-warmer-${name}`)),
				undefined, Settings.isolated({ "secrets.enabled": false, ...settings }));
			runners.push(quietHost.runner);
			quietHost.runner.initialize({}, { isIdle: () => true, getModel: () => priced, getSystemPrompt: () => context.systemPrompt, hasPendingMessages: () => queued });
			await turn(quietHost.options);
			const count = queries.length;
			slots.at(-1).fire();
			await new Promise((resolve) => schedule(resolve, 50));
			assert.equal(queries.length, count, `${name}: no refresh`);
		}

		// A finished subagent is parked with its session. Most are never messaged again, so only
		// one that already came back once keeps its refreshes while parked.
		{
			const journal = (name) => SessionManager.create(agentDir, join(agentDir, `journal-bridge-warmer-${name}`));
			const manager = journal("parked");
			const sub = { kind: "sub", id: "Reviewer", name: "reviewer", depth: 1, parentId: "Main" };
			const round = async (manager, identity = sub) => {
				const next = await hostBinding(await bind(), manager, identity);
				runners.push(next.runner);
				await turn(next.options);
				return { ...next, slot: slots.at(-1), mirrorId: queries.at(-1).options.resume ?? queries.at(-1).options.sessionId };
			};
			const finished = await round(journal("finished"));
			const settled = queries.length;
			finished.slot.fire();
			await new Promise((resolve) => schedule(resolve, 50));
			assert.equal(queries.length, settled, "a subagent that finished for the first time is not refreshed");
			const first = await round(manager);
			await first.runner.emit({ type: "session_shutdown" });
			assert.equal(first.slot.cancelled, true, "a subagent parked for the first time is not refreshed");

			const second = await round(manager);
			await second.runner.emit({ type: "session_shutdown" });
			assert.equal(second.slot.cancelled, false, "one that was messaged again keeps its refresh while parked");
			const sent = queries.length;
			const armed = slots.length;
			messages = [warmUsage, warmThinking];
			second.slot.fire();
			await settle(() => slots.length === armed + 1);
			assert.equal(queries.length, sent + 1);
			assert.equal(queries.at(-1).options.resume, second.mirrorId);
			assert.equal(queries.at(-1).options.forkSession, true);

			const pendingRefresh = slots.at(-1);
			const third = await round(manager);
			assert.equal(pendingRefresh.cancelled, true, "reviving it hands the session over and stops the parked refreshes");
			await third.runner.emit({ type: "session_shutdown" });
			assert.equal(third.slot.cancelled, false);
			await host.runner.emit({ type: "session_switch", reason: "new" });
			assert.equal(third.slot.cancelled, true, "leaving the main conversation stops them too");

			const open = await round(manager);
			await host.runner.emit({ type: "session_switch", reason: "new" });
			await open.runner.emit({ type: "session_shutdown" });
			assert.equal(open.slot.cancelled, true, "a subagent closed after the main conversation was left is not refreshed");

			const main = { kind: "main", id: "Main", name: "main", depth: 0 };
			const mainManager = journal("reopened-main");
			await (await round(mainManager, main)).runner.emit({ type: "session_shutdown" });
			const reopenedMain = await round(mainManager, main);
			await reopenedMain.runner.emit({ type: "session_shutdown" });
			assert.equal(reopenedMain.slot.cancelled, true, "a closed main conversation is not refreshed");

			const billed = journal("overage");
			const extra = await round(billed);
			assert.match((await run([overage, success("never")], context, extra.options)).errorMessage, /Extra Usage/);
			await extra.runner.emit({ type: "session_shutdown" });
			const unarmed = slots.length;
			await (await round(billed)).runner.emit({ type: "session_shutdown" });
			await round(billed);
			assert.equal(slots.length, unarmed, "Extra Usage still blocks refreshes after a revive");

			const sibling = journal("sibling-overage");
			await (await round(sibling)).runner.emit({ type: "session_shutdown" });
			const parkedSibling = await round(sibling);
			await parkedSibling.runner.emit({ type: "session_shutdown" });
			assert.equal(parkedSibling.slot.cancelled, false);
			assert.match((await run([overage, success("never")], context, host.options)).errorMessage, /Extra Usage/);
			assert.equal(parkedSibling.slot.cancelled, true, "Extra Usage in another conversation stops a parked subagent's refreshes");

			const background = journal("background-overage");
			await (await round(background)).runner.emit({ type: "session_shutdown" });
			const parked = await round(background);
			await parked.runner.emit({ type: "session_shutdown" });
			const alerts = [];
			await startBinding(binding, { model, ui: { notify: (text) => alerts.push(text) } });
			messages = [overage, success("never")];
			parked.slot.fire();
			await settle(() => alerts.some((text) => /background subagent.*Extra Usage/.test(text)));
			assert.equal(queries.at(-1).closed, true);

			const shared = journal("replaced");
			await (await round(shared)).runner.emit({ type: "session_shutdown" });
			const holder = await round(shared);
			const rival = await round(shared);
			await holder.runner.emit({ type: "session_shutdown" });
			assert.equal(holder.slot.cancelled, false);
			await rival.runner.emit({ type: "session_shutdown" });
			assert.equal(holder.slot.cancelled, true, "a replaced parked session is not refreshed");

			const crowded = journal("evicted");
			await (await round(crowded)).runner.emit({ type: "session_shutdown" });
			const evicted = await round(crowded);
			await evicted.runner.emit({ type: "session_shutdown" });
			assert.equal(evicted.slot.cancelled, false);
			for (let i = 0; i < 64; i++) await (await round(journal(`crowd-${i}`))).runner.emit({ type: "session_shutdown" });
			assert.equal(evicted.slot.cancelled, true, "a parked session dropped from the map is not refreshed");
		}

		// 100K tokens pays off on the plan's break-even rule but not on OMP's dollar floor, so
		// a refresh shows that a login confirmed after the turn ended still reached its recipe.
		writeFileSync(configPath, originalConfig);
		const info = accountInfo;
		const late = Promise.withResolvers();
		const lateHost = await hostBinding(await bind(), SessionManager.create(agentDir, join(agentDir, "journal-bridge-warmer-late")));
		runners.push(lateHost.runner);
		const inherited = providerFor(lateHost.binding);
		accountInfo = late.promise;
		await turn(lateHost.options, 100_000, inherited);
		const lateSlot = slots.at(-1);
		accountInfo = info;
		late.resolve(info);
		await new Promise((resolve) => schedule(resolve, 20));
		const lateBefore = queries.length;
		messages = [warmUsage, warmThinking];
		lateSlot.fire();
		await settle(() => queries.length === lateBefore + 1);

		// A conversation blocked in a tool call is refreshed too: its next request is certain to come.
		const toolHost = async (name, cacheWarming, identity, manager = SessionManager.create(agentDir, join(agentDir, `journal-tool-wait-${name}`))) => {
			const host = await hostBinding(await bind(), manager, identity, Settings.isolated({ "secrets.enabled": false, "providers.cacheWarming": cacheWarming }));
			Object.assign(host, { manager, busy: false, model: priced });
			host.runner.initialize({}, { isIdle: () => !host.busy, getModel: () => host.model, getSystemPrompt: () => context.systemPrompt });
			await host.runner.emit({ type: "session_start" }); // OMP starts the session on an initialized runner.
			runners.push(host.runner);
			return host;
		};
		// Parks a query on one tool call; the SDK turn ends once the result arrives.
		const park = async (host, id, { signal, usage, selected = priced } = {}) => {
			let onResult;
			messages = async function* (closed) {
				const { mcpServers } = queries.at(-1).options;
				const [, delta, stop] = turnFrames(0);
				// Read, not written: a large write would hold the tool result back (cache-settle.ts).
				yield { ...warmUsage, event: { ...warmUsage.event, message: { id: `msg_${id}`,
					usage: { ...warmUsage.event.message.usage, cache_read_input_tokens: 1_000_000, ...usage } } } };
				yield { type: "stream_event", event: { type: "content_block_start", index: 0,
					content_block: { type: "tool_use", id, name: "mcp__custom-tools__read", input: {} } } };
				yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
				yield { ...delta, event: { ...delta.event, delta: { stop_reason: "tool_use" } } };
				yield stop;
				const result = await Promise.race([closed, withToolClient(mcpServers["custom-tools"], (client) =>
					client.callTool({ name: "read", arguments: {} }, undefined, { timeout: 60_000 }))]);
				onResult?.();
				if (result) yield* turnFrames(1_000_000);
			};
			host.busy = true;
			const provider = providerFor(host.binding);
			const call = await provider.streamSimple(selected, context, { ...host.options, signal }).result();
			assert.equal(call.stopReason, "toolUse", call.errorMessage);
			await new Promise(setImmediate);
			return { query: queries.at(-1), finish: async (delivered) => {
				onResult = delivered;
				const next = { ...context, messages: [...context.messages, call, toolResult(id, "finished")] };
				const result = await provider.streamSimple(priced, next, host.options).result();
				assert.equal(result.stopReason, "stop", result.errorMessage);
				host.busy = false;
				await new Promise(setImmediate);
			} };
		};
		const quietAfter = async (slot, why) => {
			const sent = queries.length;
			slot.fire();
			await new Promise((resolve) => schedule(resolve, 50));
			assert.equal(queries.length, sent, why);
		};

		// OMP caps subagents at "streaming": tool waits only.
		const sub = await toolHost("subagent", "streaming", { kind: "sub", id: "waiter", name: "waiter", depth: 1, parentId: "Main" });
		let armed = slots.length;
		const waiting = await park(sub, "toolu_wait");
		assert.equal(slots.length, armed + 1, "a tool call arms a refresh");
		messages = async function* () {
			yield warmUsage;
			// Another tool of the same batch finishes meanwhile, and OMP journals its result.
			sub.manager.appendMessage(toolResult("toolu_other", "quick"));
			yield warmThinking;
		};
		slots.at(-1).fire();
		await settle(() => slots.length === armed + 2);
		const refresh = queries.at(-1);
		assert.notEqual(refresh, waiting.query);
		assert.equal(refresh.options.resume, waiting.query.options.sessionId, "the refresh reads the running conversation");
		assert.equal(refresh.options.forkSession, true);
		assert.equal(refresh.options.persistSession, false);
		assert.equal(refresh.closed, true);
		assert.equal(waiting.query.closed, false, "the refresh leaves the running query alone");
		const rearmed = slots.at(-1);
		let cancelledByResult;
		await waiting.finish(() => { cancelledByResult = rearmed.cancelled; });
		assert.equal(cancelledByResult, true, "the tool result cancels the pending refresh");
		await quietAfter(rearmed, "a queued callback cannot refresh after the tool result");
		await quietAfter(slots.at(-1), "streaming mode does not refresh the settled conversation");

		// A tool result that arrives during a refresh ends it, and the settled conversation still gets its own.
		const racing = await toolHost("race", "idle");
		const raced = await park(racing, "toolu_race");
		const inFlight = Promise.withResolvers();
		messages = async function* (closed) { inFlight.resolve(); await closed; };
		slots.at(-1).fire();
		await inFlight.promise;
		const cut = queries.at(-1);
		armed = slots.length;
		let closedByResult;
		await raced.finish(() => { closedByResult = cut.closed; });
		assert.equal(closedByResult, true, "the tool result closes an active refresh");
		assert.equal(slots.length, armed + 1, "the finished turn arms its idle refresh");

		// Refreshes stop when they have cost as much as the miss: here one of 13M tokens.
		const costly = await toolHost("spend", "idle");
		await park(costly, "toolu_spend");
		messages = [{ ...warmUsage, event: { ...warmUsage.event, message: { usage: {
			...warmUsage.event.message.usage, cache_read_input_tokens: 13_000_000 } } } }, warmThinking];
		armed = slots.length;
		slots.at(-1).fire();
		await settle(() => slots.length === armed + 1);
		await quietAfter(slots.at(-1), "refreshes stop once they cost as much as the miss");

		// Or when one finds the cache gone: it wrote the whole prompt, and the next would too.
		// The first fork of a tool wait always writes its own short prompt, so a small write is not a miss.
		for (const [name, rearms, message] of [
			["small-write", true, { usage: { cache_read_input_tokens: 5_000, cache_creation_input_tokens: 300 } }],
			["miss", false, { usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000 } }],
			["partial-miss", false, { usage: { cache_read_input_tokens: 5_000, cache_creation_input_tokens: 6_000 } }],
			["other-model", false, { model: "claude-other-1" }],
		]) {
			const host = await toolHost(name, "idle");
			await park(host, `toolu_${name}`);
			messages = [{ ...warmUsage, event: { ...warmUsage.event, message: { ...message,
				usage: { ...warmUsage.event.message.usage, ...message.usage } } } }, warmThinking];
			armed = slots.length;
			const sent = queries.length;
			slots.at(-1).fire();
			await settle(() => queries.length === sent + 1 && queries.at(-1).closed);
			await new Promise((resolve) => schedule(resolve, 20));
			assert.equal(slots.length, armed + (rearms ? 1 : 0), `refresh "${name}" ${rearms ? "arms the next" : "arms no other"}`);
		}

		// And 30 minutes into the wait, whatever they cost.
		const long = await toolHost("horizon", "idle");
		await park(long, "toolu_horizon");
		messages = [warmUsage, warmThinking];
		const now = Date.now;
		try {
			let refreshes = 0;
			for (let elapsed = expectedDelay; ; elapsed += expectedDelay) {
				Date.now = () => now() + elapsed;
				armed = slots.length;
				const sent = queries.length;
				slots.at(-1).fire();
				await settle(() => queries.length === sent + 1 && queries.at(-1).closed);
				await new Promise((resolve) => schedule(resolve, 20));
				refreshes++;
				if (slots.length === armed) break;
				assert.ok(refreshes < 10, "the time limit stops the refreshes");
			}
			assert.equal(refreshes, 6, "270s apart within 30 minutes");
		} finally { Date.now = now; }

		// The limit also holds for a timer that fires a little late.
		const edge = await toolHost("edge", "idle");
		await park(edge, "toolu_edge");
		messages = [warmUsage, warmThinking];
		try {
			// Each refresh is due 270s after the one before, so the seventh is due just before the 30 minutes end.
			for (const elapsed of [170_000, 440_000, 710_000, 980_000, 1_250_000, 1_520_000]) {
				Date.now = () => now() + elapsed;
				armed = slots.length;
				slots.at(-1).fire();
				await settle(() => slots.length === armed + 1);
			}
			Date.now = () => now() + 1_801_000;
			await quietAfter(slots.at(-1), "no refresh is sent after 30 minutes");
		} finally { Date.now = now; }

		// A run can end without returning the tool's result, or go on with another model.
		const ended = await toolHost("ended", "idle");
		await park(ended, "toolu_ended");
		ended.busy = false;
		await quietAfter(slots.at(-1), "a tool wait ends with OMP's run");
		const switched = await toolHost("switched", "idle");
		await park(switched, "toolu_switched");
		for (const other of [{ provider: "other" }, { id: "claude-other-1" }]) {
			switched.model = { ...priced, ...other };
			await quietAfter(slots.at(-1), `a conversation moved to another ${Object.keys(other)[0]} is not refreshed`);
		}

		// With promptCacheTtl "default" the lifetime is Claude Code's choice; its reply says which it was.
		const { promptCache: _promptCache, ...undeclared } = priced;
		const hourly = await toolHost("hour", "idle");
		armed = slots.length;
		await park(hourly, "toolu_hour", { selected: undeclared, usage: {
			cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 } } });
		assert.equal(slots.length, armed, "a one-hour cache outlasts the 30 minutes and needs no refresh");

		// The cache lives from the request, not from the end of its reply: a minute-long reply uses up a minute of it.
		const slow = await toolHost("slow-reply", "idle");
		try {
			messages = async function* () {
				const [start, ...rest] = turnFrames(1_000_000);
				yield start;
				Date.now = () => now() + 60_000;
				yield* rest;
			};
			const reply = await providerFor(slow.binding).streamSimple(priced, context, slow.options).result();
			assert.equal(reply.stopReason, "stop", reply.errorMessage);
			await new Promise(setImmediate);
			const { delay } = slots.at(-1);
			assert.ok(delay <= expectedDelay - 60_000 && delay > expectedDelay - 70_000, `refresh in ${delay}ms`);
		} finally { Date.now = now; }

		// A refresh that read the prompt restarts the ledger's clock, so a later miss is still reported.
		const missed = await toolHost("ledger", "idle");
		const lost = await park(missed, "toolu_ledger");
		messages = [{ ...warmUsage, event: { ...warmUsage.event, message: { usage: {
			...warmUsage.event.message.usage, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 300 } } } }, warmThinking];
		try {
			Date.now = () => now() + 265_000;
			armed = slots.length;
			slots.at(-1).fire();
			await settle(() => slots.length === armed + 1);
			Date.now = () => now() + 465_000;
			await lost.finish();
		} finally { Date.now = now; }
		const lastTurn = readFileSync(join(process.env.PI_CODING_AGENT_DIR, "claude-bridge", "usage-ledger.jsonl"), "utf8")
			.trim().split("\n").map(JSON.parse).findLast((row) => row.kind === "turn");
		assert.ok(lastTurn.miss?.lost >= 1_000_000, `the miss after a refresh is ledgered: ${JSON.stringify(lastTurn)}`);

		// A timer that fires late, as after the machine slept, finds the cache gone and sends nothing.
		const slept = await toolHost("sleep", "idle");
		await park(slept, "toolu_sleep");
		try {
			Date.now = () => now() + 600_000;
			await quietAfter(slots.at(-1), "an expired cache is not refreshed");
		} finally { Date.now = now; }

		// An abort ends the wait and its refreshes.
		const stopped = await toolHost("abort", "idle");
		const controller = new AbortController();
		await park(stopped, "toolu_abort", { signal: controller.signal });
		const pendingAbort = slots.at(-1);
		controller.abort();
		assert.equal(pendingAbort.cancelled, true, "an abort cancels the pending refresh at once");
		await quietAfter(pendingAbort, "an aborted tool wait is not refreshed");

		// OMP closes a subagent in the middle of a tool call. This one was messaged again before,
		// so a settled close keeps its refresh; the interrupted query must not.
		const waiter = { kind: "sub", id: "Reviver", name: "reviver", depth: 1, parentId: "Main" };
		const closing = await toolHost("closed", "idle", waiter);
		const reopen = () => toolHost("closed", "idle", waiter, closing.manager);
		const settledClose = async (host) => {
			await turn(host.options, 1_000_000, providerFor(host.binding));
			await host.runner.emit({ type: "session_shutdown" });
		};
		await settledClose(closing);
		await settledClose(await reopen());
		assert.equal(slots.at(-1).cancelled, false, "a settled close of the revived subagent keeps its refresh");
		const reopened = await reopen();
		const interrupted = await park(reopened, "toolu_closed");
		const pendingClose = slots.at(-1);
		assert.equal(pendingClose.cancelled, false, "its next tool wait arms a refresh");
		await reopened.runner.emit({ type: "session_shutdown" });
		assert.equal(interrupted.query.closed, true);
		assert.equal(pendingClose.cancelled, true, "closing a subagent in a tool wait cancels its pending refresh");
		await quietAfter(pendingClose, "a queued callback cannot refresh after the close");

		// The close can also come while a refresh is running, on a first run and after a revive.
		const starter = { kind: "sub", id: "Starter", name: "starter", depth: 1, parentId: "Main" };
		for (const [name, host] of [["first-run", await toolHost("refreshing", "idle", starter)], ["revived", await reopen()]]) {
			const wait = await park(host, `toolu_refreshing_${name}`);
			let started = false;
			messages = async function* (closed) { yield warmUsage; started = true; await closed; };
			armed = slots.length;
			slots.at(-1).fire();
			await settle(() => started);
			const running = queries.at(-1);
			assert.notEqual(running, wait.query);
			assert.equal(running.closed, false);
			await host.runner.emit({ type: "session_shutdown" });
			assert.equal(running.closed, true, `${name}: closing a subagent closes its running refresh`);
			assert.equal(wait.query.closed, true, `${name}: and its waiting query`);
			await new Promise((resolve) => schedule(resolve, 50));
			assert.equal(slots.length, armed, `${name}: a refresh cut by the close arms no other`);
		}

		const disabled = await toolHost("off", "off");
		await park(disabled, "toolu_off");
		await quietAfter(slots.at(-1), "cache warming off covers tool waits");
	} finally {
		globalThis.setTimeout = schedule;
		globalThis.clearTimeout = unschedule;
		for (const runner of runners) await runner.emit({ type: "session_shutdown" });
		accountInfo = originalAccount;
		writeFileSync(configPath, originalConfig);
	}
	console.log("ok   on OMP 19.5+ the bridge sends its own idle refreshes, rearms after a hit, and honours turns, economics and Cache Warming off");
	console.log("ok   a conversation blocked in a tool call is refreshed until its result, an abort, the spend limit or 30 minutes");
}
{
	const directory = join(agentDir, "journal-lifecycle");
	const main = await hostBinding(parent, SessionManager.create(agentDir, directory));
	const park = async (host, id) => {
		messages = async function* (closed) { yield toolRequest(id); await closed; };
		assert.equal((await registered.streamSimple(model, context, host.options).result()).stopReason, "toolUse");
		return queries.at(-1);
	};
	const parentQuery = await park(main, "toolu_parent");
	const sub = (name) => ({ kind: "sub", id: name, name, depth: 1, parentId: "Main" });
	const sibling = await hostBinding(children[0], SessionManager.create(agentDir, directory), sub("sibling"));
	const siblingQuery = await park(sibling, "toolu_sibling");
	const child = await hostBinding(children[1], SessionManager.create(agentDir, directory), sub("child"));
	const childQuery = await park(child, "toolu_child");
	await child.runner.emit({ type: "session_shutdown" });
	assert.equal(childQuery.closed, true);
	assert.equal(parentQuery.closed, false);
	assert.equal(siblingQuery.closed, false);
	await sibling.runner.emit({ type: "session_shutdown" });
	assert.equal(siblingQuery.closed, true);
	assert.equal(parentQuery.closed, false);
	await main.runner.emit({ type: "session_shutdown" });
	assert.equal(parentQuery.closed, true);
}
console.log("ok   OMP parent, child and sibling lifecycle events close only their own parked query");
{
	// OMP parks an idle subagent: it disposes the session, then reopens its file in a new binding.
	const { sessionPath } = await import("../src/session-extend.ts");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const identity = { kind: "sub", id: "Reviewer", name: "reviewer", depth: 1, parentId: "Main" };
	const ask = (content, timestamp) => ({ role: "user", content, timestamp });
	const mirrorText = "Claude Code's own record";
	const settled = async (name) => {
		const manager = SessionManager.create(cwd, join(agentDir, `journal-revive-${name}`));
		const host = await hostBinding(await bind(), manager, identity);
		const prompt = ask("first round", 1);
		const reply = await run([assistant("first verdict"), success("first verdict")], { ...context, messages: [prompt] }, host.options);
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		const mirrorId = queries.at(-1).options.sessionId;
		const file = sessionPath(mirrorId, cwd);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify({ type: "user", sessionId: mirrorId, uuid: "u1", parentUuid: null, message: { role: "user", content: mirrorText } })}\n`);
		manager.appendMessage(prompt);
		manager.appendMessage(reply);
		await manager.flush();
		return { host, manager, mirrorId };
	};
	const revive = async (manager) => {
		const reopened = await SessionManager.open(manager.getSessionFile());
		assert.equal(reopened.getSessionId(), manager.getSessionId());
		return { ...await hostBinding(await bind(), reopened, identity), history: reopened.buildSessionContext().messages };
	};
	const followUp = async (host, history) => {
		const result = await run([success("second verdict")], { ...context, messages: [...history, ask("second round", 3)] }, host.options);
		assert.equal(result.stopReason, "stop", result.errorMessage);
		return queries.at(-1).options;
	};

	const parked = await settled("kept");
	await parked.host.runner.emit({ type: "session_shutdown" });
	const revived = await revive(parked.manager);
	const twin = await revive(parked.manager);
	assert.equal((await followUp(revived, revived.history)).resume, parked.mirrorId, "a revived subagent resumes the session it was parked with");
	assert.notEqual((await followUp(twin, twin.history)).resume, parked.mirrorId, "only one binding takes a parked session over");
	await revived.runner.emit({ type: "session_shutdown" });
	await twin.runner.emit({ type: "session_shutdown" });

	const rewritten = await settled("rewritten");
	await rewritten.host.runner.emit({ type: "session_shutdown" });
	const changed = await revive(rewritten.manager);
	const { resume } = await followUp(changed, [ask("another first round", 1), ...changed.history.slice(1)]);
	assert.doesNotMatch(readFileSync(sessionPath(resume, cwd), "utf8"), new RegExp(mirrorText), "a changed history is rebuilt, not resumed");
	await changed.runner.emit({ type: "session_shutdown" });

	const busy = await settled("busy");
	messages = async function* (closed) { yield toolRequest("toolu_busy"); await closed; };
	const second = ask("cut-off round", 3);
	assert.equal((await registered.streamSimple(model, { ...context, messages: [...busy.manager.buildSessionContext().messages, second] },
		busy.host.options).result()).stopReason, "toolUse");
	assert.equal(queries.at(-1).options.resume, busy.mirrorId);
	await busy.host.runner.emit({ type: "session_shutdown" });
	const recovered = await revive(busy.manager);
	const rotated = (await followUp(recovered, recovered.history)).resume;
	assert.ok(rotated);
	assert.notEqual(rotated, busy.mirrorId, "a session closed mid-turn is not resumed in place: its writer may still be flushing");
	assert.match(readFileSync(sessionPath(rotated, cwd), "utf8"), new RegExp(mirrorText), "its records up to that turn are kept");
	await recovered.runner.emit({ type: "session_shutdown" });
}
console.log("ok   a parked subagent resumes its Claude session on revive, once, and only while its history still matches");
{
	const { readdirSync } = await import("node:fs");
	const binding = await bind();
	const manager = SessionManager.inMemory(askContext.cwd);
	const { runner, options } = await hostBinding(binding, manager);
	const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
	const beforeFiles = readdirSync(projects, { recursive: true }).sort();
	for (const opts of [options, { ...options, parentSessionId: options.sessionId, sessionId: `${options.sessionId}:side:one` }]) {
		const result = await run([success("memory only")], context, opts);
		assert.equal(result.content[0]?.text, "memory only");
		assert.equal(queries.at(-1).options.persistSession, false);
		assert.equal(queries.at(-1).options.resume, undefined);
		assert.equal(queries.at(-1).options.sessionId, undefined);
	}
	const before = queries.length;
	const warm = await run([], context, { ...options, maxTokens: 1 });
	assert.match(warm.errorMessage, /cache refresh/);
	assert.equal(queries.length, before, "no refresh is sent for an in-memory conversation");
	// Consecutive user messages form one prompt. A completed exchange requires a transcript.
	const prior = { role: "assistant", content: [{ type: "text", text: "prior answer" }], stopReason: "stop", timestamp: 2 };
	const history = { ...context, messages: [{ role: "user", content: "prior", timestamp: 1 }, prior, ...context.messages] };
	assert.match((await run([success("never")], history, options)).errorMessage, /persistence is off/);
	manager.appendMessage(history.messages[0]);
	const delegated = binding.extensions[0].tools.get("AskClaude").definition;
	const result = await delegated.execute("memory", { prompt: "do not save", isolated: false }, undefined, undefined, { ...askContext, sessionManager: manager });
	assert.match(result.content[0].text, /requires a persistent OMP session/);
	assert.equal(queries.length, before);
	assert.deepEqual(readdirSync(projects, { recursive: true }).sort(), beforeFiles);
	await runner.emit({ type: "session_shutdown" });
}
console.log("ok   in-memory OMP main, side, and shared delegation do not create Claude transcript artifacts");
{
	const { SessionManager } = await import("@oh-my-pi/pi-coding-agent/session/session-manager");
	const { SecretObfuscator, deobfuscateToolArguments } = await import("@oh-my-pi/pi-coding-agent/secrets");
	const binding = await bind();
	const delegated = binding.extensions[0].tools.get("AskClaude").definition;
	const manager = SessionManager.inMemory(askContext.cwd);
	manager.appendMessage({ role: "user", content: "fixture-history-secret", timestamp: 1 });
	const ctx = { ...askContext, sessionManager: manager };
	const enabled = Settings.isolated({ "secrets.enabled": true });
	await startBinding(binding, ctx, enabled);
	// OMP 19.4.2+ declares "auto" | "on" | "off"; older releases only take a boolean.
	const { SECRETS_MODES } = await import("@oh-my-pi/pi-coding-agent/secrets/settings");
	for (const mode of (SECRETS_MODES ?? []).filter((m) => m !== "off")) {
		const other = await bind();
		await startBinding(other, ctx, Settings.isolated({ "secrets.enabled": mode }));
		const blocked = await other.extensions[0].tools.get("AskClaude").definition.execute("mode", { prompt: "x", isolated: true }, undefined, undefined, ctx);
		assert.match(blocked.content[0].text, /Hide Secrets/, `Hide Secrets "${mode}" blocks delegation`);
		assert.match(blocked.content[0].text, /`\^`.*claude-bridge model/, "the refusal says how to ask Claude through OMP's filter");
	}
	const secret = "fixture-argument-secret";
	const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
	const params = deobfuscateToolArguments(obfuscator, { prompt: obfuscator.obfuscate(secret) });
	assert.equal(params.prompt, secret, "OMP restores the actual value for the local tool");
	const before = queries.length;
	const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
	const beforeFiles = readdirSync(projects, { recursive: true }).sort();
	messages = [success("unexpected delegation")];
	for (const isolated of [false, true]) {
		const result = await delegated.execute("private", { ...params, isolated }, undefined, undefined, ctx);
		assert.match(result.content[0].text, /Hide Secrets/);
		assert.equal(queries.length, before, "neither history nor a restored tool argument reaches the SDK");
		assert.deepEqual(readdirSync(projects, { recursive: true }).sort(), beforeFiles);
	}
}
console.log("ok   AskClaude fails closed under the owning session's Hide Secrets policy");
{
	const configPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const original = readFileSync(configPath, "utf8");
	const bindBilling = async (billing, allowExtraUsage = false) => {
		const config = JSON.parse(original);
		config.provider = { ...config.provider, billing, allowExtraUsage };
		writeFileSync(configPath, JSON.stringify(config));
		return bind();
	};
	const savedKey = process.env.ANTHROPIC_API_KEY;
	const savedToken = process.env.ANTHROPIC_AUTH_TOKEN;
	try {
		eagerPrompt = true;
		process.env.ANTHROPIC_API_KEY = "fixture-key";
		process.env.ANTHROPIC_AUTH_TOKEN = "fixture-bearer";
		const apiBinding = await bindBilling("apiKey");
		const api = providerFor(apiBinding);
		await startBinding(apiBinding, askContext);
		const apiAsk = apiBinding.extensions[0].tools.get("AskClaude").definition;
		accountInfo = { apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" };
		const apiFailure = await run([success("must not run")], context, { sessionId: "billing-bearer" }, api);
		assert.match(apiFailure.errorMessage, /billing.*apiKey/i);
		const apiAskFailure = await apiAsk.execute("billing", { prompt: "must not run", isolated: true }, undefined, undefined, askContext);
		assert.match(apiAskFailure.content[0].text, /billing.*apiKey/i);
		delete process.env.ANTHROPIC_AUTH_TOKEN;
		accountInfo = { apiProvider: "anthropicGoogleCloud" };
		assert.match((await run([success("must not run")], summaryContext, {}, api)).errorMessage, /billing.*apiKey/i);

		const subBinding = await bindBilling("subscription");
		const sub = providerFor(subBinding);
		await startBinding(subBinding, askContext);
		const subAsk = subBinding.extensions[0].tools.get("AskClaude").definition;
		accountInfo = { apiProvider: "firstParty", subscriptionType: "Claude Pro" };
		const options = { sessionId: "billing-subscription" };
		assert.equal((await run([success("verified")], context, options, sub)).content[0]?.text, "verified");
		const replay = () => run([warmUsage, warmThinking], context, { ...options, maxTokens: 1 }, sub);
		assert.equal((await replay()).usage.cacheRead, 5000, "a verified SDK subscription may omit the key source");
		for (const info of [
			{ apiProvider: "firstParty" },
			{ apiProvider: "firstParty", subscriptionType: "Claude Pro", tokenSource: "ANTHROPIC_AUTH_TOKEN" },
			{ apiProvider: "firstParty", subscriptionType: "Claude Pro", apiKeySource: "apiKeyHelper" },
		]) {
			accountInfo = info;
			const warm = await replay();
			assert.match(warm.errorMessage, /billing.*subscription/i);
			assert.deepEqual(queries.at(-1).delivered, []);
			await queries.at(-1).pulled;
			assert.equal(queries.at(-1).input, undefined, "a warm replay must verify billing before sending its prompt");
		}
		for (const [ctx, opts] of [[context, { sessionId: "billing-helper" }], [summaryContext, {}]]) {
			const before = queries.length;
			const failure = await run([success("must not run")], ctx, opts, sub);
			assert.match(failure.errorMessage, /billing.*subscription/i);
			assert.equal(queries.length, before + 1);
			assert.equal(queries.at(-1).delivered.length, 0);
			await queries.at(-1).pulled;
			assert.equal(queries.at(-1).input, undefined, "the prompt remains behind the gate");
		}
		const subFailure = await subAsk.execute("billing", { prompt: "must not run", isolated: true }, undefined, undefined, askContext);
		assert.match(subFailure.content[0].text, /billing.*subscription/i);
		assert.equal(queries.at(-1).delivered.length, 0);
		await queries.at(-1).pulled;
		assert.equal(queries.at(-1).input, undefined);

		// Both sessions use the shared registry's stream callback; the runner
		// that owns the request, not the most recent registration, sets policy.
		const journal = join(agentDir, "journal-billing-rebind");
		const first = await hostBinding(subBinding, SessionManager.create(agentDir, journal));
		let second;
		const entered = Promise.withResolvers();
		const release = Promise.withResolvers();
		try {
			accountInfo = { apiProvider: "firstParty", subscriptionType: "Claude Pro" };
			const seed = await run([success("primed")], context, first.options);
			assert.equal(seed.content[0]?.text, "primed", seed.errorMessage);
			const followup = { ...context, messages: [...context.messages, seed, { ...context.messages[0], content: "next turn" }] };
			const before = queries.length;
			accountInfo = { apiProvider: "firstParty" };
			messages = [success("unexpected unverified reply")];
			const pending = registered.streamSimple(model, followup, {
				...first.options,
				async onPayload(...args) {
					await first.options.onPayload(...args);
					entered.resolve();
					await release.promise;
				},
			}).result();
			await Promise.race([entered.promise, pending.then(() => { throw new Error("request did not wait for dispatch"); })]);
			assert.equal(queries.length, before);
			second = await hostBinding(await bindBilling("inherit", true), SessionManager.create(agentDir, journal));
			release.resolve();
			const withheld = await pending;
			assert.match(withheld.errorMessage, /billing.*subscription/i);
			const blocked = queries.at(-1);
			await blocked.pulled;
			assert.equal(blocked.input, undefined, "the pending subscription prompt remains withheld");
			assert.deepEqual(blocked.delivered, []);

			accountInfo = { apiProvider: "firstParty", subscriptionType: "Claude Pro" };
			const stillBlocked = await run([overage, success("unexpected overage reply")], context,
				{ ...first.options, sessionId: "billing-rebind-extra-usage" });
			assert.match(stillBlocked.errorMessage, /Extra Usage/);
			accountInfo = { apiProvider: "firstParty" };
			const inherited = await run([overage, success("inherit allows the configured route")], context, second.options);
			assert.equal(inherited.content[0]?.text, "inherit allows the configured route", inherited.errorMessage);
		} finally {
			release.resolve();
			await first.runner.emit({ type: "session_shutdown" });
			await second?.runner.emit({ type: "session_shutdown" });
		}
	} finally {
		eagerPrompt = false;
		accountInfo = {};
		if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = savedKey;
		if (savedToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
		else process.env.ANTHROPIC_AUTH_TOKEN = savedToken;
		writeFileSync(configPath, original);
	}
}
console.log("ok   explicit billing withholds prompts on conflicting environment and SDK routes");
console.log("ok   overlapping bindings keep their own billing gate and Extra Usage policy");
{
	const { createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
	const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	let pauseDispatch = false;
	const gate = {
		path: "fixture-gated-dispatch", resolvedPath: "fixture-gated-dispatch", error: null,
		factory: (pi) => pi.on("before_provider_request", async () => {
			if (!pauseDispatch) return;
			entered.resolve();
			await release.promise;
		}),
	};
	const { session } = await createAgentSession({
		cwd: agentDir, agentDir: process.env.PI_CODING_AGENT_DIR,
		model, modelRegistry: registry, authStorage: auth,
		sessionManager: SessionManager.inMemory(agentDir),
		settings: Settings.isolated({ "secrets.enabled": false }),
		preloadedPreparedExtensions: [...prepared, gate], disableExtensionDiscovery: true, cacheWarming: "off",
		deferStartupModelCacheHydration: true, deferInteractiveStartupWork: true, deferRetryFallbackValidation: true,
	});
	try {
		await initializeExtensions(session, { reportSendError: (_, error) => { throw error; }, reportRuntimeError: (error) => { throw error; } });
		const before = queries.length;
		await assert.rejects(session.runEphemeralTurn({ promptText: "capped", tools: false, maxTokens: 16 }), /does not support maxTokens/);
		assert.equal(queries.length, before);
		const { readdirSync } = await import("node:fs");
		const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
		const beforeFiles = readdirSync(projects, { recursive: true }).sort();
		const marker = "offline continuity marker";
		messages = async function* (_, input) {
			const original = queries.at(-1).input;
			assert.ok(original.some((block) => block.type === "text" && block.text.includes(marker)));
			yield success("I'll remember it.");
			const next = await input.next();
			if (next.done) return;
			const content = next.value.message.content;
			assert.match(typeof content === "string" ? content : content[0].text, /what was the marker/i);
			yield success(marker);
		};
		assert.equal(await session.prompt(`Remember this: ${marker}`), true);
		const memoryQuery = queries.at(-1);
		assert.equal(memoryQuery.options.persistSession, false);
		assert.equal(memoryQuery.options.resume, undefined);
		assert.equal(memoryQuery.options.sessionId, undefined);
		assert.equal(await session.prompt("What was the marker?"), true);
		const reply = session.messages.findLast(({ role }) => role === "assistant");
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.equal(reply.content.find(({ type }) => type === "text")?.text, marker);
		assert.equal(queries.length, before + 1, "both prompts used the same unsaved SDK conversation");
		assert.deepEqual(readdirSync(projects, { recursive: true }).sort(), beforeFiles);
		console.log("ok   real --no-session prompts follow up in one SDK query without a transcript");
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWvQAAAAASUVORK5CYII=";
		for (const promptText of ["describe the image", ""]) {
			messages = [success("A pixel.")];
			const reply = await session.runEphemeralTurn({ promptText, promptImages: [{ type: "image", mimeType: "image/png", data }], tools: false });
			assert.equal(reply.replyText, "A pixel.");
			const last = queries.at(-1);
			assert.deepEqual(last.options.tools, []);
			assert.equal(last.options.persistSession, false);
			assert.ok(last.input.some((block) => block.type === "image" && /^image\/(gif|jpeg|png|webp)$/.test(block.source.media_type) && block.source.data),
				`expected a supported image, saw ${last.input.map((block) => block.type).join(", ")}`);
			if (promptText) assert.ok(last.input.some((block) => block.type === "text" && block.text.includes(promptText)));
		}
		const count = queries.length;
		pauseDispatch = true;
		messages = [success("not dispatched")];
		const side = session.runEphemeralTurn({ promptText: "Pending side note", tools: false });
		const cancelled = assert.rejects(side, /Operation aborted/);
		await Promise.race([entered.promise, side]);
		await session.dispose();
		release.resolve();
		await cancelled;
		assert.equal(queries.length, count, "the disposed session must not launch an SDK request");
	} finally {
		release.resolve();
		await session.dispose();
	}
}
console.log("ok   real OMP tool-free side turns return replyText, retain images, and decline hard caps");
console.log("ok   disposing a bound OMP session cancels a side turn waiting to dispatch");
{
	const path = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const original = readFileSync(path, "utf8");
	const warn = console.error;
	const warnings = [];
	try {
		console.error = (message) => warnings.push(String(message));
		for (const config of [
			{ provider: { excludeModels: null, forceTwoHundredK: {}, forward: [] }, askClaude: "invalid" },
			{ provider: { billing: { toString: null } }, askClaude: { defaultMode: { toString: null } } },
			{ provider: { excludeModels: [null], forceTwoHundredK: ["opus", 1] }, askClaude: { forward: { skills: "yes" } } },
			{ provider: [] },
		]) {
			writeFileSync(path, JSON.stringify(config));
			applyExtensionProviders(await bind());
			assert.ok(registry.find("claude-bridge", model.id), "a bad config must not take the provider offline");
		}
		for (const field of ["provider.excludeModels", "provider.forceTwoHundredK", "provider.forward", "askClaude.forward.skills"]) {
			assert.ok(warnings.some((warning) => warning.includes(field)), `missing warning for ${field}`);
		}
	} finally {
		console.error = warn;
		writeFileSync(path, original);
	}
}
console.log("ok   malformed catalog and section fields cannot prevent OMP provider registration");

async function withSessionTool({ settings, sessionManager = SessionManager.inMemory(agentDir), ...tool }, test) {
	const { createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
	const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
	const { session } = await createAgentSession({
		cwd: agentDir, agentDir: process.env.PI_CODING_AGENT_DIR,
		model, modelRegistry: registry, authStorage: auth,
		sessionManager,
		settings: Settings.isolated({ "secrets.enabled": false, ...settings }),
		customTools: [{ label: tool.name, description: "An inert offline fixture", approval: "read", loadMode: "essential", ...tool }],
		preloadedPreparedExtensions: prepared, disableExtensionDiscovery: true, cacheWarming: "off",
		deferStartupModelCacheHydration: true, deferInteractiveStartupWork: true, deferRetryFallbackValidation: true,
	});
	try {
		await initializeExtensions(session, { reportSendError: (_, error) => { throw error; }, reportRuntimeError: (error) => { throw error; } });
		await test(session);
	} finally {
		await session.dispose();
	}
}

{
	const { readdirSync } = await import("node:fs");
	const { z } = await import("zod");
	const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
	const beforeFiles = readdirSync(projects, { recursive: true }).sort();
	const before = queries.length;
	const executed = [];
	const delivered = [];
	const intent = "Inspect offline fixture";
	await withSessionTool({
		name: "fixture_intent", settings: { "tools.intentTracing": true },
		parameters: z.object({ marker: z.string() }),
		execute: async (_id, args) => {
			executed.push(args);
			return { content: [{ type: "text", text: "inert tool result" }], details: {} };
		},
	}, async (session) => {
		messages = async function* () {
			yield { type: "assistant", message: { content: [
				{ type: "tool_use", id: "toolu_intent", name: "mcp__custom-tools__fixture_intent", input: { marker: "ticket", i: intent } },
			] } };
			const { options } = queries.at(-1);
			const result = await withToolClient(options.mcpServers["custom-tools"], (client) =>
				client.callTool({ name: "fixture_intent", arguments: { marker: "ticket", i: intent } }, undefined, { signal: AbortSignal.timeout(2000) }));
			delivered.push(result.content[0]?.text);
			yield success("continued after tool");
		};
		await session.prompt("Inspect the fixture.");
		const call = session.messages.flatMap((msg) => msg.role === "assistant" ? msg.content : []).find((block) => block.type === "toolCall");
		assert.equal(call?.intent, intent, "OMP annotated the retained assistant call");
		assert.deepEqual(executed, [{ marker: "ticket" }]);
		const answer = session.messages.findLast((msg) => msg.role === "assistant");
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		assert.equal(answer.content[0]?.text, "continued after tool");
		assert.deepEqual(delivered, ["inert tool result"]);
		assert.equal(queries.length, before + 1, "the SDK that issued the call received its result");
		assert.equal(queries.at(-1).options.persistSession, false);
	});
	assert.deepEqual(readdirSync(projects, { recursive: true }).sort(), beforeFiles);
}
console.log("ok   OMP tool intent labels do not interrupt an unsaved tool round");

{
	const { z } = await import("zod");
	const { sessionPath } = await import("../src/session-extend.ts");
	const opaque = { type: "redacted_thinking", data: "b3BhcXVlLXdpcmU=" };
	const kept = { type: "redactedThinking", data: opaque.data };
	const uuid = "00000000-0000-4000-8000-00000000f1a3";
	const reply = (id, name) => ({ type: "assistant", message: { content: [
		opaque, { type: "text", text: "Checking." }, { type: "tool_use", id, name: `mcp__custom-tools__${name}`, input: {} },
	] } });
	const callTool = (name) => withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
		client.callTool({ name, arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
	const redacted = (message) => message.content.filter((block) => block.type === "redactedThinking");

	// A real unsaved OMP session: there is no transcript to rebuild a replaced query from.
	const before = queries.length;
	let delivered;
	await withSessionTool({
		name: "fixture_redacted", parameters: z.object({}),
		execute: async () => ({ content: [{ type: "text", text: "tool output" }], details: {} }),
	}, async (session) => {
		messages = async function* (_, input) {
			yield reply("toolu_redacted_unsaved", "fixture_redacted");
			delivered = (await callTool("fixture_redacted")).content[0]?.text;
			yield { type: "assistant", message: { content: [opaque, { type: "text", text: "continued" }] } };
			yield success("continued");
			if (!(await input.next()).done) yield success("followed up");
		};
		for (const [prompt, text] of [["Use the fixture.", "continued"], ["And then?", "followed up"]]) {
			await session.prompt(prompt);
			const answer = session.messages.findLast(({ role }) => role === "assistant");
			assert.equal(answer.stopReason, "stop", answer.errorMessage);
			assert.equal(answer.content.find(({ type }) => type === "text")?.text, text);
		}
		assert.equal(delivered, "tool output");
		assert.equal(queries.length, before + 1, "the unsaved query that made the call gets its result and the next prompt");
		assert.deepEqual(session.messages.filter(({ role }) => role === "assistant").flatMap(redacted), [], "OMP dropped the blocks");
	});

	// OMP's own stream drops the block from the reply it hands back. The bridge's stream keeps it.
	const apiKey = await registry.getApiKey(model);
	const prompt = context.messages[0];
	const edit = (message, type, change) => ({ ...message, content: message.content.map((block) => block.type === type ? { ...block, ...change } : block) });
	const text = (call) => edit(call, "text", { text: "Edited." });
	const drop = (call) => ({ ...call, content: call.content.filter((block) => block.type !== "redactedThinking") });
	for (const [path, stream, blocks, edits] of [
		["dropped", streamSimple, [], {
			text, "tool arguments": (call) => edit(call, "toolCall", { arguments: { path: "other" } }),
			order: (call) => ({ ...call, content: call.content.toReversed() }),
			"added thinking": (call) => ({ ...call, content: [{ type: "thinking", thinking: "new", thinkingSignature: "sig" }, ...call.content] }),
		}],
		["kept", registered.streamSimple, [kept], {
			text, "text and dropped block": (call) => text(drop(call)),
			"replaced block": (call) => edit(call, "redactedThinking", { data: "b3RoZXI=" }),
			"block from another model": (call) => ({ ...call, model: "claude-opus-5-5" }),
		}],
	]) {
		const send = (messages, options, selected = model) => stream(selected, { ...context, messages }, { ...options, apiKey });
		const start = async (name) => {
			const options = { sessionId: `redacted-${path}-${name}`, cwd: agentDir };
			messages = async function* (closed) {
				yield reply("toolu_redacted_saved", "read");
				await Promise.race([closed, callTool("read").then((result) => { delivered = result.content[0]?.text; })]);
				yield { type: "assistant", uuid, message: { content: [opaque, { type: "text", text: "continued" }] } };
				yield success("continued");
			};
			const call = await send([prompt], options).result();
			assert.equal(call.stopReason, "toolUse", call.errorMessage);
			assert.deepEqual(redacted(call), blocks, path);
			return { options, call, parked: queries.at(-1) };
		};
		const result = toolResult("toolu_redacted_saved", "saved output");
		{
			delivered = undefined;
			const { options, call, parked } = await start("unchanged");
			const answer = await send([prompt, call, result], options).result();
			await new Promise(setImmediate);
			assert.equal(answer.stopReason, "stop", answer.errorMessage);
			assert.equal(delivered, "saved output", path);
			assert.equal(queries.at(-1), parked, `${path}: the running query receives its result`);
			assert.deepEqual(redacted(answer), blocks, path);
			// The finished reply still matches too: Auto-Learn forks its session and a follow-up resumes it.
			const mirrorId = parked.options.sessionId;
			const mirror = sessionPath(mirrorId, agentDir);
			mkdirSync(dirname(mirror), { recursive: true });
			writeFileSync(mirror, JSON.stringify({ type: "assistant", uuid, sessionId: mirrorId }) + "\n");
			const followUp = [prompt, call, result, answer, { ...prompt, timestamp: 9 }];
			for (const [forkSession, extra] of [[true, { sessionId: `redacted-${path}-fork`, promptCacheKey: options.sessionId }], [undefined, {}]]) {
				messages = [success("next")];
				assert.equal((await send(followUp, { ...options, ...extra }).result()).stopReason, "stop");
				await new Promise(setImmediate);
				assert.equal(queries.at(-1).options.resume, mirrorId, `${path}: the mirror is not rebuilt`);
				assert.equal(queries.at(-1).options.forkSession, forkSession);
				assert.match(readFileSync(mirror, "utf8"), new RegExp(uuid));
			}
		}
		for (const [name, change] of [...Object.entries(edits), ["model switch", (call) => call]]) {
			const { options, call, parked } = await start(name);
			messages = [success("rebuilt")];
			const changed = change(call);
			const selected = name === "model switch" ? registry.find("claude-bridge", "claude-opus-5-5") : model;
			const answer = await send([prompt, changed, result], options, selected).result();
			await new Promise(setImmediate);
			assert.equal(answer.stopReason, "stop", answer.errorMessage);
			assert.equal(parked.closed, true, `${path}, ${name}: a real edit still replaces the query`);
			const replacement = queries.at(-1);
			assert.notEqual(replacement, parked, `${path}, ${name}`);
			const mirror = readFileSync(sessionPath(replacement.options.resume, agentDir), "utf8");
			assert.match(mirror, /saved output/);
			assert.doesNotMatch(mirror, /incompatible content/);
			// Only a block OMP still holds, written by the model being asked, goes back to Claude.
			const replayed = name === "replaced block" ? "b3RoZXI=" : name === "text" && path === "kept" ? opaque.data : undefined;
			assert.deepEqual(mirror.trim().split("\n").map(JSON.parse).filter((record) => record.type === "assistant")
				.flatMap((record) => record.message.content).filter((block) => block.type === "redacted_thinking").map((block) => block.data),
			replayed ? [replayed] : [], `${path}, ${name}`);
		}
	}
}
console.log("ok   redacted thinking that OMP drops does not interrupt a tool round, and real edits still replace it");

{
	// A reply hits the output limit inside a tool call. OMP answers that call itself and asks for a smaller one.
	const { readdirSync } = await import("node:fs");
	const { z } = await import("zod");
	const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
	const event = (event) => ({ type: "stream_event", event });
	const name = "mcp__custom-tools__fixture_capped";
	const text = (index, text) => [
		event({ type: "content_block_start", index, content_block: { type: "text", text: "" } }),
		event({ type: "content_block_delta", index, delta: { type: "text_delta", text } }),
		event({ type: "content_block_stop", index }),
	];
	const call = (index, id, json, stop = true) => [
		event({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }),
		event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json } }),
		...(stop ? [event({ type: "content_block_stop", index })] : []),
	];
	const signed = (index) => [
		event({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }),
		event({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: "Plan." } }),
		event({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "c2lnbmVk" } }),
		event({ type: "content_block_stop", index }),
	];
	const redacted = (index) => [
		event({ type: "content_block_start", index, content_block: { type: "redacted_thinking", data: "b3BhcXVl" } }),
		event({ type: "content_block_stop", index }),
	];
	const reply = (id, blocks, stop) => [
		event({ type: "message_start", message: { id, usage: { input_tokens: 5 } } }), ...blocks,
		event({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 32 } }),
		event({ type: "message_stop" }),
	];
	// What Claude Code sends after interrupt(): its own notice, then the result of the stopped turn.
	const stopped = [
		{ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
		{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic]"], stop_reason: "max_tokens", usage: { input_tokens: 5, output_tokens: 32 } },
	];
	const promptText = ({ value }) => [value.message.content].flat().map((block) => block.text ?? block).join("\n");
	const callTool = (child, args) => withToolClient(child.options.mcpServers["custom-tools"],
		(client) => client.callTool({ name: "fixture_capped", arguments: args }, undefined, { signal: AbortSignal.timeout(2000) }));
	const cappedSession = async (test) => {
		const hung = Promise.withResolvers();
		const timer = setTimeout(() => hung.reject(new Error("a capped session hung")), 60_000);
		try { await Promise.race([runCapped(test), hung.promise]); } finally { clearTimeout(timer); }
	};
	const runCapped = async (test) => {
		const ran = [], before = queries.length, files = readdirSync(projects, { recursive: true }).sort();
		await withSessionTool({
			name: "fixture_capped", settings: { "retry.enabled": false, "tools.intentTracing": true }, parameters: z.object({ path: z.string() }),
			execute: async (_id, { path }) => { ran.push(path); return { content: [{ type: "text", text: `wrote ${path}` }], details: {} }; },
		}, (session) => test(session, ran, () => queries.slice(before)));
		assert.deepEqual(readdirSync(projects, { recursive: true }).sort(), files, "an unsaved session leaves no transcript");
	};
	const last = (session) => session.messages.findLast(({ role }) => role === "assistant");
	// Older OMP asks again without limit, so the cases where it gives up would never end.
	const ompGivesUp = Bun.semver.order((await import("@oh-my-pi/pi-utils")).VERSION, "19.8.13") >= 0;

	for (const [label, blocks] of [
		["text, then a cut call", [...text(0, "One."), ...call(1, "toolu_cut", '{"i":"Write it","path":"bi')]],
		["only a cut call", call(0, "toolu_cut", '{"path":"bi')],
		["a cut call without its stop frame", call(0, "toolu_cut", '{"path":"bi', false)],
		["a finished call", call(0, "toolu_cut", '{"path":"big"}')],
		["a finished call, then a cut one", [...call(0, "toolu_whole", '{"path":"big"}'), ...call(1, "toolu_cut", '{"path":"bi')]],
		// OMP drops redacted thinking from the reply it sends back.
		["redacted thinking, then a cut call", [...redacted(0), ...call(1, "toolu_cut", '{"path":"bi')]],
		["signed and redacted thinking, then a cut call", [...signed(0), ...redacted(1), ...call(2, "toolu_cut", '{"path":"bi')]],
		// The connection broke inside a call, and Claude Code's retry hit the limit.
		["a broken attempt, then a cut call", [...text(0, "One."), ...call(1, "toolu_lost", '{"path":"lo', false),
			event({ type: "message_start", message: { id: "retry", usage: { input_tokens: 5 } } }), ...text(0, "Two."), ...call(1, "toolu_cut", '{"path":"bi')]],
	]) await cappedSession(async (session, ran, started) => {
		let guidance, small, withdrawn;
		const finished = label.startsWith("a finished call");
		messages = async function* (_, input) {
			const child = queries.at(-1);
			yield success("Ready.");
			await input.next();
			for (const frame of reply("capped", blocks, "max_tokens")) {
				if (finished && frame.event.type === "message_delta") {
					// Claude Code starts a finished call at once, before it learns why the reply stopped.
					withdrawn = callTool(child, { path: "big" });
					await Bun.sleep(20);
				}
				yield frame;
			}
			await child.interrupted.promise;
			if (finished) withdrawn = await withdrawn;
			// A reply Claude Code had already begun must not reach OMP.
			yield* reply("unwatched", text(0, "unwatched"), "end_turn");
			await Bun.sleep(30); // OMP asks again before Claude Code has stopped
			yield* stopped;
			guidance = promptText(await input.next());
			yield* reply("small", call(0, "toolu_small", '{"path":"small"}'), "tool_use");
			small = await callTool(child, { path: "small" });
			yield* reply("done", text(0, "Finished."), "end_turn");
			yield success("Finished.");
			assert.match(promptText(await input.next()), /And now/);
			yield success("Still here.");
		};
		await session.prompt("Hello.");
		await session.prompt("Write the file.");
		assert.equal(last(session).stopReason, "stop", `${label}: ${last(session).errorMessage}`);
		assert.equal(last(session).content.at(-1).text, "Finished.", label);
		assert.deepEqual(ran, ["small"], `${label}: only the call that fits runs`);
		assert.equal(small.content[0].text, "wrote small", label);
		if (finished) assert.equal(withdrawn.isError, true, `${label}: the waiting handler is released`);
		assert.equal(guidance.match(/hit its output token limit/g)?.length, 1, `${label}: OMP's advice arrives once`);
		assert.ok(!JSON.stringify(session.messages).includes("unwatched"), label);
		assert.ok(!JSON.stringify(session.messages).includes("toolu_lost"), `${label}: the broken attempt's call is withdrawn`);
		await session.prompt("And now?");
		assert.equal(last(session).content[0]?.text, "Still here.", `${label}: ${last(session).errorMessage}`);
		assert.equal(started().length, 1, `${label}: one Claude conversation throughout`);
		assert.equal(started()[0].interrupts, 1, label);
	});

	// OMP gives up after a few capped replies in a row. The conversation must survive for the next prompt.
	if (ompGivesUp) await cappedSession(async (session, ran, started) => {
		let replies = 0, prompt;
		messages = async function* (_, input) {
			for (;;) {
				yield* reply(`capped_${++replies}`, call(0, `toolu_cut_${replies}`, '{"path":"bi'), "max_tokens");
				while (queries.at(-1).interrupts < replies) await Bun.sleep(1);
				yield* stopped;
				prompt = promptText(await input.next());
				if (prompt.includes("Try something else")) break;
			}
			yield success("Changed course.");
		};
		await session.prompt("Write the file.");
		assert.equal(last(session).stopReason, "length");
		const capped = replies;
		await session.prompt("Try something else.");
		assert.equal(replies, capped, "nothing ran while OMP waited for the user");
		assert.match(prompt, /hit its output token limit[\s\S]*Try something else/, "the unanswered result precedes the prompt");
		assert.equal(last(session).content[0]?.text, "Changed course.", last(session).errorMessage);
		assert.equal(started().length, 1);
		assert.deepEqual(ran, []);
	});

	// The child can also exit, or hang, instead of confirming the interrupt.
	await cappedSession(async (session) => {
		messages = async function* () {
			yield* reply("capped", call(0, "toolu_cut", '{"path":"bi'), "max_tokens");
			await queries.at(-1).interrupted.promise;
			await Bun.sleep(30);
		};
		await session.prompt("Write the file.");
		assert.equal(last(session).stopReason, "error");
		assert.match(last(session).errorMessage, /needs a transcript/);
	});
	await cappedSession(async (session, _ran, started) => {
		const waiting = Promise.withResolvers();
		messages = async function* (closed) {
			yield* reply("capped", call(0, "toolu_cut", '{"path":"bi'), "max_tokens");
			await queries.at(-1).interrupted.promise;
			waiting.resolve();
			await closed;
		};
		const turn = session.prompt("Write the file.");
		await waiting.promise;
		await Bun.sleep(20);
		await session.abort();
		await turn;
		assert.equal(last(session).stopReason, "aborted", last(session).errorMessage);
		assert.equal(started()[0].closed, true, "cancelling closes a child that never confirms the interrupt");
	});
	// Same, but OMP has given up and the user's next prompt, with its own signal, is the one cancelled.
	if (ompGivesUp) await cappedSession(async (session, _ran, started) => {
		let replies = 0;
		messages = async function* (closed, input) {
			for (;;) {
				yield* reply(`capped_${++replies}`, call(0, `toolu_cut_${replies}`, '{"path":"bi'), "max_tokens");
				if (replies === 4) await closed;
				yield* stopped;
				await input.next();
			}
		};
		await session.prompt("Write the file.");
		assert.equal(last(session).stopReason, "length");
		assert.equal(replies, 4, "OMP's own limit on capped replies");
		// Nothing shows when the prompt reaches the wait, so a slow machine may need a later cancel.
		for (let delay = 50; !started()[0].closed && delay <= 800; delay *= 2) {
			const turn = session.prompt("Try something else.");
			await Bun.sleep(delay);
			await session.abort();
			await turn;
			assert.equal(last(session).stopReason, "aborted", last(session).errorMessage);
		}
		assert.equal(started()[0].closed, true, "cancelling the next prompt closes the child too");
	});

	// Claude Code's own retry can be billed to Extra Usage before the interrupt stops it.
	for (const [label, caps] of [["OMP waits for the child", 1], ...(ompGivesUp ? [["OMP has given up", 4]] : [])]) await cappedSession(async (session, _ran, started) => {
		const notices = [];
		const ui = session.extensionRunner.getUIContext();
		const notify = ui.notify;
		ui.notify = (message) => { notices.push(message); };
		try {
			let replies = 0;
			messages = async function* (_, input) {
				for (;;) {
					yield* reply(`capped_${++replies}`, call(0, `toolu_cut_${replies}`, '{"path":"bi'), "max_tokens");
					while (queries.at(-1).interrupts < replies) await Bun.sleep(1);
					if (replies === caps) break;
					yield* stopped;
					await input.next();
				}
				await Bun.sleep(250); // OMP's next request must already be waiting
				yield overage;
			};
			await session.prompt("Write the file.");
			if (caps === 1) assert.match(last(session).errorMessage, /Extra Usage/, label);
			else assert.equal(last(session).stopReason, "length", label);
			for (let i = 0; i < 100 && !started()[0].closed; i++) await Bun.sleep(20);
			assert.equal(started()[0].closed, true, label);
			await Bun.sleep(0);
			// The general notice appears once per limit window and does not say the conversation stopped.
			assert.equal(notices.filter((message) => /^Stopped: .*Extra Usage/.test(message)).length, 1, `${label}: ${notices}`);
		} finally { ui.notify = notify; }
	});

	// Claude Code can report its own spent retries for the reply OMP already recovered from.
	await cappedSession(async (session) => {
		messages = async function* (_, input) {
			yield* reply("capped", call(0, "toolu_cut", '{"path":"bi'), "max_tokens");
			await queries.at(-1).interrupted.promise;
			yield { type: "assistant", error: "max_output_tokens", message: { content: [{ type: "text", text: "API Error: output limit" }] } };
			yield* stopped;
			await input.next();
			yield { type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded", usage: {} };
		};
		await session.prompt("Write the file.");
		assert.equal(last(session).stopReason, "error");
		assert.match(last(session).errorMessage, /529 overloaded/, "a later failure keeps its own message");
	});
}
console.log("ok   an unsaved session survives a tool call cut off by the output limit");

// Text replies that keep hitting the output limit end the reply, not the unsaved conversation.
await (async () => {
	const { z } = await import("zod");
	const event = (event) => ({ type: "stream_event", event });
	const before = queries.length;
	await withSessionTool({
		name: "fixture_long", settings: { "retry.enabled": false }, parameters: z.object({}),
		execute: async () => ({ content: [], details: {} }),
	}, async (session) => {
		messages = async function* (_, input) {
			yield event({ type: "message_start", message: { id: "long", usage: { input_tokens: 5 } } });
			yield event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
			yield event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Part one." } });
			yield event({ type: "content_block_stop", index: 0 });
			yield event({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 32 } });
			yield event({ type: "message_stop" });
			yield { type: "assistant", error: "max_output_tokens", message: { content: [{ type: "text", text: "API Error: output limit" }] } };
			yield { ...success("API Error: output limit"), is_error: true };
			await input.next();
			yield success("Still here.");
		};
		await session.prompt("Write a lot.");
		const long = session.messages.findLast(({ role }) => role === "assistant");
		assert.equal(long.stopReason, "length", long.errorMessage);
		assert.deepEqual(long.content.map(({ text }) => text), ["Part one."]);
		await session.prompt("Go on.");
		const next = session.messages.findLast(({ role }) => role === "assistant");
		assert.equal(next.content[0]?.text, "Still here.", next.errorMessage);
		assert.equal(queries.length, before + 1, "the same query continues");
	});
})();
console.log("ok   an unsaved conversation survives text replies that hit the output limit");

// A saved reply with a finished call between texts and a cut call: OMP shows each text once.
{
	const frames = responseFrames("shift", [
		{ type: "text", text: "One. " }, { type: "tool_use", id: "toolu_whole", name: "mcp__custom-tools__read", input: {} },
		{ type: "text", text: "Two. " }, { type: "tool_use", id: "toolu_cut", name: "mcp__custom-tools__read", input: { path: "big" } },
	], "max_tokens");
	messages = frames;
	const apiKey = await registry.getApiKey(model);
	const reply = await streamSimple(model, context, { apiKey, sessionId: "capped-shift", cwd: agentDir }).result();
	assert.equal(reply.stopReason, "length", reply.errorMessage);
	assert.deepEqual(reply.content.map((block) => block.text ?? block.id), ["One. ", "toolu_whole", "Two. ", "toolu_cut"]);
}
console.log("ok   a capped reply keeps its blocks in place, each once");

// A retry replaces a finished call whose handler is already waiting, or starts late.
{
	const callTool = () => withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
		client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
	const call = (id) => ({ type: "tool_use", id, name: "mcp__custom-tools__read", input: {} });
	const opts = { sessionId: "withdrawn-handlers", cwd: agentDir };
	let waiting, late, kept;
	messages = async function* () {
		yield* responseFrames("lost", [call("toolu_lost"), { type: "text", text: "Partial" }]);
		waiting = callTool();
		await Bun.sleep(20);
		const [start, ...rest] = responseFrames("retry", [call("toolu_kept")], "tool_use");
		yield start;
		waiting = (await waiting).isError;
		late = (await callTool()).isError;
		yield* rest;
		kept = await callTool();
		yield success("Finished.");
	};
	const reply = await registered.streamSimple(model, context, opts).result();
	assert.equal(reply.stopReason, "toolUse", reply.errorMessage);
	assert.deepEqual(reply.content.filter(({ type }) => type === "toolCall").map(({ id }) => id), ["toolu_kept"]);
	const answer = await registered.streamSimple(model, { ...context, messages: [...context.messages, reply, toolResult("toolu_kept", "kept output")] }, opts).result();
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	assert.equal(waiting, true, "a handler that waits for a replaced call is released");
	assert.equal(late, true, "one that starts late is told the same");
	assert.equal(kept.content[0]?.text, "kept output", "and the kept call still gets its own result");
}
console.log("ok   handlers of replaced calls are released and don't take the next call's result");

{
	const opts = { sessionId: "advisor-tool-round", cwd: agentDir };
	const advisor = { ...context, systemPrompt: ["Give advice through the read tool."] };
	messages = async function* () {
		yield toolRequest("advisor_read");
		const result = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
			client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
		yield success(result.content[0].text);
	};
	const call = await registered.streamSimple(model, advisor, opts).result();
	assert.equal(call.stopReason, "toolUse", call.errorMessage);
	const answer = await registered.streamSimple(model, { ...advisor, messages: [...advisor.messages, call, toolResult("advisor_read", "advice")] }, opts).result();
	assert.equal(answer.content[0]?.text, "advice", answer.errorMessage);
}
{
	const path = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const original = readFileSync(path, "utf8");
	try {
		writeFileSync(path, JSON.stringify({ ...JSON.parse(original), provider: { claudeHooks: true } }));
		const hooked = providerFor(await bind());
		const reply = await run([toolRequest("blocked"), assistant("Denied."), success("Denied.")], context,
			{ sessionId: "denied-only", cwd: agentDir }, hooked);
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.deepEqual(reply.content.map((block) => block.text), ["Denied."]);
		const allowed = { sessionId: "hook-approved", cwd: agentDir };
		messages = async function* () {
			yield toolRequest("approved");
			const result = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
				client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
			yield success(result.content[0].text);
		};
		const call = await hooked.streamSimple(model, context, allowed).result();
		assert.equal(call.stopReason, "toolUse", call.errorMessage);
		const answer = await hooked.streamSimple(model, { ...context, messages: [...context.messages, call, toolResult("approved", "allowed")] }, allowed).result();
		assert.equal(answer.content[0]?.text, "allowed", answer.errorMessage);
	} finally {
		writeFileSync(path, original);
	}
}
{
	const opts = { sessionId: "split-tool-reply", cwd: agentDir };
	const history = [...context.messages];
	messages = async function* () {
		yield toolRequest("split_a");
		yield toolRequest("split_b");
		const results = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], async (client) => {
			const read = () => client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) });
			return [(await read()).content[0].text, (await read()).content[0].text];
		});
		yield success(results.join(","));
	};
	for (const id of ["split_a", "split_b"]) {
		const call = await registered.streamSimple(model, { ...context, messages: [...history] }, opts).result();
		assert.equal(call.content[0]?.id, id, call.errorMessage);
		history.push(call, toolResult(id, id));
		await new Promise(setImmediate);
	}
	const answer = await registered.streamSimple(model, { ...context, messages: history }, opts).result();
	assert.equal(answer.content[0]?.text, "split_a,split_b", answer.errorMessage);
}

// Claude Code can start calls in another order, or leave one out that a hook denied.
{
	const ctx = { ...context, tools: ["read", "write"].map((name) => ({ name, description: name,
		parameters: { type: "object", properties: { path: { type: "string" } } } })) };
	const call = (id, name, path) => ({ type: "tool_use", id, name: `mcp__custom-tools__${name}`, input: { path } });
	const text = async (client, name, path) => (await client.callTool({ name, arguments: { path } }, undefined, { signal: AbortSignal.timeout(2000) })).content[0].text;
	for (const [label, starts] of [
		["reversed", [["write", "c"], ["read", "b"], ["read", "a"]]],
		["first call denied", [["read", "b"], ["write", "c"]]],
		["late handler", [["read", "a"], ["read", "b"], ["write", "c"]]],
	]) for (const early of [true, false]) {
		const got = {};
		const opts = { sessionId: `order-${label}-${early}`, cwd: agentDir };
		const delivered = Promise.withResolvers();
		messages = async function* () {
			const frames = responseFrames("batch", [call("t_a", "read", "a"), call("t_b", "read", "b"), call("t_c", "write", "c")], "tool_use");
			yield* frames;
			if (!early) await delivered.promise; // OMP's results are there before the handlers start
			await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], async (client) => {
				if (label === "late handler") {
					const stale = await client.callTool({ name: "read", arguments: { path: "old" } }, undefined, { signal: AbortSignal.timeout(2000) });
					assert.equal(stale.isError, true, "a stale handler cannot claim a live result");
				}
				await Promise.all(starts.map(async ([name, path]) => { got[path] = await text(client, name, path); }));
			});
			yield success("Finished.");
		};
		const reply = await registered.streamSimple(model, ctx, opts).result();
		assert.equal(reply.stopReason, "toolUse", reply.errorMessage);
		if (early) await Bun.sleep(30);
		const next = registered.streamSimple(model, { ...ctx, messages: [...ctx.messages, reply,
			...["a", "b", "c"].map((x) => toolResult(`t_${x}`, `result ${x}`))] }, opts).result();
		await Bun.sleep(10);
		delivered.resolve();
		assert.equal((await next).stopReason, "stop");
		assert.deepEqual(got, Object.fromEntries(starts.map(([, path]) => [path, `result ${path}`])), `${label}, ${early ? "handlers" : "results"} first`);
	}
}
console.log("ok   each tool call gets its own result, whatever order Claude Code starts them in");

// The connection breaks right after a block opens. The bridge keeps the empty block, OMP doesn't.
for (const [kind, block] of [["thinking", { type: "thinking", thinking: "", signature: "" }], ["text", { type: "text", text: "" }]]) {
	const { z } = await import("zod");
	const event = (event) => ({ type: "stream_event", event });
	const start = (id) => event({ type: "message_start", message: { id, usage: { input_tokens: 5 } } });
	const before = queries.length;
	let delivered;
	await withSessionTool({
		name: "fixture_broken", settings: { "retry.enabled": false }, parameters: z.object({}),
		execute: async () => ({ content: [{ type: "text", text: "tool output" }], details: {} }),
	}, async (session) => {
		messages = async function* () {
			yield start("lost");
			yield event({ type: "content_block_start", index: 0, content_block: block });
			yield start("retry");
			yield event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_broken", name: "mcp__custom-tools__fixture_broken", input: {} } });
			yield event({ type: "content_block_stop", index: 0 });
			yield event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } });
			yield event({ type: "message_stop" });
			delivered = await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
				client.callTool({ name: "fixture_broken", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }));
			yield { type: "assistant", message: { content: [{ type: "text", text: "continued" }] } };
			yield success("continued");
		};
		await session.prompt("Use the fixture.");
		const answer = session.messages.findLast(({ role }) => role === "assistant");
		assert.equal(answer.stopReason, "stop", `${kind}: ${answer.errorMessage}`);
		assert.equal(delivered.content[0]?.text, "tool output", kind);
		assert.equal(queries.length, before + 1, `${kind}: the waiting query gets the result`);
	});
}
console.log("ok   a block cut off before its first text does not lose the next tool result");

if (btwReads) {
	const { btwPromptMessage, runBtwTurn } = await import("@oh-my-pi/pi-coding-agent/session/btw-turn");
	const { sessionPath } = await import("../src/session-extend.ts");
	const { z } = await import("zod");
	const firstResult = Promise.withResolvers();
	const release = Promise.withResolvers();
	const delivered = [];
	await withSessionTool({
		sessionManager: SessionManager.create(agentDir, join(agentDir, "journal-aside")),
		settings: { "secrets.enabled": "on" },
		name: "fixture_aside",
		parameters: z.object({ part: z.string() }),
		execute: async (_id, { part }) => {
			if (part === "second") await release.promise;
			return { content: [{ type: "text", text: `${part} result` }], details: {} };
		},
	}, async session => {
		const parts = ["first", "second"];
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "toolResult" && event.message.toolCallId === "toolu_first") firstResult.resolve();
		});
		messages = async function* () {
			const server = queries.at(-1).options.mcpServers["custom-tools"];
			yield { type: "assistant", message: { content: [
				{ type: "thinking", thinking: "plan", signature: "original_signature" },
				{ type: "text", text: "Reading both parts." },
				...parts.map(part => ({ type: "tool_use", id: `toolu_${part}`, name: "mcp__custom-tools__fixture_aside", input: { part } })),
			] } };
			await withToolClient(server, async client => {
				for (const part of parts) {
					const result = await client.callTool({ name: "fixture_aside", arguments: { part } }, undefined, { signal: AbortSignal.timeout(5000) });
					delivered.push(result.content[0].text);
				}
			});
			yield success("main finished");
		};
		const before = queries.length;
		const replay = [];
		const aside = async question => {
			const answer = await runBtwTurn(session, {
				question, replay, working: true, conversationKey: "btw:working:0",
				onTextDelta() {}, signal: AbortSignal.timeout(5000),
			});
			replay.push(btwPromptMessage(question, undefined, { working: true }, Date.now()), ...answer.messages);
			return answer.replyText;
		};
		const main = session.prompt("Read both parts.");
		try {
			await Promise.race([firstResult.promise, main]);
			const path = join(process.env.PI_CODING_AGENT_DIR, "skill", "reference.txt");
			const target = join(agentDir, "forbidden-side-write.txt");
			const lookups = [];
			messages = async function* () {
				const server = queries.at(-1).options.mcpServers["custom-tools"];
				const calls = [
					{ name: "read", arguments: { path } },
					{ name: "write", arguments: { path: target, content: "not permitted" } },
				];
				yield { type: "assistant", message: { content: [
					{ type: "thinking", thinking: "check", signature: "side_signature" },
					...calls.map(call => ({ type: "tool_use", id: `side_${call.name}`, name: `mcp__custom-tools__${call.name}`, input: call.arguments })),
				] } };
				await withToolClient(server, async client => {
					for (const call of calls) lookups.push(await client.callTool(call, undefined, { signal: AbortSignal.timeout(5000) }));
				});
				yield { type: "assistant", message: { content: [
					{ type: "thinking", thinking: "done", signature: "answer_signature" },
					{ type: "text", text: "The first part is ready." },
				] } };
				yield success("The first part is ready.");
			};
			assert.equal(await aside("What is ready?"), "The first part is ready.");
			assert.match(lookups[0].content[0].text, /REFERENCE FIXTURE BODY/);
			assert.equal(lookups[1].isError, true);
			assert.match(lookups[1].content[0].text, /does not run in a side turn/);
			assert.equal(existsSync(target), false);
			const { options } = queries.at(-1);
			const file = sessionPath(options.resume, options.cwd);
			const mirror = readFileSync(file, "utf8");
			assert.match(mirror, /Reading both parts\./);
			assert.match(mirror, /first result/);
			assert.doesNotMatch(mirror, /toolu_second|no tool result recorded|original_signature/);
			appendFileSync(file, JSON.stringify({ type: "marker", note: "unchanged topic" }) + "\n");
			messages = [success("Still reading.")];
			assert.equal(await aside("And now?"), "Still reading.");
			assert.match(readFileSync(file, "utf8"), /unchanged topic/);
			assert.deepEqual(delivered, []);
		} finally {
			release.resolve();
			await main;
		}
		assert.deepEqual(delivered, ["first result", "second result"]);
		assert.equal(queries.length, before + 3, "both tool batches resumed on their own SDK query");
		messages = [success("Both ready.")];
		assert.equal(await aside("Finished?"), "Both ready.");
		const { resume, cwd } = queries.at(-1).options;
		const rebuilt = readFileSync(sessionPath(resume, cwd), "utf8");
		assert.match(rebuilt, /second result/);
		assert.match(rebuilt, /REFERENCE FIXTURE BODY/);
		assert.match(rebuilt, /original_signature/);
		assert.doesNotMatch(rebuilt, /side_signature|answer_signature|unchanged topic/);
	});
}
console.log(btwReads ? "ok   a working aside sees completed results while the main tool batch stays live" : "skip a working aside needs OMP 19.8.2+");

if (btwReads) {
	const { runner, options } = await hostBinding(await bind(), SessionManager.create(agentDir, join(agentDir, "journal-parked-aside")));
	const opts = { ...options, sessionId: `${options.sessionId}:side:conversation:btw:parked:0`, parentSessionId: options.sessionId };
	const park = async signal => {
		messages = async function* (closed) { yield toolRequest("toolu_aside_read"); await closed; };
		const request = await registered.streamSimple(model, context, { ...opts, signal }).result();
		assert.equal(request.stopReason, "toolUse", request.errorMessage);
		return queries.at(-1);
	};
	const controller = new AbortController();
	const interrupted = await park(controller.signal);
	controller.abort();
	assert.equal(interrupted.closed, true, "cancelling a side read closes the parked SDK child");
	const superseded = await park();
	const current = await park();
	assert.equal(superseded.closed, true, "a fresh same-key prompt retires an unanswered side request");
	assert.equal(current.closed, false);
	await runner.emit({ type: "session_switch", reason: "new" });
	assert.equal(current.closed, true, "a session switch releases a waiting side child");
}
if (btwReads) console.log("ok   cancellation, replacement and session changes release parked aside queries");

// A one-off side request refused before Claude Code starts has no query to clean up after it.
{
	const { sessionPath } = await import("../src/session-extend.ts");
	const { runner, options } = await hostBinding(await bind(), SessionManager.create(agentDir, join(agentDir, "journal-refused-aside")));
	const dir = dirname(sessionPath("any", options.cwd));
	const history = { ...context, messages: [...answeredHistory("main question"), { role: "user", content: "aside?", timestamp: 3 }] };
	const ask = (onPayload) => run([assistant("aside"), success("aside")], history,
		{ ...options, sessionId: `${options.sessionId}:side:one-off`, parentSessionId: options.sessionId, onPayload });
	const mirrors = () => readdirSync(dir).sort();
	assert.equal((await ask(options.onPayload)).stopReason, "stop", "the first request binds the session");
	const before = mirrors();
	const started = queries.length;
	let written;
	const refused = await ask(async (...args) => { await options.onPayload(...args); written = mirrors().length; throw new Error("refused"); });
	assert.match(refused.errorMessage, /refused/);
	assert.equal(queries.length, started);
	assert.equal(written, before.length + 1, "the mirror exists before dispatch");
	assert.deepEqual(mirrors(), before, "a refused side request leaves no mirror");
	await runner.emit({ type: "session_shutdown" });
}
console.log("ok   a side request refused before dispatch leaves no mirror");

{
	const { z } = await import("zod");
	let executions = 0;
	let attempts = 0;
	await withSessionTool({
		sessionManager: SessionManager.create(agentDir, join(agentDir, "journal-schema-retry")),
		settings: { "retry.baseDelayMs": 1, "retry.modelFallback": false, "retry.maxRetries": 8 },
		name: "fixture_schema",
		parameters: z.object({}),
		execute: async () => {
			executions++;
			return { content: [{ type: "text", text: "already completed" }], details: {} };
		},
	}, async session => {
		messages = async function* () {
			if (!attempts) {
				const server = queries.at(-1).options.mcpServers["custom-tools"];
				yield { type: "assistant", message: { content: [
					{ type: "tool_use", id: "toolu_schema_ready", name: "mcp__custom-tools__fixture_schema", input: {} },
				] } };
				await withToolClient(server, client => client.callTool({ name: "fixture_schema", arguments: {} }, undefined, { signal: AbortSignal.timeout(5000) }));
			}
			attempts++;
			yield { ...success("discard me"), stop_reason: "schema_enforcement_failed" };
		};
		await session.prompt("Run the fixture once.");
		await session.waitForIdle();
		assert.equal(executions, 1);
		assert.equal(attempts, capsSchemaRetries ? 4 : 1, "OMP bounds schema recovery to three retries");
	});
}
console.log("ok   OMP retries schema failures within its cap without repeating completed tools");
{
	const { z } = await import("zod");
	const call = (id) => callBlock(id, { id }, "fixture_once");
	const bad = responseFrames("bad", [textBlock("Bad.")], "end_turn");
	const cutOff = responseFrames("cut", [textBlock("Partial"), call("/data/project/build-output")]);
	const kept = responseFrames("kept", [call("kept")], "tool_use");
	for (const [name, batch, expected] of [
		["declined", responseFrames("a", [textBlock("One."), call("withdrawn"), fallbackBlock, call("kept")], "tool_use"), ["kept"]],
		["declined, then text", [...responseFrames("a", [call("withdrawn"), fallbackBlock, textBlock("One.")], "end_turn"), success("One.")], []],
		["refused, then retried", [...responseFrames("a", [call("withdrawn")], "refusal"), ...kept], ["kept"]],
		["cut off", [...cutOff, ...kept], ["kept"]],
		["superseded", [...bad, ...responseFrames("b", [call("kept")], "tool_use", [bad.find((frame) => frame.uuid).uuid])], ["kept"]],
		// OMP runs the complete calls it still holds when a reply fails with an error like this one.
		["failed", [...responseFrames("a", [call("withdrawn"), textBlock("Partial")]), { ...success(""), subtype: "error_during_execution", is_error: true, errors: ["JSON Parse error: Unexpected EOF"] }], []],
	]) {
		const executed = [];
		await withSessionTool({
			name: "fixture_once", settings: { "retry.enabled": false }, parameters: z.object({ id: z.string() }),
			execute: async (_id, args) => {
				executed.push(args.id);
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		}, async (session) => {
			messages = async function* (closed) {
				yield* batch;
				if (!expected.length) return;
				await Promise.race([closed, withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
					client.callTool({ name: "fixture_once", arguments: { id: "kept" } }, undefined, { signal: AbortSignal.timeout(2000) }))]);
				yield success("done");
			};
			await session.prompt("Use the fixture.");
		});
		assert.deepEqual(executed, expected, `${name}: executed calls`);
	}
}
console.log("ok   OMP runs a kept call once and never a declined, refused, cut-off or dropped one");
/** Yields the frames and starts each named call right after its complete message, as Claude Code does. */
async function* withHandlers(frames, results, tool = "read") {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const { instance } = queries.at(-1).options.mcpServers["custom-tools"];
	await instance.connect(serverSide);
	const client = new Client({ name: "claude-code", version: "1" });
	await client.connect(clientSide);
	for (const frame of frames) {
		yield frame;
		const block = frame.message?.content?.[0];
		if (block?.type !== "tool_use") continue;
		results[block.id] = client.callTool({ name: tool, arguments: block.input }, undefined, { signal: AbortSignal.timeout(2000) })
			.then(({ content }) => content[0].text, (error) => error.message);
		await new Promise(setImmediate);
	}
	for (const id of Object.keys(results)) results[id] = await results[id];
	await client.close();
	await instance.close();
}
{
	// Claude Code withdraws the second of three calls while the first two wait for their results.
	const options = { apiKey: await registry.getApiKey(model), sessionId: "superseded-waiting-call", cwd: agentDir };
	const frames = responseFrames("a", ["first", "dropped", "last"].map((id) => callBlock(id)), "tool_use");
	const complete = (id) => frames.find((frame) => frame.message?.content?.[0].id === id);
	complete("last").supersedes = [complete("dropped").uuid];
	const results = {};
	messages = async function* () {
		yield* withHandlers(frames, results);
		yield* responseFrames("b", [textBlock("Done.")], "end_turn");
		yield success("Done.");
	};
	const reply = await streamSimple(model, context, options).result();
	const query = queries.at(-1);
	const answer = await streamSimple(model, { ...context, messages: [...context.messages, reply,
		...["first", "last"].map((id) => toolResult(id, `result of ${id}`))] }, options).result();
	await new Promise(setImmediate);
	assert.deepEqual(reply.content.map((b) => b.id), ["first", "last"]);
	assert.ok(queries.at(-1) === query, "the results go to the running query");
	assert.deepEqual(results, { first: "result of first", dropped: "This tool call was withdrawn", last: "result of last" });
	assert.equal(answer.content.at(-1)?.text, "Done.", answer.errorMessage);
}
console.log("ok   withdrawing one call of a batch answers its handler and leaves the others their own results");
{
	// A call cut by the output limit is not withdrawn from OMP: OMP answers it with advice to split the
	// work and continues the turn. Without the call, OMP would end the turn as truncated.
	const { z } = await import("zod");
	const executed = [];
	await withSessionTool({
		sessionManager: SessionManager.create(agentDir, join(agentDir, "journal-output-limit")),
		name: "fixture_limit", settings: { "retry.enabled": false }, parameters: z.object({ id: z.string() }),
		execute: async (_id, args) => {
			executed.push(args.id);
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
	}, async (session) => {
		const call = (id) => callBlock(id, { id }, "fixture_limit");
		let requests = 0;
		messages = async function* () {
			if (!requests++) return yield* [...responseFrames("a", [textBlock("One."), call("too large")]).slice(0, -1), ...responseFrames("a", [], "max_tokens").slice(1)];
			yield* withHandlers(responseFrames("b", [call("smaller")], "tool_use"), {}, "fixture_limit");
			yield* responseFrames("c", [textBlock("Done.")], "end_turn");
			yield success("Done.");
		};
		await session.prompt("Write it.");
		assert.equal(session.messages.at(-1).content.at(-1)?.text, "Done.");
	});
	assert.deepEqual(executed, ["smaller"]);
}
console.log("ok   OMP recovers from a tool call cut by the output limit and never runs it");
{
	// The connection breaks after a finished call, before the stop reason. Claude Code reports that with a
	// message of its own, keeps the finished calls, waits for their results and then sends the next request.
	const { z } = await import("zod");
	const call = (id) => callBlock(id, { id }, "fixture_broken");
	const start = [signedBlock("idea"), textBlock("One."), call("first")];
	/** The last block started, but the connection broke before its first delta. */
	const noDelta = (frames) => frames.filter(({ event }) => event?.delta?.text !== "" && event?.delta?.thinking !== "");
	const finished = responseFrames("a", start, "tool_use").filter((frame) => frame.event?.type !== "message_delta");
	for (const [name, frames, calls, content] of [
		["right after the call", finished, ["first"], ["idea", "One.", "first"]],
		["in later text", responseFrames("a", [...start, textBlock("Cut")]), ["first"], ["idea", "One.", "first"]],
		["as later text starts", noDelta(responseFrames("a", [...start, textBlock("")])), ["first"], ["idea", "One.", "first"]],
		["as later thinking starts", noDelta(responseFrames("a", [...start, signedBlock("")])), ["first"], ["idea", "One.", "first"]],
		["after an output limit", [...responseFrames("z", [textBlock("Long.")], "max_tokens"), ...finished], ["first"], ["Long.", "idea", "One.", "first"]],
		["in a second call", responseFrames("a", [...start, call("/data/project/build-output")]), ["first"], ["idea", "One.", "first"]],
		["after a second call", responseFrames("a", [...start, call("second")], "tool_use").filter((frame) => frame.event?.type !== "message_delta"),
			["first", "second"], ["idea", "One.", "first", "second"]],
	]) {
		const executed = [];
		const results = {};
		const before = queries.length;
		await withSessionTool({
			name: "fixture_broken", settings: { "retry.enabled": false }, parameters: z.object({ id: z.string() }),
			execute: async (_id, args) => {
				executed.push(args.id);
				return { content: [{ type: "text", text: `result of ${args.id}` }], details: {} };
			},
		}, async (session) => {
			messages = async function* () {
				yield* withHandlers([...frames, connectionLost], results, "fixture_broken");
				yield* withHandlers(responseFrames("b", [call("retried")], "tool_use"), results, "fixture_broken");
				yield* responseFrames("c", [textBlock("Done.")], "end_turn");
				yield success("Done.");
			};
			await session.prompt("Use the fixture.");
			const [first, , ...rest] = session.messages.filter((m) => m.role !== "toolResult").slice(1).map((m) => m.content.map((b) => b.id ?? b.text ?? b.thinking));
			assert.deepEqual(first, content, `${name}: the interrupted reply`);
			assert.deepEqual(rest, [["Done."]], `${name}: the answer`);
		});
		assert.deepEqual(executed, [...calls, "retried"], `${name}: executed calls`);
		assert.deepEqual(results, Object.fromEntries(executed.map((id) => [id, `result of ${id}`])), `${name}: results`);
		assert.equal(queries.length, before + 1, `${name}: the query keeps running`);
	}
}
console.log("ok   finished calls run and get their results when the connection breaks before the stop reason");
{
	// OMP drops the `fallback` marker from the reply it stores. That is not a history change, so the
	// kept call's result must go to the running query instead of closing it and rebuilding the session.
	const apiKey = await registry.getApiKey(model);
	for (const [name, blocks] of [
		["no fallback", [textBlock("One."), callBlock("kept")]],
		["fallback", [textBlock("One."), callBlock("declined"), fallbackBlock, callBlock("kept")]],
		["fallback, then signed thinking", [signedBlock("old idea"), fallbackBlock, signedBlock("new idea"), callBlock("kept")]],
	]) {
		const options = { apiKey, sessionId: `kept-query-${name}`, cwd: agentDir };
		let result;
		messages = async function* (closed) {
			yield* responseFrames("a", blocks, "tool_use");
			result = await Promise.race([closed, withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) =>
				client.callTool({ name: "read", arguments: {} }, undefined, { signal: AbortSignal.timeout(2000) }))]);
			yield* responseFrames("b", [textBlock("Done.")], "end_turn");
			yield success("Done.");
		};
		const reply = await streamSimple(model, context, options).result();
		const query = queries.at(-1);
		const answer = await streamSimple(model, { ...context, messages: [...context.messages, reply, toolResult("kept", "kept result")] }, options).result();
		await new Promise(setImmediate);
		assert.ok(queries.at(-1) === query, `${name}: no new query`);
		assert.equal(result?.content[0].text, "kept result", `${name}: result`);
		assert.equal(answer.content.at(-1)?.text, "Done.", `${name}: ${answer.errorMessage}`);
	}
}
console.log("ok   a call after a fallback returns its result to the running query");

{
	const { z } = await import("zod");
	const args = { file_path: "legacy marker", path: "current marker" };
	for (const frame of ["streamed MCP", "completed MCP", "native Read"]) {
		const native = frame === "native Read";
		const name = native ? "Read" : "mcp__custom-tools__read";
		const id = "toolu_replacement_read";
		const expected = native ? { path: args.file_path } : args;
		const input = native ? { file_path: args.file_path } : args;
		const executed = [];
		await withSessionTool({
			name: "read",
			parameters: z.object({ file_path: z.string().optional(), path: z.string() }),
			execute: async (_id, received) => {
				executed.push(received);
				return { content: [{ type: "text", text: "replacement read result" }], details: {} };
			},
		}, async (session) => {
			messages = async function* () {
				if (frame === "streamed MCP") {
					for (const event of [
						{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
						{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
						{ type: "content_block_stop", index: 0 },
						{ type: "message_delta", delta: { stop_reason: "tool_use" } },
						{ type: "message_stop" },
					]) yield { type: "stream_event", event };
				} else yield { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } };
				const { options } = queries.at(-1);
				const result = await withToolClient(options.mcpServers["custom-tools"], (client) =>
					client.callTool({ name: "read", arguments: expected }, undefined, { signal: AbortSignal.timeout(2000) }));
				assert.equal(result.content[0]?.text, "replacement read result");
				yield success("read completed");
			};
			await session.prompt("Run the inert read tool.");
			assert.deepEqual(executed, [expected], frame);
			const answer = session.messages.findLast((msg) => msg.role === "assistant");
			assert.equal(answer.stopReason, "stop", answer.errorMessage);
			assert.equal(answer.content[0]?.text, "read completed");
		});
	}
}
console.log("ok   MCP replacements keep distinct arguments and native Read still maps its alias");

{
	// OMP 19.4+ stamps thinking.duration on both the provider's stream and its
	// leaked-thinking wrapper; because the wrapper starts timing on the first
	// delta rather than thinking_start, the retained message carries a different
	// duration than finishToolBatch / query completion saw.
	const { sessionPath } = await import("../src/session-extend.ts");
	const options = { sessionId: "thinking-duration-drift", cwd: agentDir };
	const firstPrompt = { role: "user", content: "Check the fixture.", timestamp: 1 };
	const toolResult = (id, text) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 3 });
	const before = queries.length;
	const delivered = [];
	messages = async function* (closed) {
		for (const event of [
			{ type: "message_start", message: { id: "msg_dur", usage: { input_tokens: 2, output_tokens: 1 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspecting." } },
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_dur" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_dur", name: "mcp__custom-tools__read", input: {} } },
			{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "a.txt", i: "Read a.txt" }) } },
			{ type: "content_block_stop", index: 1 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
			{ type: "message_stop" },
		]) yield { type: "stream_event", event };
		const { options: qOpts } = queries.at(-1);
		const res = await Promise.race([
			withToolClient(qOpts.mcpServers["custom-tools"], (client) =>
				client.callTool({ name: "read", arguments: { path: "a.txt", i: "Read a.txt" } }, undefined, { signal: AbortSignal.timeout(2000) })),
			closed.then(() => ({ closed: true })),
		]);
		if (res.closed) return;
		delivered.push(res.content[0]?.text);
		for (const event of [
			{ type: "message_start", message: { id: "msg_dur_2", usage: { input_tokens: 2, output_tokens: 1 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Done reading." } },
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_dur_2" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Read ok." } },
			{ type: "content_block_stop", index: 1 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } },
			{ type: "message_stop" },
		]) yield { type: "stream_event", event };
		yield success("Read ok.");
	};
	const call = await registered.streamSimple(model, { ...context, messages: [firstPrompt] }, options).result();
	assert.equal(call.stopReason, "toolUse");
	const parked = queries.at(-1);
	const reTimedCall = {
		...call,
		content: call.content.map((block) =>
			block.type === "thinking" ? { ...block, duration: 5 }
				: block.type === "toolCall" ? { ...block, index: 1, intent: "Read a.txt" } : block
		),
	};
	const doneStream = registered.streamSimple(model, {
		...context,
		messages: [firstPrompt, reTimedCall, toolResult("toolu_dur", "file contents")],
	}, options);
	assert.equal(parked.closed, false, "thinking.duration drift must not retire the live tool query");
	const done = await doneStream.result();
	assert.equal(queries.length, before + 1, "tool result stays in-query instead of rebuilding");
	assert.deepEqual(delivered, ["file contents"]);
	assert.equal(done.stopReason, "stop", done.errorMessage);

	// Next user turn after a stop turn whose thinking.duration drifted must also reuse, not rebuild.
	const mirrorId = parked.options.sessionId ?? parked.options.resume;
	const mirrorFile = sessionPath(mirrorId, options.cwd);
	writeFileSync(mirrorFile, JSON.stringify({ type: "marker", sessionId: mirrorId, note: "kept-across-thinking-duration" }) + "\n");
	const reTimedDone = {
		...done,
		content: done.content.map((block) => block.type === "thinking" ? { ...block, duration: 7 } : block),
	};
	const follow = await run([success("reused")], {
		...context,
		messages: [firstPrompt, reTimedCall, toolResult("toolu_dur", "file contents"), reTimedDone, { role: "user", content: "Next?", timestamp: 4 }],
	}, options);
	assert.equal(follow.stopReason, "stop");
	assert.equal(queries.at(-1).options.resume, mirrorId, "follow-up resumes the existing mirror");
	assert.match(readFileSync(mirrorFile, "utf8"), /kept-across-thinking-duration/, "thinking.duration drift must not rebuild the mirror on follow-up");
}
console.log("ok   OMP thinking.duration annotations do not interrupt tool rounds or rebuild mirrors");
{
	// A1-01 + A4-03: cut-off streamed tool_use + second message_start text reply does not collide on block.index,
	// does not invoke finishToolBatch on abandoned toolCall, and clears stale cttl.
	const opt = { sessionId: "cutoff-second-msg", cwd: agentDir };
	const out = await run([
		{ type: "stream_event", event: { type: "message_start", message: { id: "m_cut_1", usage: { input_tokens: 10, cache_creation_input_tokens: 5000, cache_creation: { ephemeral_1h_input_tokens: 5000 }, output_tokens: 1 } } } },
		{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_abandoned", name: "mcp__custom-tools__read", input: {} } } },
		{ type: "stream_event", event: { type: "input_json_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a' } } },
		// Cut off before content_block_stop / message_delta; second message_start replaces it with plain text and 0 cache write.
		{ type: "stream_event", event: { type: "message_start", message: { id: "m_cut_2", usage: { input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 1 } } } },
		{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
		{ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Clean reply." } } },
		{ type: "stream_event", event: { type: "content_block_stop", index: 0 } },
		{ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } },
		{ type: "stream_event", event: { type: "message_stop" } },
		success("Clean reply."),
	], { ...context, messages: [{ role: "user", content: "hi", timestamp: 1 }] }, opt);
	assert.equal(out.stopReason, "stop");
	assert.deepEqual(out.content.filter((b) => b.type === "toolCall"), [], "abandoned toolCall from cut-off response is dropped");
	assert.equal(out.content.find((b) => b.type === "text")?.text, "Clean reply.");
	assert.equal(out.usage.cttl, undefined, "stale 1h cache-write split is cleared on new message_start");
}
console.log("ok   cut-off response followed by second message_start clears stale block indices, tool calls, and cttl");
{
	// A1-04 + A2-02 + A2-05: persistent tool round rebinds signal, delivers interleaved steer between parallel toolResults,
	// and retires when context.tools changes mid-turn.
	const opt = { sessionId: "parallel-steer-and-tools", cwd: agentDir };
	const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const editTool = { name: "edit", description: "Edit", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const baseCtx = { ...context, tools: [readTool] };
	const u1 = { role: "user", content: "read two files", timestamp: 1 };
	const seenPrompts = [];
	messages = async function* (closed, input) {
		const q = queries.at(-1);
		for (const event of [
			{ type: "message_start", message: { id: "m_par", usage: { input_tokens: 2, output_tokens: 1 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_p1", name: "mcp__custom-tools__read", input: {} } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "a.txt" }) } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_p2", name: "mcp__custom-tools__read", input: {} } },
			{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "b.txt" }) } },
			{ type: "content_block_stop", index: 1 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
			{ type: "message_stop" },
		]) yield { type: "stream_event", event };
		// Drain promptStream like Claude Code's stdin reader so push() acks settle immediately.
		const drain = (async () => {
			for (;;) {
				const { value, done } = await input.next();
				if (done) break;
				seenPrompts.push(value);
			}
		})();
		const res = await Promise.race([
			withToolClient(q.options.mcpServers["custom-tools"], async (client) => [
				await client.callTool({ name: "read", arguments: { path: "a.txt" } }, undefined, { signal: AbortSignal.timeout(2000) }),
				await client.callTool({ name: "read", arguments: { path: "b.txt" } }, undefined, { signal: AbortSignal.timeout(2000) }),
			]),
			closed.then(() => null),
		]);
		if (!res) return;
		for (const msg of seenPrompts) {
			if (msg?.uuid) yield { type: "user", isReplay: true, uuid: msg.uuid };
		}
		yield success("both read");
		await drain;
	};
	const call = await registered.streamSimple(model, { ...baseCtx, messages: [u1] }, opt).result();
	assert.equal(call.stopReason, "toolUse");
	const parked = queries.at(-1);
	const partial = await registered.streamSimple(model, { ...baseCtx, messages: [u1, call, toolResult("toolu_p1", "A")] }, opt).result();
	assert.match(partial.errorMessage, /do not match the preceding tool calls/);
	assert.equal(queries.at(-1), parked, "a partial main batch must not dispatch");
	// Interleaved steer between toolu_p1 and toolu_p2 must be pushed to promptStream even though last message is toolResult.
	const done = await registered.streamSimple(model, {
		...baseCtx,
		messages: [u1, call, toolResult("toolu_p1", "A"), { role: "user", content: "also check c.txt", timestamp: 2 }, toolResult("toolu_p2", "B")],
	}, opt).result();
	assert.equal(done.stopReason, "stop", done.errorMessage);
	assert.ok(
		seenPrompts.some((m) => Array.isArray(m?.message?.content) && m.message.content.some((b) => b.text === "also check c.txt")),
		"interleaved steer between parallel toolResults must reach promptStream",
	);

	// Now verify mid-turn context.tools change retires the parked query instead of serving stale tools.
	const opt2 = { sessionId: "mid-turn-tools-change", cwd: agentDir };
	messages = async function* (closed) {
		for (const event of [
			{ type: "message_start", message: { id: "m_t1", usage: { input_tokens: 2, output_tokens: 1 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_tc1", name: "mcp__custom-tools__read", input: {} } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "a.txt" }) } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
			{ type: "message_stop" },
		]) yield { type: "stream_event", event };
		await closed;
	};
	const call2 = await registered.streamSimple(model, { ...baseCtx, messages: [u1] }, opt2).result();
	const parked2 = queries.at(-1);
	const before2 = queries.length;
	messages = [success("rebuilt with edit tool")];
	const done2 = await registered.streamSimple(model, {
		...context,
		tools: [readTool, editTool],
		messages: [u1, call2, toolResult("toolu_tc1", "A")],
	}, opt2).result();
	assert.equal(parked2.closed, true, "mid-turn context.tools change must retire the live tool query");
	assert.equal(queries.length, before2 + 1, "rebuilt query starts with updated tools");
	assert.equal(done2.stopReason, "stop");

	// A1-04: persistent tool-result turn rebinds a fresh options.signal.
	const opt3 = { sessionId: "rebind-signal-persistent", cwd: agentDir };
	messages = async function* (closed) {
		for (const event of [
			{ type: "message_start", message: { id: "m_sig", usage: { input_tokens: 2, output_tokens: 1 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_sig", name: "mcp__custom-tools__read", input: {} } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "a.txt" }) } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
			{ type: "message_stop" },
		]) yield { type: "stream_event", event };
		await closed;
	};
	const call3 = await registered.streamSimple(model, { ...baseCtx, messages: [u1] }, opt3).result();
	const parked3 = queries.at(-1);
	const ac2 = new AbortController();
	const turn2Stream = registered.streamSimple(model, {
		...baseCtx,
		messages: [u1, call3, toolResult("toolu_sig", "A")],
	}, { ...opt3, signal: ac2.signal });
	ac2.abort();
	const abortedRes = await turn2Stream.result();
	assert.equal(parked3.closed, true, "aborting Turn 2's signal closes the persistent parked query");
	assert.equal(abortedRes.stopReason, "aborted");
}
console.log("ok   interleaved steers, mid-turn tool updates, and persistent Turn-2 abort signals work end-to-end");
{
	// A1-02: aborting during async onPayload on tool-result delivery returns aborted, not error.
	const opt = { sessionId: "abort-during-onpayload", cwd: agentDir };
	const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const baseCtx = { ...context, tools: [readTool] };
	const u1 = { role: "user", content: "read", timestamp: 1 };
	messages = async function* (closed) {
		for (const event of [
			{ type: "message_start", message: { id: "m_onp", usage: { input_tokens: 2, output_tokens: 1 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_onp", name: "mcp__custom-tools__read", input: {} } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "a.txt" }) } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
			{ type: "message_stop" },
		]) yield { type: "stream_event", event };
		await closed;
	};
	const call = await registered.streamSimple(model, { ...baseCtx, messages: [u1] }, opt).result();
	const ac = new AbortController();
	const turn2 = registered.streamSimple(model, {
		...baseCtx,
		messages: [u1, call, toolResult("toolu_onp", "A")],
	}, {
		...opt,
		signal: ac.signal,
		onPayload: async () => {
			ac.abort();
			throw new Error("hook aborted");
		},
	});
	const res = await turn2.result();
	assert.equal(res.stopReason, "aborted", "abort during onPayload on tool-result turn must end as aborted, not error");
}
console.log("ok   abort during onPayload on tool-result delivery ends cleanly as aborted");
{
	// A2-03: /btw follow-up with thinking + multiple text blocks reuses warm mirror instead of rebuilding.
	const { sessionPath } = await import("../src/session-extend.ts");
	const btwOpt = { sessionId: "main-for-btw:side:conversation:btw:thinking:0", cwd: agentDir };
	const q1 = { role: "user", content: "Quick question?", timestamp: 1 };
	const r1 = await run([
		{ type: "stream_event", event: { type: "message_start", message: { id: "m_btw_1", usage: { input_tokens: 5, output_tokens: 1 } } } },
		{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
		{ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "pondering" } } },
		{ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_btw" } } },
		{ type: "stream_event", event: { type: "content_block_stop", index: 0 } },
		{ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
		{ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Part one. " } } },
		{ type: "stream_event", event: { type: "content_block_stop", index: 1 } },
		{ type: "stream_event", event: { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } } },
		{ type: "stream_event", event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Part two." } } },
		{ type: "stream_event", event: { type: "content_block_stop", index: 2 } },
		{ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } } },
		{ type: "stream_event", event: { type: "message_stop" } },
		success("Part one. Part two."),
	], { ...context, messages: [q1] }, btwOpt);
	assert.equal(r1.stopReason, "stop");
	const btwMirrorId = queries.at(-1).options.sessionId ?? queries.at(-1).options.resume;
	const btwMirrorFile = sessionPath(btwMirrorId, agentDir);
	mkdirSync(dirname(btwMirrorFile), { recursive: true });
	writeFileSync(btwMirrorFile, JSON.stringify({ type: "marker", sessionId: btwMirrorId, note: "btw-mirror-kept" }) + "\n");
	// OMP's btw-turn.ts replays only visible concatenated text without thinking blocks.
	const replayedBtw = { role: "assistant", content: [{ type: "text", text: "Part one. Part two." }], api: model.api, provider: model.provider, model: model.id, usage: r1.usage, stopReason: "stop", timestamp: 2 };
	const r2 = await run([success("Follow-up answer.")], {
		...context,
		messages: [q1, replayedBtw, { role: "user", content: "And next?", timestamp: 3 }],
	}, btwOpt);
	assert.equal(r2.stopReason, "stop");
	assert.equal(queries.at(-1).options.resume, btwMirrorId, "/btw follow-up resumes warm mirror");
	assert.match(readFileSync(btwMirrorFile, "utf8"), /btw-mirror-kept/, "/btw thinking + multi-text reply must not trigger mirror rebuild");
}
console.log("ok   /btw follow-ups with thinking and multiple text blocks reuse their warm mirror");
{
	// After a restart, over RPC and on older OMP, a /btw turn that used tools comes back as one text without its rounds.
	const { sessionPath } = await import("../src/session-extend.ts");
	const say = (text, timestamp) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp });
	const ask = (content, timestamp) => ({ role: "user", content, timestamp });
	const main = [ask("Main question", 1), say("Main answer", 2)];
	const question = ask("What does it say?", 3);
	const lookUp = async (opts, history, id) => {
		messages = async function* () {
			yield* responseFrames(`${id}-1`, [textBlock("Let me look."), callBlock(id)], "tool_use");
			await withToolClient(queries.at(-1).options.mcpServers["custom-tools"], (client) => client.callTool({ name: "read", arguments: {} }));
			yield* responseFrames(`${id}-2`, [textBlock("It says hello. ")], "end_turn");
			yield success("It says hello. ");
		};
		const call = await registered.streamSimple(model, { ...context, messages: history }, opts).result();
		assert.equal(call.stopReason, "toolUse", call.errorMessage);
		const reply = await registered.streamSimple(model, { ...context, messages: [...history, call, toolResult(id, "hello")] }, opts).result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		await new Promise(setImmediate);
		const { options } = queries.at(-1);
		const mirror = options.sessionId ?? options.resume;
		appendFileSync(sessionPath(mirror, agentDir), JSON.stringify({ type: "marker", sessionId: mirror, note: `kept-${id}` }) + "\n");
		return mirror;
	};
	const followUp = async (opts, history) => {
		assert.equal((await run([success("Sure.")], { ...context, messages: history }, opts)).stopReason, "stop");
		return readFileSync(sessionPath(queries.at(-1).options.resume, agentDir), "utf8");
	};
	const opts = { sessionId: "main-btw-tools:side:conversation:btw:tools:0", cwd: agentDir };
	const replayed = [...main, question, say("Let me look.\n\nIt says hello.", 4)];
	const mirror = await lookUp(opts, [...main, question], "toolu_btw_a");
	assert.match(await followUp(opts, [...replayed, ask("Sure?", 5)]), /kept-toolu_btw_a/, "the first follow-up keeps Claude's session");
	assert.equal(queries.at(-1).options.resume, mirror);
	// A later turn of the same topic can use tools too.
	const second = [...replayed, ask("Sure?", 5), say("Sure.", 6), ask("Look again", 7)];
	assert.equal(await lookUp(opts, second, "toolu_btw_b"), mirror);
	assert.match(await followUp(opts, [...second, say("Let me look.\n\nIt says hello.", 8), ask("Thanks", 9)]), /kept-toolu_btw_b/, "and so does a later one");
	for (const [name, history] of Object.entries({
		"another answer": [...main, question, say("Something else.", 4)],
		"another main conversation": [ask("Edited question", 1), say("Main answer", 2), question, say("Let me look.\n\nIt says hello.", 4)],
	})) {
		const changed = { ...opts, sessionId: `main-btw-tools:side:conversation:btw:${name}:0` };
		await lookUp(changed, [...main, question], "toolu_btw_c");
		assert.doesNotMatch(await followUp(changed, [...history, ask("Sure?", 5)]), /kept-toolu_btw_c/, `${name} rebuilds`);
	}
}
console.log("ok   /btw follow-ups keep Claude's session after a turn that used tools");
{
	// Claude Code records the system prompt of a session's first request and ignores another one on resume.
	const { sessionPath } = await import("../src/session-extend.ts");
	const project = (text) => [`<project-context>${text}</project-context>`];
	const recall = "<memories>\nRECALLED LATER\n</memories>";
	const history = [];
	const turn = async (systemPrompt, opts = {}) => {
		history.push({ role: "user", content: `Question ${history.length}`, timestamp: history.length + 1 });
		const reply = await run([assistant("Answer"), success("Answer")], { ...context, systemPrompt, messages: [...history] }, { sessionId: "changed-prompt", cwd: agentDir, ...opts });
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		history.push(reply);
		const { options } = queries.at(-1);
		const path = sessionPath(options.sessionId ?? options.resume, agentDir);
		mkdirSync(dirname(path), { recursive: true });
		if (!existsSync(path)) writeFileSync(path, "{}\n");
		return options;
	};
	const first = await turn(project("OLD RULES"));
	assert.equal(first.verbatimPrompts, true, "provider input is not a Claude Code slash command or file mention");
	assert.equal((await turn(project("OLD RULES"))).systemPrompt.snapshot, undefined, "the recorded prompt still fits");
	const later = await turn([...project("OLD RULES"), recall]);
	assert.match(later.systemPrompt.append, /RECALLED LATER/);
	assert.equal(later.systemPrompt.snapshot, false, "Claude Code must not replace new recall with the recorded prompt");
	assert.equal((await turn([...project("OLD RULES"), recall])).systemPrompt.snapshot, false, "the snapshot still predates recall");
	const changed = await turn(project("NEW RULES"));
	assert.equal(changed.resume, first.sessionId, "the session is kept");
	assert.match(changed.systemPrompt.append, /NEW RULES/);
	assert.equal(changed.systemPrompt.snapshot, false, "changed instructions reach Claude");
	assert.equal((await turn(project("NEW RULES"))).systemPrompt.snapshot, false, "and stay in force");
	assert.equal((await turn(project("OLD RULES"))).systemPrompt.snapshot, undefined, "the recorded prompt fits again");
}
console.log("ok   changed instructions replace the system prompt that Claude Code recorded");
{
	// A2-04: shorter matching-prefix history without needsRebuild rebuilds with priorMessages instead of dropping them.
	const { sessionPath } = await import("../src/session-extend.ts");
	const opt = { sessionId: "shorter-prefix-rebuild", cwd: agentDir };
	const u1 = { role: "user", content: "turn 1", timestamp: 1 };
	const a1 = await run([success("answer 1")], { ...context, messages: [u1] }, opt);
	const mirror1 = queries.at(-1).options.sessionId;
	mkdirSync(dirname(sessionPath(mirror1, agentDir)), { recursive: true });
	writeFileSync(sessionPath(mirror1, agentDir), JSON.stringify({ type: "user", sessionId: mirror1, uuid: "u1", message: { role: "user", content: "turn 1" } }) + "\n");
	const u2 = { role: "user", content: "turn 2", timestamp: 2 };
	const a2 = await run([success("answer 2")], { ...context, messages: [u1, a1, u2] }, opt);
	const u3 = { role: "user", content: "turn 3", timestamp: 3 };
	const a3 = await run([success("answer 3")], { ...context, messages: [u1, a1, u2, a2, u3] }, opt);
	assert.equal(a3.stopReason, "stop");
	// Now history shrinks back to [u1, a1, u2_alt] (priorMessages.length = 2 < cursor = 4) without a session_tree event.
	const rShrunk = await run([success("rebuilt answer")], {
		...context,
		messages: [u1, a1, { role: "user", content: "branch from turn 1", timestamp: 4 }],
	}, opt);
	assert.equal(rShrunk.stopReason, "stop");
	const resumed = queries.at(-1).options.resume;
	assert.ok(resumed, "shorter non-empty history must rebuild and resume a mirror instead of clean-starting with zero history");
	const rebuiltText = readFileSync(sessionPath(resumed, agentDir), "utf8");
	assert.match(rebuiltText, /turn 1/);
	assert.match(rebuiltText, /answer 1/);
}
console.log("ok   shorter matching-prefix history rebuilds with prior messages instead of dropping history");
{
	// A3-06: AskClaude ignores subagent stream_event text & stop_reason when parent_tool_use_id is set.
	const binding = await bind();
	const delegated = binding.extensions[0].tools.get("AskClaude").definition;
	const { SessionManager } = await import("@oh-my-pi/pi-coding-agent/session/session-manager");
	const ctx = { ...askContext, sessionManager: SessionManager.inMemory(askContext.cwd) };
	await startBinding(binding, ctx);
	messages = [
		{ type: "stream_event", parent_tool_use_id: "toolu_sub_1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT NOISE" } } },
		{ type: "stream_event", parent_tool_use_id: "toolu_sub_1", event: { type: "message_delta", delta: { stop_reason: "refusal" } } },
		{ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Top-level answer." } } },
		{ type: "result", subtype: "success", stop_reason: null, result: "", usage: { input_tokens: 1, output_tokens: 2 } },
	];
	const res = await delegated.execute("subagent-stream", { prompt: "check", isolated: true }, undefined, undefined, ctx);
	assert.equal(res.isError, undefined, `subagent refusal must not fail top-level AskClaude: ${res.content?.[0]?.text}`);
	assert.equal(res.content[0].text, "Top-level answer.");

	// Top-level non-streamed assistant stop_reason: "max_tokens" with result.stop_reason: null still reports truncation.
	messages = [
		{ type: "assistant", message: { stop_reason: "max_tokens", content: [{ type: "text", text: "Cut off" }] } },
		{ type: "result", subtype: "success", stop_reason: null, result: "Cut off", usage: { input_tokens: 1, output_tokens: 2 } },
	];
	const truncated = await delegated.execute("assistant-trunc", { prompt: "check", isolated: true }, undefined, undefined, ctx);
	assert.equal(truncated.isError, true);
	assert.match(truncated.content[0].text, /truncated/i);

	messages = [
		{ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "schema_enforcement_failed" } } },
		{ ...success("invalid output"), stop_reason: null, usage: { input_tokens: 5, output_tokens: 39 } },
	];
	const failed = await delegated.execute("schema", { prompt: "check", isolated: true }, undefined, undefined, ctx);
	assert.equal(failed.isError, true);
	assert.match(failed.content[0].text, /schema/);
	const ledger = readFileSync(join(process.env.PI_CODING_AGENT_DIR, "claude-bridge", "usage-ledger.jsonl"), "utf8");
	const last = JSON.parse(ledger.trimEnd().split("\n").at(-1));
	assert.equal(last.kind, "askclaude");
	assert.equal(last.output, 39);
	messages = [assistant("first "), { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "max_tokens" } } },
		assistant("second"), { ...success("second"), stop_reason: "end_turn" }];
	const joined = await delegated.execute("continued", { prompt: "check", isolated: true }, undefined, undefined, ctx);
	assert.equal(joined.content[0].text, "first second");
}
console.log("ok   AskClaude ignores subagent stream_event stop/text and honors top-level assistant stop_reason");

{
	const configPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
	const ledgerPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge", "usage-ledger.jsonl");
	const original = readFileSync(configPath, "utf8");
	const other = "claude-sonnet-5-6";
	const switches = ["CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK", "CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK"];
	const sent = () => switches.map(name => queries.at(-1).options.env[name]);
	const rows = async task => {
		const before = readFileSync(ledgerPath, "utf8").trimEnd().split("\n").length;
		const result = await task();
		const added = readFileSync(ledgerPath, "utf8").trimEnd().split("\n").slice(before).map(JSON.parse);
		return { result, added, brief: added.map(({ kind, model, input, output, declined }) => [kind, model, input, output, ...(declined ? ["declined"] : [])]) };
	};
	const event = ev => ({ type: "stream_event", event: ev });
	const usage = (input_tokens, output_tokens, cache_creation_input_tokens = 0) => ({ input_tokens, output_tokens, cache_read_input_tokens: 0, cache_creation_input_tokens });
	const reply = (id, served, final, blocks = [], stop_reason = "end_turn") => [
		event({ type: "message_start", message: { id, model: served, usage: { ...final, iterations: undefined, output_tokens: 1 } } }),
		...[...blocks, { type: "text", text: "" }].flatMap((content_block, index) => [
			event({ type: "content_block_start", index, content_block }),
			...(content_block.type === "text" ? [event({ type: "content_block_delta", index, delta: { type: "text_delta", text: `from ${id}` } })] : []),
			event({ type: "content_block_stop", index }),
		]),
		event({ type: "message_delta", delta: { stop_reason }, usage: final }),
		event({ type: "message_stop" }),
	];
	const switched = category => reply("switched", other, { ...usage(412, 264), iterations: [
		{ type: "message", model: model.id, ...usage(535, 0) }, { type: "fallback_message", model: other, ...usage(412, 264) },
	] }, [{ type: "fallback", from: { model: model.id }, to: { model: other }, trigger: { type: "refusal", category } }]);
	const cost = (id, input, output) => {
		const { cost } = registry.find("claude-bridge", id);
		return (input * cost.input + output * cost.output) / 1e6;
	};
	const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} !== ${expected}`);
	assert.notEqual(cost(other, 412, 264), cost(model.id, 412, 264), "the two fixture models must differ in price");
	const answer = cost(other, 412, 264);
	const refusal = cost(model.id, 535, 0);
	const total = { ...success("from switched"), usage: usage(412, 264) };
	// Recorded from Claude Code 2.1.358: only the first refused request keeps its category in the stream.
	const refusedRequest = (id, details, notices, final, written = []) => [
		event({ type: "message_start", message: { id, model: model.id, usage: usage(535, 1) } }),
		...written.flatMap(content_block => [event({ type: "content_block_start", index: 0, content_block }), event({ type: "content_block_stop", index: 0 })]),
		...notices,
		event({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: details }, usage: final }),
		event({ type: "message_stop" }),
	];
	const clientRetry = (category, written) => [
		...refusedRequest("refused-1", { type: "refusal", category }, [], usage(535, written ? 1 : 0), written),
		{ type: "system", subtype: "informational", content: "continuing once" },
		{ type: "user", isSynthetic: true, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "stopped" }] } },
		...refusedRequest("refused-2", null, [{ type: "system", subtype: "model_refusal_fallback", trigger: "refusal", direction: "retry", scope: "session",
			original_model: model.id, fallback_model: other, api_refusal_category: category, retracted_message_uuids: [] }], { ...usage(535, 1), iterations: [] }, written),
		...reply("retried", other, usage(412, 264)),
		{ ...success("from retried"), usage: usage(1070, 264) },
	];
	try {
		const config = JSON.parse(original);
		// Hiding the fallback model from the picker must not hide its price.
		config.provider = { ...config.provider, excludeModels: ["sonnet"], disableRefusalFallback: true, disableModelAccessFallback: true };
		writeFileSync(configPath, JSON.stringify(config));
		const binding = await bind();
		const provider = providerFor(binding);
		assert.ok(!provider.models.some(({ id }) => id.includes("sonnet")));
		const { options } = await hostBinding(binding, SessionManager.create(agentDir, join(agentDir, "journal-served-model")));
		const turn = batch => rows(() => run(batch, context, options, provider));
		const refresh = () => run([warmUsage, warmThinking], context, { ...options, maxTokens: 1 }, provider);

		const first = await turn([...reply("first", model.id, usage(10, 5, 50_000)), { ...success("from first"), usage: usage(10, 5, 50_000) }]);
		assert.equal(first.result.upstreamModel, undefined);
		assert.deepEqual(first.brief, [["turn", model.id, 10, 5]]);
		assert.deepEqual(sent(), ["1", "1"], "conversation turns carry both switches");
		assert.equal((await refresh()).stopReason, "stop");
		assert.deepEqual(sent(), ["1", "1"], "cache refreshes carry both switches");

		for (const [category, expected, billed] of [["cyber", answer, []], ["bio", answer + refusal, [["turn", model.id, 535, 0, "declined"]]]]) {
			const { result, added, brief } = await turn([...switched(category), total]);
			assert.equal(result.stopReason, "stop", result.errorMessage);
			assert.equal(result.upstreamModel, other);
			near(result.usage.cost.total, expected, category);
			assert.equal(result.usage.input, 412, "tokens and context size describe the returned attempt");
			assert.deepEqual(brief, [...billed, ["turn", other, 412, 264]]);
			assert.ok(added.every(row => !row.miss), "a model switch alone is not a cache miss");
			const sentBefore = queries.length;
			assert.match((await refresh()).errorMessage, /cache refresh/);
			assert.equal(queries.length, sentBefore, "the requested model's cache is not refreshed after another model answered");
		}
		for (const [category, expected] of [["cyber", answer], ["bio", answer + 2 * refusal]]) {
			const { result, brief } = await turn(clientRetry(category));
			assert.equal(result.stopReason, "stop", result.errorMessage);
			assert.equal(result.upstreamModel, other);
			near(result.usage.cost.total, expected, `client-side retry, ${category}`);
			assert.deepEqual(brief, [["turn", model.id, 535, 0], ["turn", model.id, 535, 0], ["turn", other, 412, 264]]);
			const once = await rows(() => run(clientRetry(category), summaryContext, {}, provider));
			near(once.result.usage.cost.total, expected, `one-shot client-side retry, ${category}`);
			assert.deepEqual(once.brief, [["one-shot", model.id, 1070, 0], ["one-shot", other, 412, 264]]);
		}
		// One real token looks like the placeholder in the counts. Only the content block tells them apart.
		for (const written of [{ type: "text", text: "" }, { type: "thinking", thinking: "", signature: "" }]) {
			const { result, brief } = await turn(clientRetry("cyber", [written]));
			near(result.usage.cost.total, answer + 2 * cost(model.id, 535, 1), `one refused ${written.type} token`);
			assert.deepEqual(brief, [["turn", model.id, 535, 1], ["turn", model.id, 535, 1], ["turn", other, 412, 264]]);
		}
		const back = await turn([...reply("back", model.id, usage(20, 6, 50_000)), { ...success("from back"), usage: usage(20, 6, 50_000) }]);
		assert.deepEqual(back.brief, [["turn", model.id, 20, 6]]);
		assert.equal(back.added[0].miss, undefined);
		assert.equal((await refresh()).stopReason, "stop", "refreshes resume with the requested model");

		const unknown = await turn([...reply("unknown", "claude-unreleased-9", usage(412, 264)), total]);
		assert.equal(unknown.result.stopReason, "stop", unknown.result.errorMessage);
		near(unknown.result.usage.cost.total, cost(model.id, 412, 264), "a model without a list price is priced as the requested one");

		const oneShot = await rows(() => run([...switched("bio"), total], summaryContext, {}, provider));
		assert.equal(oneShot.result.content[0].text, "from switched");
		assert.equal(oneShot.result.upstreamModel, other);
		near(oneShot.result.usage.cost.total, answer + refusal, "one-shot");
		assert.deepEqual(oneShot.brief, [["one-shot", other, 412, 264], ["one-shot", model.id, 535, 0]]);
		assert.deepEqual(sent(), ["1", "1"], "one-shot calls carry both switches");

		await startBinding(binding, askContext);
		const delegated = binding.extensions[0].tools.get("AskClaude").definition;
		const ask = batch => rows(() => {
			messages = batch;
			return delegated.execute("served", { prompt: "check", model: model.id, isolated: true }, undefined, undefined, askContext);
		});
		const mixed = await ask([...reply("one", model.id, usage(30, 3), [], "end_turn"), ...reply("two", other, usage(40, 4)), { ...success("done"), usage: usage(70, 7) }]);
		assert.equal(mixed.result.content[0].text, "done");
		assert.deepEqual(mixed.brief.map(([kind, id, ...tokens]) => [kind, id.replace("[1m]", ""), ...tokens]), [["askclaude", model.id, 30, 3], ["askclaude", other, 40, 4]]);
		const sticky = await ask([...reply("sticky", other, usage(40, 4)), { ...success("done"), usage: usage(41, 5) }]);
		assert.deepEqual(sticky.brief, [["askclaude", other, 41, 5]], "one model keeps the SDK's own total");
		const refused = await ask(clientRetry("bio"));
		assert.deepEqual(refused.brief.map(([kind, id, ...tokens]) => [kind, id.replace("[1m]", ""), ...tokens]), [["askclaude", model.id, 1070, 0], ["askclaude", other, 412, 264]]);
		const wrote = await ask(clientRetry("cyber", [{ type: "text", text: "" }]));
		assert.deepEqual(wrote.brief.map(([, , ...tokens]) => tokens), [[1070, 2], [412, 264]]);
		assert.deepEqual(sent(), ["1", "1"], "AskClaude carries both switches");
		assert.ok(switches.every(name => process.env[name] === undefined), "OMP's own environment is untouched");
	} finally {
		writeFileSync(configPath, original);
	}
	await run([success("defaults")], context, { sessionId: "fallback-defaults" });
	assert.deepEqual(sent(), [undefined, undefined], "Claude Code's fallbacks stay on by default");
}
console.log("ok   replies, one-shots and AskClaude are priced and ledgered by the model that served them; fallback switches reach every child");
{
	// OMP aborts the run after an accepted yield. The run is over, not interrupted: the next message
	// continues Claude Code's records, the yield call included. A user's abort keeps them only
	// through the last answered tool round.
	const { sessionPath } = await import("../src/session-extend.ts");
	const { TERMINAL_TOOL_RESULT_ABORT_REASON } = await import("@oh-my-pi/pi-agent-core/agent-loop");
	const user = (content, timestamp) => ({ role: "user", content, timestamp });
	const followUp = async (name, { reason, readFirst, aside, rewrite = (reply) => reply }) => {
		const options = { sessionId: `stopped-${name}`, cwd: agentDir };
		const [readId, lastId] = [`toolu_read_${name}`, `toolu_last_${name}`];
		const history = [user("do the task", 1)];
		const released = Promise.withResolvers();
		messages = async function* (closed) {
			if (readFirst) {
				yield* responseFrames(`read-${name}`, [callBlock(readId)], "tool_use");
				await released.promise;
			}
			yield* responseFrames(`last-${name}`, [callBlock(lastId)], "tool_use");
			await closed;
		};
		const controller = new AbortController();
		const step = () => registered.streamSimple(model, { ...context, messages: [...history] }, { ...options, signal: controller.signal }).result();
		let reply = await step();
		if (readFirst) {
			history.push(reply, toolResult(readId, "NOTE BODY"));
			const pending = step();
			released.resolve();
			reply = await pending;
		}
		assert.equal(reply.stopReason, "toolUse", reply.errorMessage);
		const oldId = queries.at(-1).options.sessionId;
		const attachment = (note) => ({ type: "attachment", attachment: { type: "date", content: note } });
		const answered = (id, content) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
		const called = (id) => ({ type: "assistant", message: { role: "assistant", content: [callBlock(id)] } });
		const records = [
			{ type: "user", message: { role: "user", content: "do the task" } },
			attachment("CC-ONLY START"),
			...(readFirst ? [called(readId), answered(readId, "NOTE BODY"), attachment("CC-ONLY AFTER READ")] : []),
			called(lastId),
			answered(lastId, "Operation aborted"),
		];
		mkdirSync(dirname(sessionPath(oldId, agentDir)), { recursive: true });
		writeFileSync(sessionPath(oldId, agentDir), records.map((r, i) => JSON.stringify({ sessionId: oldId, uuid: `${name}-${i}`,
			parentUuid: i ? `${name}-${i - 1}` : null, timestamp: "2026-11-06T10:00:00.000Z", ...r })).join("\n") + "\n");
		controller.abort(reason);
		await new Promise(setImmediate);
		if (aside) {
			let copy;
			messages = async function* () {
				copy = readFileSync(sessionPath(queries.at(-1).options.resume, agentDir), "utf8");
				yield success("aside");
			};
			const other = { ...reply, stopReason: "stop", content: [{ type: "text", text: "ANOTHER REPLY" }] };
			await registered.streamSimple(model, { ...context, messages: [...history, other, user("aside?", 4)] },
				{ ...options, sessionId: `${options.sessionId}:side:one`, parentSessionId: options.sessionId }).result();
			await new Promise(setImmediate);
			return { copy, lastId };
		}
		history.push(rewrite(reply), toolResult(lastId, "SUBMITTED"), user("and now?", 4));
		let text;
		messages = async function* () {
			text = readFileSync(sessionPath(queries.at(-1).options.resume, agentDir), "utf8");
			yield success("next answer");
		};
		const answer = await registered.streamSimple(model, { ...context, messages: history }, options).result();
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		await new Promise(setImmediate);
		assert.notEqual(queries.at(-1).options.resume, oldId, `${name}: the stopped process may still be writing the old file`);
		const blocks = text.trim().split("\n").map(JSON.parse).flatMap((r) => Array.isArray(r.message?.content) ? r.message.content : []);
		for (const id of readFirst ? [readId, lastId] : [lastId]) {
			assert.equal(blocks.filter((b) => b.type === "tool_use" && b.id === id).length, 1, `${name}: one call for ${id}`);
			const results = blocks.filter((b) => b.type === "tool_result" && b.tool_use_id === id);
			assert.equal(results.length, 1, `${name}: one result for ${id}`);
			assert.doesNotMatch(JSON.stringify(results[0].content), /Operation aborted/, `${name}: OMP's result`);
		}
		return text;
	};
	for (const readFirst of [false, true]) {
		const text = await followUp(`yield-${readFirst}`, { reason: TERMINAL_TOOL_RESULT_ABORT_REASON, readFirst });
		assert.match(text, /CC-ONLY START/, "the message after a yield continues the session");
		if (readFirst) assert.match(text, /CC-ONLY AFTER READ/, "up to the yield call");
	}
	assert.doesNotMatch(await followUp("esc", { reason: "Interrupted by user", readFirst: false }), /CC-ONLY/,
		"a user's abort does not keep an unanswered round");
	const escaped = await followUp("esc-read", { reason: "Interrupted by user", readFirst: true });
	assert.match(escaped, /CC-ONLY START/, "a first turn keeps its answered rounds too");
	assert.doesNotMatch(escaped, /CC-ONLY AFTER READ/);
	const changed = await followUp("yield-changed", { reason: TERMINAL_TOOL_RESULT_ABORT_REASON, readFirst: true,
		rewrite: (reply) => ({ ...reply, content: reply.content.map((b) => ({ ...b, arguments: { path: "other" } })) }) });
	assert.doesNotMatch(changed, /CC-ONLY/, "a changed yield reply rebuilds");
	const { copy, lastId } = await followUp("yield-aside", { reason: TERMINAL_TOOL_RESULT_ABORT_REASON, readFirst: true, aside: true });
	assert.match(copy, /ANOTHER REPLY/, "a side request's copy holds the reply in OMP's history");
	assert.ok(!copy.includes(lastId), "not the call Claude Code recorded in its place");
}
console.log("ok   a message after a yield continues Claude Code's records; a user's abort keeps only answered rounds");
{
	// Claude Code keeps only the path of a large tool output in its records. The directory holding it
	// stays while records point there, after their session file has moved to a new ID.
	const { sessionPath } = await import("../src/session-extend.ts");
	const user = (content, timestamp) => ({ role: "user", content, timestamp });
	const mirrorId = () => queries.at(-1).options.resume ?? queries.at(-1).options.sessionId;
	// The records hold paths as JSON, which escapes the backslashes of a Windows path.
	const pointsTo = (id, path) => readFileSync(sessionPath(id, agentDir), "utf8").includes(JSON.stringify(path).slice(1, -1));
	const dir = (id) => sessionPath(id, agentDir).replace(/\.jsonl$/, "");
	const send = async (history, opts) => {
		messages = [success("ok")];
		const result = await registered.streamSimple(model, { ...context, messages: [...history] }, opts).result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
		await new Promise(setImmediate);
		return result;
	};
	for (const stopped of [false, true]) {
		const options = { sessionId: `spilled-${stopped}`, cwd: agentDir };
		const side = { ...options, sessionId: `${options.sessionId}:side:conversation:btw:0`, parentSessionId: options.sessionId };
		// A completed turn whose tool output Claude Code saved beside the session file.
		const history = [user("read the big file", 1)];
		history.push(await send(history, options));
		const first = mirrorId();
		const saved = join(dir(first), "tool-results", "out.txt");
		mkdirSync(dirname(saved), { recursive: true });
		writeFileSync(saved, "FULL OUTPUT");
		writeFileSync(sessionPath(first, agentDir), [
			{ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "read the big file" } },
			{ type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: `Output saved to: ${saved}` }] } },
		].map((r) => JSON.stringify({ sessionId: first, timestamp: "2026-11-06T10:00:00.000Z", ...r })).join("\n") + "\n");
		history.push(user("go on", 2));
		history.push(await send(history, options));
		assert.equal(mirrorId(), first);

		if (!stopped) {
			// A /btw copy of the conversation points into its directory, and the rebuild keeps its ID.
			await send([...history, user("aside?", 3)], side);
			history[0] = user("read the big file, edited", 1);
			history.push(user("after the edit", 4));
			await send(history, options);
			assert.equal(mirrorId(), first);
			assert.ok(existsSync(saved), "the /btw copy keeps the saved file through a rebuild under the same ID");
			continue;
		}
		// The next turn is stopped, so the conversation moves to a new ID.
		const controller = new AbortController();
		const waiting = Promise.withResolvers();
		messages = async function* (closed) { waiting.resolve(); await closed; };
		history.push(user("stop me", 3));
		const interrupted = registered.streamSimple(model, { ...context, messages: [...history] }, { ...options, signal: controller.signal }).result();
		await waiting.promise;
		controller.abort("Interrupted by user");
		assert.equal((await interrupted).stopReason, "aborted");
		await new Promise(setImmediate);
		history.push(user("and now?", 4));
		history.push(await send(history, options));
		const second = mirrorId();
		assert.notEqual(second, first);
		assert.equal(existsSync(sessionPath(first, agentDir)), false, "the replaced session file goes");
		assert.ok(pointsTo(second, saved), "the kept records point to the saved output");
		assert.equal(readFileSync(saved, "utf8"), "FULL OUTPUT", "the saved output is still readable");

		// A /btw copy points there too. A rewritten history rebuilds each from OMP's full results.
		const aside = [...history, user("aside?", 5)];
		aside.push(await send(aside, side));
		const copy = mirrorId();
		assert.ok(pointsTo(copy, saved));
		history[0] = user("read the big file, edited", 1);
		history.push(user("after the edit", 6));
		history.push(await send(history, options));
		assert.ok(!pointsTo(mirrorId(), saved));
		assert.ok(existsSync(saved), "the /btw copy still points to it");
		await send([user("read the big file, edited", 1), ...aside.slice(1), user("still there?", 7)], side);
		assert.equal(existsSync(dir(first)), false, "gone once no records point there");
	}
}
console.log("ok   a saved large output stays readable after the session moves to a new ID, while records point to it");
{
	// Only the bridge's own earlier directories are removed. A path to another one, as in a subagent's
	// report or a user's message, is just text.
	const { sessionPath } = await import("../src/session-extend.ts");
	const cwd = process.env.PI_CODING_AGENT_DIR;
	const user = (content, timestamp) => ({ role: "user", content, timestamp });
	const mirrorId = () => queries.at(-1).options.resume ?? queries.at(-1).options.sessionId;
	const dir = (id) => sessionPath(id, cwd).replace(/\.jsonl$/, "");
	const send = async (history, options) => {
		messages = [success("ok")];
		const result = await registered.streamSimple(model, { ...context, messages: [...history] }, options).result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
		await new Promise(setImmediate);
		return result;
	};
	const stop = async (history, options) => {
		const controller = new AbortController();
		const waiting = Promise.withResolvers();
		messages = async function* (closed) { waiting.resolve(); await closed; };
		const result = registered.streamSimple(model, { ...context, messages: [...history] }, { ...options, signal: controller.signal }).result();
		await waiting.promise;
		controller.abort("Interrupted by user");
		assert.equal((await result).stopReason, "aborted");
		await new Promise(setImmediate);
	};
	const save = (id) => {
		const path = join(dir(id), "tool-results", "out.txt");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "FULL OUTPUT");
		return path;
	};
	// A conversation whose output Claude Code saved beside the session file, stopped and moved to a new ID.
	const moved = async (options) => {
		const history = [...answeredHistory("read the big file"), user("go on", 2)];
		history.push(await send(history, options));
		const first = mirrorId();
		const saved = save(first);
		appendFileSync(sessionPath(first, cwd), JSON.stringify({ type: "assistant", uuid: `saved-${first}`, sessionId: first,
			timestamp: "2026-11-06T10:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: `Output saved to: ${saved}` }] } }) + "\n");
		history.push(user("stop me", 3));
		await stop(history, options);
		history.push(user("and now?", 4));
		history.push(await send(history, options));
		assert.notEqual(mirrorId(), first);
		return { history, first, saved };
	};
	const compacted = [...answeredHistory("summary of the work so far"), user("continue", 9)];

	// A side request's copy lists the session it was taken from, which goes on under the same ID.
	const live = { sessionId: "owned-live", cwd };
	const current = [...answeredHistory("read the big file"), user("go on", 2)];
	current.push(await send(current, live));
	const liveId = mirrorId();
	const liveOutput = save(liveId);
	await send([...current, user("aside?", 3)], { ...live, sessionId: "owned-live:side:one", parentSessionId: live.sessionId });
	const copyId = mirrorId();
	assert.notEqual(copyId, liveId);
	assert.equal(existsSync(sessionPath(copyId, cwd)), false, "the side request's copy is dropped");
	assert.ok(existsSync(sessionPath(liveId, cwd)), "the live session file stays");
	assert.equal(readFileSync(liveOutput, "utf8"), "FULL OUTPUT", "and so does its saved output");
	current.push(user("and now?", 4));
	await send(current, live);
	assert.equal(mirrorId(), liveId, "the conversation goes on under the same ID");

	// A subagent's saved output, and a directory the bridge never made: the main conversation only mentions them.
	const child = await hostBinding(await bind(), SessionManager.create(cwd, join(agentDir, "journal-owned-child")),
		{ kind: "sub", id: "Owner", name: "reviewer", depth: 1, parentId: "Main" });
	const childSide = await moved({ ...child.options, cwd });
	const foreign = save("11111111-2222-4333-8444-555555555555");
	const main = { sessionId: "owned-main", cwd };
	await send([...answeredHistory(`the report names ${childSide.saved}, and see ${foreign}`), user("go on", 2)], main);
	await send(compacted, main);
	assert.ok(existsSync(childSide.saved), "another conversation's saved output survives");
	assert.ok(existsSync(foreign), "a directory that is only mentioned survives");

	// Stopped again, then compacted: the rebuild moves to a third ID and nothing points to the first.
	const twice = { sessionId: "owned-twice", cwd };
	const { history, first } = await moved(twice);
	history.push(user("stop again", 5));
	await stop(history, twice);
	assert.ok(existsSync(dir(first)));
	await send(compacted, twice);
	assert.equal(existsSync(dir(first)), false, "the first directory goes with the last records that pointed there");

	// A one-off side request holds its copy while the conversation is compacted.
	const held = { sessionId: "owned-held", cwd };
	const source = await moved(held);
	const release = Promise.withResolvers();
	const running = Promise.withResolvers();
	messages = async function* () { running.resolve(); await release.promise; yield success("aside"); };
	const aside = registered.streamSimple(model, { ...context, messages: [...source.history, user("aside?", 5)] },
		{ ...held, sessionId: "owned-held:side:one", parentSessionId: held.sessionId }).result();
	await running.promise;
	await send(compacted, held);
	assert.ok(existsSync(source.saved), "the running copy keeps it");
	release.resolve();
	assert.equal((await aside).stopReason, "stop");
	await new Promise(setImmediate);
	assert.equal(existsSync(dir(source.first)), false, "and it goes when the copy does");

	// A /btw copy lasts until the OMP session is closed or switched.
	const closing = await hostBinding(await bind(), SessionManager.create(cwd, join(agentDir, "journal-owned-closing")),
		{ kind: "sub", id: "Closing", name: "reviewer", depth: 1, parentId: "Main" });
	const own = { ...closing.options, cwd };
	const kept = await moved(own);
	await send([...kept.history, user("aside?", 5)],
		{ ...own, sessionId: `${own.sessionId}:side:conversation:btw:0`, parentSessionId: own.sessionId });
	await send(compacted, own);
	assert.ok(existsSync(kept.saved), "the /btw copy keeps it");
	await closing.runner.emit({ type: "session_shutdown" });
	assert.equal(existsSync(dir(kept.first)), false, "gone with the copy");
	await child.runner.emit({ type: "session_shutdown" });

	// Another model's turn makes the session file grow under its ID. Then the subagent is closed and reopened.
	const manager = SessionManager.create(cwd, join(agentDir, "journal-owned-grown"));
	const identity = { kind: "sub", id: "Grown", name: "reviewer", depth: 1, parentId: "Main" };
	const opened = await hostBinding(await bind(), manager, identity);
	const mine = { ...opened.options, cwd };
	const grown = await moved(mine);
	const second = mirrorId();
	await send([...grown.history, user("aside?", 5)],
		{ ...mine, sessionId: `${mine.sessionId}:side:conversation:btw:0`, parentSessionId: mine.sessionId });
	grown.history.push(user("to another model", 6), { ...grown.history.at(-1), content: [{ type: "text", text: "ANOTHER MODEL" }] }, user("back", 8));
	grown.history.push(await send(grown.history, mine));
	assert.equal(mirrorId(), second, "the session file grew in place");
	await opened.runner.emit({ type: "session_shutdown" });
	assert.ok(existsSync(grown.saved), "the parked conversation still lists it when its side copy goes");
	const reopened = await hostBinding(await bind(), manager, identity);
	await send([...grown.history, user("revived", 9)], { ...reopened.options, cwd });
	assert.equal(mirrorId(), second);
	assert.ok(existsSync(grown.saved));
	await reopened.runner.emit({ type: "session_shutdown" });
}
console.log("ok   only the bridge's own earlier directories are removed, once no conversation may point there");

{
	// Side requests around a subagent's yield. The started yield can sit among the records of the round
	// before it: a copy leaves it out, the continued session keeps it. The copies and the continued session
	// all point to the output saved beside the first file, so ending a copy must not take that away.
	const { sessionPath } = await import("../src/session-extend.ts");
	const { TERMINAL_TOOL_RESULT_ABORT_REASON } = await import("@oh-my-pi/pi-agent-core/agent-loop");
	const options = { sessionId: "yield-aside-moved", cwd: agentDir };
	const user = (content, timestamp) => ({ role: "user", content, timestamp });
	const mirror = (id) => readFileSync(sessionPath(id, agentDir), "utf8");
	const send = (history, extra) => registered.streamSimple(model, { ...context, messages: [...history] }, { ...options, ...extra }).result();
	/** Start a one-off side request, hold it open, and return its copy. */
	const aside = async (name, history) => {
		const [running, release] = [Promise.withResolvers(), Promise.withResolvers()];
		messages = async function* () { running.resolve(queries.at(-1).options.resume); await release.promise; yield success("aside"); };
		const result = send([...history, user("aside?", 9)], { sessionId: `${options.sessionId}:side:${name}`, parentSessionId: options.sessionId });
		const id = await running.promise;
		assert.ok(id, `${name}: the side request resumes a copy`);
		return { id, text: mirror(id), end: async () => {
			release.resolve();
			assert.equal((await result).stopReason, "stop");
			await new Promise(setImmediate);
			assert.equal(existsSync(sessionPath(id, agentDir)), false, `${name}: the copy is dropped`);
		} };
	};

	const answered = Promise.withResolvers();
	messages = async function* (closed) {
		yield* responseFrames("aside-read", [callBlock("toolu_aside_read")], "tool_use");
		await answered.promise;
		yield* responseFrames("aside-yield", [callBlock("toolu_aside_yield")], "tool_use");
		await closed;
	};
	const controller = new AbortController();
	const history = [user("do the task", 1)];
	history.push(await send(history, { signal: controller.signal }));
	const first = queries.at(-1).options.sessionId;
	const directory = sessionPath(first, agentDir).replace(/\.jsonl$/, "");
	const saved = join(directory, "tool-results", "out.txt");
	mkdirSync(dirname(saved), { recursive: true });
	writeFileSync(saved, "FULL OUTPUT");
	// Windows paths have backslashes, which JSON escapes.
	const savedInJson = JSON.stringify(saved).slice(1, -1);
	const record = (uuid, parentUuid, rest) => ({ sessionId: first, uuid, parentUuid, timestamp: "2026-11-06T10:00:00.000Z", ...rest });
	const called = (id) => ({ type: "assistant", message: { role: "assistant", content: [callBlock(id)] } });
	const result = (id, content) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
	const write = (...records) => appendFileSync(sessionPath(first, agentDir), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
	write(record("y1", null, { type: "user", message: { role: "user", content: "do the task" } }),
		record("y2", "y1", called("toolu_aside_read")));
	history.push(toolResult("toolu_aside_read", "FULL OUTPUT"));
	const pending = send(history, { signal: controller.signal });
	answered.resolve();
	history.push(await pending);
	assert.equal(history.at(-1).stopReason, "toolUse", history.at(-1).errorMessage);
	write(record("y3", "y2", result("toolu_aside_read", `Output saved to: ${saved}`)),
		{ type: "call-started", sessionId: first, toolUseId: "toolu_aside_yield" },
		record("y4", "y3", { type: "attachment", attachment: { type: "date", content: "CC-ONLY AFTER READ" } }));

	const during = await aside("during", history);
	assert.match(during.text, /CC-ONLY AFTER READ/, "a side request while the yield runs copies the finished round");
	assert.ok(during.text.includes(savedInJson));
	assert.doesNotMatch(during.text, /toolu_aside_yield/, "not the yield that has only started");

	write(record("y5", "y4", called("toolu_aside_yield")), record("y6", "y5", result("toolu_aside_yield", "Operation aborted")));
	controller.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
	await new Promise(setImmediate);
	history.push(toolResult("toolu_aside_yield", "SUBMITTED"));
	const after = await aside("after", history);
	assert.match(after.text, /CC-ONLY AFTER READ[\s\S]*"uuid":"y5"[\s\S]*SUBMITTED/, "one after it copies Claude Code's record of the yield, answered by OMP");
	assert.doesNotMatch(after.text, /call-started|Operation aborted/);

	// The conversation goes on under a new ID while both copies are still in use.
	messages = [success("next answer")];
	history.push(user("and now?", 4));
	history.push(await send(history));
	await new Promise(setImmediate);
	const second = queries.at(-1).options.resume;
	assert.notEqual(second, first);
	assert.match(mirror(second), /call-started[\s\S]*CC-ONLY AFTER READ[\s\S]*"uuid":"y5"/, "the continued session keeps all of Claude Code's records");
	assert.ok(mirror(second).includes(savedInJson));
	assert.equal(existsSync(sessionPath(first, agentDir)), false, "the first session file is gone");
	await during.end();
	await after.end();
	assert.equal(readFileSync(saved, "utf8"), "FULL OUTPUT", "ending the copies leaves the output the continued session points to");
	messages = [success("compacted answer")];
	await send([...answeredHistory("summary"), user("continue", 9)]);
	await new Promise(setImmediate);
	assert.equal(existsSync(directory), false, "it goes once no records point there");
}
console.log("ok   a side request around a yield copies no started call, and ending it keeps the saved outputs of the moved session");

// Claude Code retries a refused request on another model: the user is warned, once per turn.
{
	const shown = [];
	const ui = { notify: (message, level) => shown.push([message, level]) };
	const fallback = (extra) => ({ type: "system", subtype: "model_refusal_fallback", trigger: "refusal", direction: "retry", scope: "session",
		original_model: "claude-fable-5-2", fallback_model: "claude-opus-5-5", api_refusal_category: "cyber", request_id: null,
		content: "REFUSED PROMPT TEXT", api_refusal_explanation: "REFUSED ANSWER TEXT", ...extra });
	const notice = (category = " (cyber)") =>
		[`Claude bridge: claude-fable-5-2 refused a request${category}. Claude Code retried it on claude-opus-5-5.`, "warning"];
	const answer = (...events) => [...(events.length ? events : [fallback()]), assistant("done"), success("done")];
	const host = async (name, { manager = SessionManager.create(agentDir, join(agentDir, `journal-refusal-${name}`)), identity } = {}) => {
		const binding = await bind();
		const { options } = await hostBinding(binding, manager, identity);
		// The tool resolves the Hide Secrets policy by the session manager it was started with.
		const askCtx = { ...askContext, sessionManager: manager, ui, ...(identity ? { agent: identity } : {}) };
		await startBinding(binding, { ...askCtx, model });
		const provider = providerFor(binding);
		/** One provider call; `shown` holds its warnings. */
		const send = async (batch, ctx = context, extra = {}) => {
			shown.length = 0;
			const result = await run(batch, ctx, { ...options, ...extra }, provider);
			assert.equal(result.stopReason, "stop", result.errorMessage);
		};
		const delegate = async (...events) => {
			shown.length = 0;
			messages = answer(...events);
			const result = await binding.extensions[0].tools.get("AskClaude").definition
				.execute("refusal", { prompt: "check", isolated: true }, undefined, undefined, askCtx);
			assert.equal(result.content[0].text, "done");
		};
		return { binding, options, provider, send, delegate };
	};

	const main = await host("main");
	await main.send(answer());
	assert.deepEqual(shown, [notice()], "a retried refusal is shown");
	await main.send(answer(fallback(), fallback()));
	assert.deepEqual(shown, [notice()], "once per turn, and again in the next one");
	await main.send(answer(fallback({ api_refusal_category: null })));
	assert.deepEqual(shown, [notice("")], "no category, no parentheses");
	await main.send(answer(fallback({ original_model: "claude-fable-5-2[1m]", fallback_model: "claude-opus-5-5[1m]", scope: undefined })));
	assert.deepEqual(shown, [notice()], "no Claude Code window suffix; an older Claude Code sends no scope");
	await main.send(answer(fallback({ scope: "local" })));
	assert.deepEqual(shown, [], "Claude Code's own side questions and subagents");
	for (const direction of ["revert", "sticky"]) {
		await main.send(answer(fallback({ direction })));
		assert.deepEqual(shown, [], `${direction} is not a retry`);
	}
	await main.send(answer({ type: "assistant", message: { content: [{ type: "fallback", from: { model: "claude-fable-5-2" }, to: { model: "claude-opus-5-5" } }] } }));
	assert.deepEqual(shown, [], "only Claude Code's model_refusal_fallback message warns");

	await main.send(answer(), summaryContext);
	assert.deepEqual(shown, [], "OMP service calls are silent");
	await main.send(answer(), context, { parentSessionId: main.options.sessionId, sessionId: `${main.options.sessionId}:side:conversation:btw:refusal:0` });
	assert.equal(queries.at(-1).options.maxTurns, undefined, "a side request is a provider query, not a one-shot");
	assert.deepEqual(shown, [], "/btw is silent");
	const capture = { role: "developer", attribution: "agent", timestamp: 1, content: [{ type: "text", text:
		"Automated capture turn — not a user reply; user has not responded to your previous turn.\n" +
		"Then stop. Do not run other tools, resume prior work, answer pending questions, or produce a continuation reply. Yield; wait for the user's next prompt." }] };
	await main.send(answer(), { ...context, messages: [capture] });
	assert.deepEqual(shown, [], "Auto-Learn captures are silent");

	await main.delegate(fallback(), fallback());
	assert.deepEqual(shown, [notice()], "AskClaude warns once");
	await main.delegate(fallback({ scope: "local" }));
	assert.deepEqual(shown, []);

	// The turn goes on past a tool call, in the same query or in one that replaces it.
	for (const [label, tools] of [["the same query", context.tools], ["a replacement query", [...context.tools, { ...context.tools[0], name: "extra" }]]]) {
		shown.length = 0;
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		let opened = 0;
		messages = async function* () {
			if (opened++) return yield* answer();
			yield fallback();
			yield toolRequest("toolu_refusal");
			await gate;
			yield* answer();
		};
		const call = await main.provider.streamSimple(model, context, main.options).result();
		assert.equal(call.stopReason, "toolUse", call.errorMessage);
		// A message the user sends while the tool runs is part of the same turn.
		const steer = label === "the same query" ? [] : [{ role: "user", content: "steer", timestamp: 2 }];
		const next = main.provider.streamSimple(model, { ...context, tools, messages: [...context.messages, call, toolResult("toolu_refusal", "read"), ...steer] }, main.options);
		release();
		assert.equal((await next.result()).stopReason, "stop");
		await new Promise(setImmediate);
		assert.equal(opened, label === "the same query" ? 1 : 2, label);
		assert.deepEqual(shown, [notice()], `once per turn across tool rounds in ${label}`);
	}

	// The output limit cuts a call off and ends the query; OMP's answer to the call continues the turn.
	const cutCall = responseFrames("cut", [callBlock("toolu_cut", { path: "big" }, "read")], "max_tokens");
	shown.length = 0;
	messages = [fallback(), ...cutCall];
	const cut = await main.provider.streamSimple(model, context, main.options).result();
	assert.equal(cut.stopReason, "length", cut.errorMessage);
	await new Promise(setImmediate);
	const answeredCut = [...context.messages, cut, toolResult("toolu_cut", "read")];
	messages = answer();
	const resumed = await main.provider.streamSimple(model, { ...context, messages: answeredCut }, main.options).result();
	assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
	assert.deepEqual(shown, [notice()], "once per turn across an output-limit cut");

	// Compaction during a tool round retires the waiting query before the results arrive.
	shown.length = 0;
	let started = queries.length;
	messages = async function* (closed) {
		if (queries.length > started + 1) return yield* answer();
		yield fallback();
		yield toolRequest("toolu_compacted");
		await closed;
	};
	const before = await main.provider.streamSimple(model, context, main.options).result();
	assert.equal(before.stopReason, "toolUse", before.errorMessage);
	for (const handler of main.binding.extensions[0].handlers.get("session_compact")) {
		await handler({ type: "session_compact", fromExtension: false }, main.askCtx);
	}
	const compacted = { role: "user", content: "summary", attribution: "agent", historyRewriteAt: 2, timestamp: 3 };
	const after = await main.provider.streamSimple(model, { ...context, messages: [compacted, before, toolResult("toolu_compacted", "read")] }, main.options).result();
	assert.equal(after.stopReason, "stop", after.errorMessage);
	assert.equal(queries.length, started + 2, "compaction replaced the query");
	assert.deepEqual(shown, [notice()], "once per turn across a compaction");

	// Aborted while a tool ran: the next prompt can replace the query before it has closed.
	shown.length = 0;
	started = queries.length;
	messages = async function* (closed) {
		if (queries.length > started + 1) return yield* answer();
		yield fallback();
		yield toolRequest("toolu_aborted");
		await closed;
	};
	const stop = new AbortController();
	const interrupted = await main.provider.streamSimple(model, context, { ...main.options, signal: stop.signal }).result();
	assert.equal(interrupted.stopReason, "toolUse", interrupted.errorMessage);
	stop.abort();
	const afterAbort = await main.provider.streamSimple(model, { ...context, tools: [...context.tools, { ...context.tools[0], name: "extra" }],
		messages: [...context.messages, interrupted, toolResult("toolu_aborted", "read"), { role: "user", content: "next", timestamp: 2 }] }, main.options).result();
	assert.equal(afterAbort.stopReason, "stop", afterAbort.errorMessage);
	assert.deepEqual(shown, [notice(), notice()], "a prompt after an abort is a new turn, also when it replaces the query");

	// Without a saved transcript one query serves several turns.
	const unsaved = await host("unsaved", { manager: SessionManager.inMemory(agentDir) });
	const unstarted = queries.length;
	shown.length = 0;
	messages = async function* (closed, input) {
		yield* answer();
		await input.next();
		yield* answer();
		await closed;
	};
	const first = await unsaved.provider.streamSimple(model, context, unsaved.options).result();
	const second = await unsaved.provider.streamSimple(model, { ...context, messages: [...context.messages, first, { role: "user", content: "next", timestamp: 2 }] }, unsaved.options).result();
	assert.equal(second.stopReason, "stop", second.errorMessage);
	assert.equal(queries.length, unstarted + 1, "the follow-up reused the query");
	assert.deepEqual(shown, [notice(), notice()], "each turn of a reused query is warned");

	// OMP gives up after capped calls; the next prompt arrives together with the unanswered result.
	const gaveUp = await host("gave-up", { manager: SessionManager.inMemory(agentDir) });
	started = queries.length;
	shown.length = 0;
	messages = async function* (_, input) {
		const child = queries.at(-1);
		yield fallback();
		yield* cutCall;
		await child.interrupted.promise;
		yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic]"], stop_reason: "max_tokens", usage: { input_tokens: 5, output_tokens: 32 } };
		await input.next();
		yield* answer();
	};
	const capped = await gaveUp.provider.streamSimple(model, context, gaveUp.options).result();
	assert.equal(capped.stopReason, "length", capped.errorMessage);
	const prompted = await gaveUp.provider.streamSimple(model, { ...context, messages: [...context.messages, capped, toolResult("toolu_cut", "read"), { role: "user", content: "next", timestamp: 2 }] }, gaveUp.options).result();
	assert.equal(prompted.stopReason, "stop", prompted.errorMessage);
	assert.equal(queries.length, started + 1, "the follow-up reused the query");
	assert.deepEqual(shown, [notice(), notice()], "a new prompt is a new turn, also with a capped call's result");

	const sub = await host("sub", { identity: { kind: "sub", id: "Reviewer", name: "reviewer", depth: 1, parentId: "Main" } });
	await sub.send(answer());
	assert.deepEqual(shown, [], "OMP subagents have no interface");
	await sub.delegate();
	assert.deepEqual(shown, []);

	assert.doesNotMatch(readFileSync(debugPath, "utf8"), /REFUSED (PROMPT|ANSWER) TEXT/, "the refusal's text stays out of the log");
}
console.log("ok   a retried refusal is shown once per turn, and not for local, service, side, capture or subagent calls");

auth.close();
