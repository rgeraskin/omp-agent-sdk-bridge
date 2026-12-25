import test from "node:test";
import assert from "node:assert/strict";

import { claudeModelId, ResponseAttempts } from "../src/served-model.ts";
import { QueryMeter } from "../src/usage-ledger.ts";
import { ReplyUsage } from "../src/usage.ts";

// $ per million tokens, chosen so every bucket and model gives a different figure.
const PRICES = {
	requested: { input: 10, output: 100, cacheRead: 1, cacheWrite: 20 },
	"claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6 },
	"claude-sonnet-5-6": { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 3 },
};
const modelFor = (served) => ({ cost: PRICES[served ?? "requested"] });
function price({ cost }, usage) {
	usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	for (const key of ["input", "output", "cacheRead", "cacheWrite"]) usage.cost.total += usage.cost[key] = usage[key] * cost[key];
}

const REQUESTED = "claude-fable-5";
const FALLBACK = "claude-opus-4-8";
const report = (input_tokens, output_tokens, extra = {}) => ({ input_tokens, output_tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...extra });
const attempt = (type, model, input, output, extra) => ({ type, model, ...report(input, output, extra) });
const start = (model, usage = report(412, 1), id = "msg") => ({ type: "message_start", message: { id, model, usage } });
const handover = (from, to, category) => ({ type: "content_block_start", content_block: { type: "fallback", from: { model: from }, to: { model: to }, trigger: { type: "refusal", category } } });
const delta = (usage, stop_reason = "end_turn", stop_details = null) => ({ type: "message_delta", delta: { stop_reason, stop_details }, usage });
const stop = { type: "message_stop" };

function reply(events, requested = REQUESTED) {
	const usage = new ReplyUsage(requested);
	for (const event of events) {
		if (event.type === "system") usage.retrying(event);
		else usage.observe({ type: "stream_event", event }, modelFor, price);
	}
	return usage;
}
function ledger(events, requested = REQUESTED) {
	const calls = [];
	const meter = new QueryMeter((_i, _at, tokens, _aborted, serving) => calls.push({ tokens, ...serving }), undefined, requested);
	for (const event of events) meter.event(event);
	return { calls, meter };
}

// The response documented under "How usage is counted" for server-side fallback.
const documented = (category) => [
	start(FALLBACK),
	handover(REQUESTED, FALLBACK, category),
	delta(report(412, 264, { iterations: [attempt("message", REQUESTED, 535, 0), attempt("fallback_message", FALLBACK, 412, 264)] })),
	stop,
];
const ANSWER = 412 * 5 + 264 * 25;

test("reported model ids lose their window and date, and other names are ignored", () => {
	assert.equal(claudeModelId("claude-opus-5-6[1m]"), "claude-opus-5-6");
	assert.equal(claudeModelId("claude-haiku-4-5-20251001"), "claude-haiku-4-5");
	for (const id of [undefined, null, 5, "", "<synthetic>", "numbat-v6"]) assert.equal(claudeModelId(id), undefined);
	for (const [requested, reported] of [["claude-haiku-4-5", "claude-haiku-4-5-20251001"], ["claude-opus-4-6-1m", "claude-opus-4-6[1m]"], ["claude-opus-5-6[1m]", "claude-opus-5-6"]]) {
		const attempts = new ResponseAttempts(requested);
		attempts.event(start(reported));
		assert.equal(attempts.model, undefined, `${reported} is ${requested}`);
	}
});

test("a refusal before any output is charged only in the billed categories", () => {
	for (const category of ["cyber", "cryptanalysis", "general_harms", null, undefined, "new_category"]) {
		const usage = reply(documented(category));
		assert.equal(usage.total.cost.total, ANSWER, String(category));
		assert.equal(usage.servedModel, FALLBACK);
		assert.deepEqual([...usage.byModel().keys()], [FALLBACK]);
		assert.deepEqual(ledger(documented(category)).calls.map(({ model, declined }) => [model, declined]), [[FALLBACK, []]]);
	}
	for (const category of ["bio", "frontier_llm", "reasoning_extraction"]) {
		const usage = reply(documented(category));
		assert.equal(usage.total.cost.total, ANSWER + 535 * 10, category);
		assert.equal(usage.total.input, 412, "tokens describe the returned attempt");
		assert.deepEqual([...usage.byModel()].map(([model, tokens]) => [model, tokens.input, tokens.output]), [[FALLBACK, 412, 264], [undefined, 535, 0]]);
		assert.deepEqual(ledger(documented(category)).calls[0].declined, [{ model: undefined, tokens: { input: 535, cacheRead: 0, cacheWrite: 0, output: 0 } }]);
	}
});

test("a refusal partway through is billed in any category, and the handover names the model", () => {
	const events = [
		start(REQUESTED, report(500, 1)),
		handover(REQUESTED, FALLBACK, "cyber"),
		delta(report(540, 30, { iterations: [attempt("message", REQUESTED, 500, 40), attempt("fallback_message", FALLBACK, 540, 30)] })),
		stop,
	];
	const usage = reply(events);
	assert.equal(usage.servedModel, FALLBACK);
	assert.equal(usage.total.cost.total, 540 * 5 + 30 * 25 + 500 * 10 + 40 * 100);
	assert.equal(ledger(events).calls[0].declined.length, 1);
	const withoutEntries = reply([start(REQUESTED), handover(REQUESTED, FALLBACK, "cyber"), delta(report(412, 30)), stop]);
	assert.equal(withoutEntries.total.cost.total, 412 * 5 + 30 * 25, "the handover alone still prices the answer");
	const cutOff = reply([start(REQUESTED, report(500, 1)), handover(REQUESTED, FALLBACK, "cyber")]);
	assert.equal(cutOff.total.cost.total, 500 * 10 + 100, "tokens reported before the handover belong to the first model");
});

test("sticky routing has no handover and no charge for the skipped model", () => {
	const events = [start(FALLBACK), delta(report(412, 264, { iterations: [attempt("fallback_message", FALLBACK, 412, 264)] })), stop];
	assert.equal(reply(events).total.cost.total, ANSWER);
	assert.deepEqual(ledger(events).calls.map(({ model, declined }) => [model, declined]), [[FALLBACK, []]]);
});

test("each model in a chain is judged by its own handover", () => {
	const third = "claude-sonnet-5-6";
	const usage = reply([
		start(third), handover(REQUESTED, FALLBACK, "cyber"), handover(FALLBACK, third, "bio"),
		delta(report(100, 10, { iterations: [attempt("message", REQUESTED, 300, 0), attempt("message", FALLBACK, 200, 0), attempt("fallback_message", third, 100, 10)] })),
	]);
	assert.equal(usage.servedModel, third);
	assert.equal(usage.total.cost.total, 100 * 2 + 10 * 8 + 200 * 5, "only the second refusal is billed");
});

test("a returned refusal follows the same rule", () => {
	const refused = (category, output = 0) => reply([start(REQUESTED, report(20_000, 0)), delta(report(20_000, output), "refusal", { type: "refusal", category })]);
	assert.equal(refused("cyber").total.cost.total, 0);
	assert.equal(refused("cyber").total.input, 20_000, "its tokens are still reported");
	assert.equal(refused("bio").total.cost.total, 200_000);
	assert.equal(refused("cyber", 3).total.cost.total, 200_300);
	const retried = reply([
		start(REQUESTED, report(20_000, 0), "a"), delta(report(20_000, 0), "refusal", { type: "refusal", category: "cyber" }), stop,
		start(FALLBACK, report(20_000, 1), "b"), delta(report(20_000, 1000)), stop,
	]);
	assert.equal(retried.total.cost.total, 20_000 * 5 + 1000 * 25, "Anthropic's worked example, unbilled");
});

// Recorded from Claude Code 2.1.358. It asks the refusing model twice, then another one.
// Only the first refusal keeps its category in the stream. The second comes as a system message
// before its message_delta, which repeats message_start's output count when nothing was written.
const TEXT = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
const refusalNotice = (api_refusal_category, extra = {}) => ({ type: "system", subtype: "model_refusal_fallback", trigger: "refusal", direction: "retry", scope: "session", original_model: REQUESTED, fallback_model: FALLBACK, api_refusal_category, ...extra });
const clientRetry = ([first, second], { startOutput = 1, output = 0, notice = refusalNotice(second) } = {}) => [
	start(REQUESTED, report(100, startOutput), "a"), ...(output ? [TEXT] : []),
	delta(report(100, output), "refusal", { type: "refusal", category: first }), stop,
	start(REQUESTED, report(100, startOutput), "b"), ...(output ? [TEXT] : []), notice,
	delta(report(100, output || startOutput, { iterations: [] }), "refusal"), stop,
	start(FALLBACK, report(100, 1), "c"), TEXT, delta(report(100, 10)), stop,
];
const RETRIED = 100 * 5 + 10 * 25;

test("a client-side retry charges each refused request by its own category", () => {
	for (const startOutput of [0, 1]) {
		for (const [categories, billed] of [[["cyber", "cyber"], 0], [["bio", "bio"], 2], [["bio", "cyber"], 1], [["cyber", "bio"], 1], [["cyber", null], 0]]) {
			const usage = reply(clientRetry(categories, { startOutput }));
			assert.equal(usage.total.cost.total, RETRIED + billed * 100 * 10, `${categories} after message_start reported ${startOutput}`);
			assert.equal(usage.servedModel, FALLBACK);
			assert.deepEqual([...usage.byModel()].map(([model, tokens]) => [model, tokens.input, tokens.output]), [[undefined, 200, 0], [FALLBACK, 100, 10]]);
		}
	}
});

test("a client-side retry charges refused output in any category, even one token", () => {
	for (const output of [1, 5]) {
		assert.equal(reply(clientRetry(["cyber", "cyber"], { output })).total.cost.total, RETRIED + 2 * (100 * 10 + output * 100));
		assert.deepEqual(ledger(clientRetry(["cyber", "cyber"], { output })).calls.map(({ tokens }) => tokens.output), [output, output, 10]);
	}
});

test("a refused request's placeholder output stays out of the ledger", () => {
	assert.deepEqual(ledger(clientRetry(["cyber", "cyber"])).calls.map(({ model, tokens }) => [model, tokens.input, tokens.output]), [[undefined, 100, 0], [undefined, 100, 0], [FALLBACK, 100, 10]]);
});

test("only the notice of this conversation's own retry supplies a category", () => {
	for (const extra of [{ scope: "local" }, { direction: "sticky" }, { direction: "revert" }]) {
		assert.equal(reply(clientRetry(["cyber"], { notice: refusalNotice("bio", extra) })).total.cost.total, RETRIED, JSON.stringify(extra));
	}
	const olderCli = refusalNotice("bio", { scope: undefined });
	assert.equal(reply(clientRetry(["cyber"], { notice: olderCli })).total.cost.total, RETRIED + 1000, "a missing scope means the session");
	const named = [start(REQUESTED, report(100, 0)), refusalNotice("bio"), delta(report(100, 0), "refusal", { type: "refusal", category: null })];
	assert.equal(reply(named).total.cost.total, 0, "the response's own details win");
	const answered = [start(REQUESTED, report(100, 1)), refusalNotice("cyber"), TEXT, delta(report(100, 10))];
	assert.equal(reply(answered).total.cost.total, 100 * 10 + 10 * 100, "an answer is always charged");
});

test("a retried refusal by a fallback model is priced by that model and by the last notice", () => {
	// Recorded: the notice names the selected model, although the fallback model wrote this refusal.
	const refused = (...notices) => [
		start(FALLBACK, report(90, 1), "a"), ...notices,
		delta(report(90, 0, { iterations: [attempt("message", REQUESTED, 100, 0), attempt("fallback_message", FALLBACK, 90, 0)] }), "refusal"), stop,
		start("claude-sonnet-5-6", report(100, 1), "b"), TEXT, delta(report(100, 10)), stop,
	];
	const answer = 100 * 2 + 10 * 8;
	assert.equal(reply(refused(refusalNotice("bio"))).total.cost.total, answer + 90 * 5);
	assert.equal(reply(refused(refusalNotice("bio"), refusalNotice("cyber"))).total.cost.total, answer);
});

test("responses in a tool loop keep their own model, including a return to the requested one", () => {
	const events = [
		start(REQUESTED, report(10, 1), "a"), delta(report(10, 2), "tool_use"), stop,
		start(FALLBACK, report(20, 1), "b"), delta(report(20, 3), "tool_use"), stop,
		start(REQUESTED, report(30, 1), "c"), delta(report(30, 4)), stop,
	];
	const usage = reply(events);
	assert.equal(usage.servedModel, undefined);
	assert.equal(usage.total.cost.total, 10 * 10 + 2 * 100 + 20 * 5 + 3 * 25 + 30 * 10 + 4 * 100);
	assert.deepEqual([...usage.byModel()].map(([model, tokens]) => [model, tokens.input, tokens.output]), [[undefined, 40, 6], [FALLBACK, 20, 3]]);
	assert.deepEqual(ledger(events).calls.map((call) => call.model), [undefined, FALLBACK, undefined]);
});

test("an unstreamed response split over several messages is priced once by its served model", () => {
	const usage = new ReplyUsage(REQUESTED);
	const final = report(412, 264, { iterations: [attempt("message", REQUESTED, 535, 0), attempt("fallback_message", FALLBACK, 412, 264)] });
	const { content_block } = handover(REQUESTED, FALLBACK, "bio");
	for (const block of [content_block, { type: "text", text: "answer" }]) {
		usage.observe({ type: "assistant", message: { id: "one", model: FALLBACK, content: [block], stop_reason: "end_turn", usage: final } }, modelFor, price);
	}
	assert.equal(usage.total.cost.total, ANSWER + 5350);
	assert.equal(usage.servedModel, FALLBACK);
});

test("a result that also counts refused attempts leaves no unexplained usage", () => {
	for (const category of ["cyber", "bio"]) {
		assert.equal(ledger(documented(category)).meter.result(report(412, 264)), undefined);
		assert.equal(ledger(documented(category)).meter.result(report(412 + 535, 264)), undefined);
	}
});
