import test from "node:test";
import assert from "node:assert/strict";
import { historyMatches, messageFingerprint, replyMatches } from "../src/history-fingerprint.ts";

const baseAssistant = {
	role: "assistant",
	provider: "claude-bridge",
	api: "claude-bridge",
	model: "claude-opus-5-5",
	stopReason: "toolUse",
	timestamp: 1000,
	content: [
		{ type: "thinking", thinking: "Inspecting processes.", thinkingSignature: "sig_1" },
		{ type: "text", text: "Checking now." },
		{ type: "redactedThinking", data: "opaque_1" },
		{ type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "echo hi", i: "Echo hi" } },
	],
};

test("messageFingerprint ignores non-outbound OMP block annotations (thinking duration, tool index/intent, text/image hints)", () => {
	const annotated = {
		...baseAssistant,
		content: [
			{ type: "thinking", thinking: "Inspecting processes.", thinkingSignature: "sig_1", duration: 6235, summary: ["s"], index: 0 },
			{ type: "text", text: "Checking now.", textSignature: "tsig", index: 1 },
			{ type: "redactedThinking", data: "opaque_1", duration: 12 },
			{ type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "echo hi", i: "Echo hi" }, index: 2, intent: "Echo hi" },
		],
	};
	const reTimed = {
		...baseAssistant,
		content: [
			{ type: "thinking", thinking: "Inspecting processes.", thinkingSignature: "sig_1", duration: 5 },
			...baseAssistant.content.slice(1),
		],
	};
	assert.equal(messageFingerprint(annotated), messageFingerprint(baseAssistant));
	assert.equal(messageFingerprint(reTimed), messageFingerprint(baseAssistant));

	const userBase = {
		role: "user",
		timestamp: 1,
		content: [
			{ type: "text", text: "Look at this" },
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
		],
	};
	const userAnnotated = {
		...userBase,
		content: [
			{ type: "text", text: "Look at this", textSignature: "sig" },
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png", detail: "original", url: "https://example.test/img" },
		],
	};
	assert.equal(messageFingerprint(userAnnotated), messageFingerprint(userBase));

	const resultBase = {
		role: "toolResult",
		toolCallId: "toolu_1",
		toolName: "bash",
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: "hi" }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
	};
	const resultAnnotated = {
		...resultBase,
		content: [
			{ type: "text", text: "hi", textSignature: "sig" },
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png", detail: "high" },
		],
	};
	assert.equal(messageFingerprint(resultAnnotated), messageFingerprint(resultBase));
});

test("messageFingerprint still detects real outbound changes across every block type", () => {
	const base = messageFingerprint(baseAssistant);
	const variants = [
		{ ...baseAssistant, content: [{ ...baseAssistant.content[0], thinking: "Changed." }, ...baseAssistant.content.slice(1)] },
		{ ...baseAssistant, content: [{ ...baseAssistant.content[0], thinkingSignature: "sig_2" }, ...baseAssistant.content.slice(1)] },
		{ ...baseAssistant, content: [baseAssistant.content[0], { type: "text", text: "Edited." }, baseAssistant.content[2], baseAssistant.content[3]] },
		{ ...baseAssistant, content: [baseAssistant.content[0], baseAssistant.content[1], { type: "redactedThinking", data: "opaque_2" }, baseAssistant.content[3]] },
		{ ...baseAssistant, content: [...baseAssistant.content.slice(0, 3), { ...baseAssistant.content[3], arguments: { command: "echo bye" } }] },
	];
	for (const variant of variants) {
		assert.notEqual(messageFingerprint(variant), base);
	}
});

test("messageFingerprint ignores object key order in tool arguments while keeping array order and rewrite detection", () => {
	const args = {
		path: "a", i: "Editing a", edits: [{ oldText: "old", newText: "new" }, { oldText: "new", newText: "final" }],
	};
	const call = (extra) => ({
		role: "assistant", content: [{ type: "toolCall", id: "t1", name: "edit", arguments: args, ...extra }],
	});
	const original = messageFingerprint(call());
	assert.equal(original, messageFingerprint(call({
		arguments: { edits: [{ newText: "new", oldText: "old" }, { newText: "final", oldText: "new" }], i: "Editing a", path: "a" },
	})));
	for (const change of [
		{ id: "t2" },
		{ name: "other" },
		{ arguments: { ...args, path: "b" } },
		{ arguments: { ...args, i: "Editing another file" } },
		{ arguments: { ...args, edits: [...args.edits].reverse() } },
		{ arguments: { ...args, edits: [{ ...args.edits[0], newText: "different" }, args.edits[1]] } },
	]) assert.notEqual(original, messageFingerprint(call(change)));
});

test("messageFingerprint detects replayable signed thinking and tool-result pairing changes", () => {
	const thinking = { type: "thinking", thinking: "Check the file.", thinkingSignature: "signed" };
	const assistant = (block, source = {}) => ({
		role: "assistant", provider: "claude-bridge", model: "claude-opus-5-5", ...source, content: [block, { type: "text", text: "I'll check." }],
	});
	const original = messageFingerprint(assistant(thinking));
	assert.equal(original, messageFingerprint(assistant(thinking, { provider: "claude-bridge", model: "claude-opus-5-5-1m" })));
	assert.notEqual(original, messageFingerprint(assistant({ ...thinking, thinking: "Check the directory." })));
	assert.notEqual(original, messageFingerprint(assistant({ ...thinking, thinkingSignature: "different" })));
	assert.notEqual(original, messageFingerprint(assistant(thinking, { provider: "other" })));
	assert.notEqual(original, messageFingerprint(assistant(thinking, { model: "claude-sonnet-5-5" })));

	const text = { type: "text", text: "File contents" };
	const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
	const result = { role: "toolResult", toolCallId: "t1", isError: false, content: [text, image] };
	const baseResult = messageFingerprint(result);
	assert.equal(baseResult, messageFingerprint({
		...result, details: { elapsed: 10 }, content: [text, { ...image, detail: "high" }],
	}));
	for (const change of [
		{ toolCallId: "t2" },
		{ isError: true },
		{ content: [{ ...text, text: "Different contents" }, image] },
		{ content: [text, { ...image, mimeType: "image/jpeg" }] },
		{ content: [text, { ...image, data: "bmV3" }] },
		{ content: [image, text] },
	]) assert.notEqual(baseResult, messageFingerprint({ ...result, ...change }));
});

test("replyMatches accepts a reply without its redacted thinking, but no change to the blocks that remain", () => {
	const [thinking, text, redacted, call] = baseAssistant.content;
	for (const content of [baseAssistant.content, [redacted, text, call], [redacted]]) {
		const reply = { ...baseAssistant, content };
		const rest = content.filter((block) => block !== redacted);
		const sent = messageFingerprint(reply);
		const matches = (change) => replyMatches(sent, messageFingerprint({ ...reply, ...change }));
		assert.ok(matches({}));
		assert.ok(matches({ content: rest }));
		for (const change of [
			{ content: [...rest, { type: "text", text: "Added." }] },
			{ content: [...rest, { ...thinking, thinkingSignature: "sig_2" }] },
			{ content: content.map((block) => block === redacted ? { ...redacted, data: "opaque_2" } : block) },
			{ content: [redacted, ...content] },
			{ model: "claude-sonnet-5-5" },
			{ provider: "other" },
			{ content: rest, shakeRewriteAt: 5 },
		]) assert.ok(!matches(change), JSON.stringify(change));
		// Only the reply just sent may lose the block. In recorded history that is an edit.
		assert.ok(!historyMatches([sent], [messageFingerprint({ ...reply, content: rest })], 1));
		assert.ok(!replyMatches(messageFingerprint({ ...reply, content: rest }), sent), "a block OMP never had is an edit");
	}
	const sent = messageFingerprint(baseAssistant);
	assert.ok(!replyMatches(sent, messageFingerprint({ ...baseAssistant, content: [text, call] })), "signed thinking still counts");
	assert.ok(!replyMatches(sent, messageFingerprint({ ...baseAssistant, content: [thinking, call, text] })), "so does order");
	assert.ok(!replyMatches(sent, messageFingerprint({ ...baseAssistant, content: [thinking, text, { ...call, arguments: {} }] })), "and tool input");
	assert.ok(!replyMatches(sent, undefined));
	assert.ok(!replyMatches(undefined, sent));
});
