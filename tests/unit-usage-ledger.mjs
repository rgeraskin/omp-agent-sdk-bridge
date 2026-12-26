import test from "node:test";
import assert from "node:assert/strict";
import { refreshKeptEntry, QueryMeter, detectMiss, formatReport, parseLedger, summarizeLedger } from "../src/usage-ledger.ts";

const FP = { system: "s1", tools: "t1", thinking: "k1" };
const prev = (over = {}) => ({ endedAt: 1_000_000, prompt: 100_000, model: "claude-opus-5-5", fingerprint: FP, ...over });
const call = (over = {}) => ({
	startedAt: 1_000_000 + 60_000,
	model: "claude-opus-5-5",
	tokens: { input: 2, cacheRead: 25_000, cacheWrite: 80_000, output: 300 },
	fingerprint: FP,
	sync: "reuse",
	...over,
});

test("a request inside the cache lifetime that re-writes the cached prefix is a miss", () => {
	const miss = detectMiss(prev(), call(), 300);
	assert.equal(miss.lost, 75_000);
	assert.equal(miss.expected, false);
	assert.match(miss.cause, /unexplained/);
});

test("a request that reads the previous prefix is not a miss", () => {
	assert.equal(detectMiss(prev(), call({ tokens: { input: 2, cacheRead: 100_000, cacheWrite: 3_000, output: 10 } }), 300), undefined);
});

test("after the cache lifetime has passed, a re-write is not counted as a miss", () => {
	assert.equal(detectMiss(prev(), call({ startedAt: 1_000_000 + 301_000 }), 300), undefined);
	assert.ok(detectMiss(prev(), call({ startedAt: 1_000_000 + 301_000 }), 3600), "a 1h lifetime still covers it");
});

test("a different model has its own cache, so its first request is not a miss", () => {
	assert.equal(detectMiss(prev({ model: "claude-haiku-5-5" }), call(), 300), undefined);
});

test("small shortfalls are noise, not misses", () => {
	assert.equal(detectMiss(prev({ prompt: 2_000 }), call({ tokens: { input: 2, cacheRead: 0, cacheWrite: 2_000, output: 1 } }), 300), undefined);
});

test("a shorter history only counts what both requests share", () => {
	// Compaction halved the prompt: what the new request could have read is its own size.
	const miss = detectMiss(prev(), call({ tokens: { input: 2, cacheRead: 25_000, cacheWrite: 25_000, output: 1 } }), 300);
	assert.equal(miss.lost, 25_002);
});

test("causes: a history rewrite is expected, and changed inputs are named before a rebuild", () => {
	const rewritten = detectMiss(prev(), call({ historyRewritten: "OMP rewrote the history (compaction or /tree)", sync: "rebuild" }), 300);
	assert.equal(rewritten.expected, true);
	assert.match(rewritten.cause, /compaction/);
	assert.match(detectMiss(prev(), call({ fingerprint: { ...FP, tools: "t2", system: "s2" } }), 300).cause, /tool list/);
	assert.match(detectMiss(prev(), call({ fingerprint: { ...FP, system: "s2" }, sync: "rebuild" }), 300).cause, /system prompt/);
	assert.match(detectMiss(prev(), call({ fingerprint: { ...FP, thinking: "k2" } }), 300).cause, /thinking/);
	assert.match(detectMiss(prev(), call({ sync: "rebuild" }), 300).cause, /rebuilt/);
});

test("a partial first-resume hit gets a diagnostic without silencing other cache misses", () => {
	const firstTurn = prev({ prompt: 25_701, sync: "clean-start" });
	const tokens = { input: 2, cacheRead: 16_558, cacheWrite: 9_223, output: 5 };
	const nextTurn = call({ tokens });
	const miss = detectMiss(firstTurn, nextTurn, 3600);
	assert.equal(miss.expected, false);
	assert.match(miss.cause, /first resume after a single request/);
	for (const sync of ["in-query", "reuse"]) {
		assert.match(detectMiss({ ...firstTurn, sync }, nextTurn, 3600).cause, /unexplained/);
	}
	assert.match(detectMiss(firstTurn, call({ tokens: { ...tokens, cacheRead: 0, cacheWrite: 25_781 } }), 3600).cause, /unexplained/);
});

test("a request sent before a large cache write was readable is named as such, not unexplained", () => {
	// The rebuilt-session shape: 114K written, a quick tool call, the next request 2.8s later.
	const bigWrite = prev({ startedAt: 1_000_000, endedAt: 1_001_500, prompt: 144_700, cacheWrite: 114_428 });
	const tooSoon = call({ startedAt: 1_002_800, tokens: { input: 2, cacheRead: 30_266, cacheWrite: 114_456, output: 241 } });
	const miss = detectMiss(bigWrite, tooSoon, 3600);
	assert.equal(miss.expected, false);
	assert.match(miss.cause, /2\.8s after a 114K cache write, before it was readable/);
	// Once the settle time has passed, or after a small write, timing doesn't explain a miss.
	assert.match(detectMiss(bigWrite, { ...tooSoon, startedAt: 1_006_000 }, 3600).cause, /unexplained/);
	assert.match(detectMiss({ ...bigWrite, cacheWrite: 40_000 }, tooSoon, 3600).cause, /unexplained/);
});

const start = (usage) => ({ type: "message_start", message: { usage } });
const delta = (usage) => ({ type: "message_delta", usage });
const stop = { type: "message_stop" };

test("the meter reports each request with its final output count, in order", () => {
	const calls = [];
	const meter = new QueryMeter((index, _startedAt, tokens, aborted) => calls.push({ index, tokens, aborted }));
	meter.event(start({ input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 3000, output_tokens: 1 }));
	meter.event(delta({ output_tokens: 54 }));
	meter.event(stop);
	meter.event(start({ input_tokens: 2, cache_read_input_tokens: 3000, cache_creation_input_tokens: 85, output_tokens: 1 }));
	meter.event(delta({ output_tokens: 3 }));
	meter.event(stop);
	meter.close();
	assert.deepEqual(calls.map((c) => [c.index, c.tokens.cacheWrite, c.tokens.output, c.aborted]), [[0, 3000, 54, false], [1, 85, 3, false]]);
	assert.equal(meter.result({ input_tokens: 4, cache_read_input_tokens: 3000, cache_creation_input_tokens: 3085, output_tokens: 57 }), undefined);
});

test("a request cut off before message_stop is still reported, as aborted", () => {
	const calls = [];
	const meter = new QueryMeter((_i, _s, tokens, aborted) => calls.push({ tokens, aborted }));
	meter.event(start({ input_tokens: 2, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0, output_tokens: 1 }));
	meter.close();
	meter.close();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].aborted, true);
	assert.equal(calls[0].tokens.cacheRead, 50_000);
});

test("comparisons reset per SDK result and distinguish a result-only turn from a stream difference", () => {
	const meter = new QueryMeter(() => {});
	const streamed = { input_tokens: 2, cache_read_input_tokens: 2987, cache_creation_input_tokens: 85, output_tokens: 3 };
	for (let turn = 0; turn < 2; turn++) {
		meter.event(start(streamed));
		meter.event(stop);
		const extra = meter.result({ ...streamed, input_tokens: 4002, output_tokens: 503 });
		assert.deepEqual(extra, { kind: "unattributed", tokens: { input: 4000, cacheRead: 0, cacheWrite: 0, output: 500 } });
	}
	assert.deepEqual(meter.result(streamed), {
		kind: "turn-summary", tokens: { input: 2, cacheRead: 2987, cacheWrite: 85, output: 3 },
	});
});

test("the summary counts only conversation requests in the hit rate and splits expected misses", () => {
	const s = summarizeLedger([
		{ ts: 1, kind: "turn", model: "m", input: 0, cacheRead: 90, cacheWrite: 10, output: 5 },
		{ ts: 2, kind: "warm", model: "m", input: 0, cacheRead: 1000, cacheWrite: 0, output: 1 },
		{ ts: 3, kind: "turn", model: "m", input: 0, cacheRead: 0, cacheWrite: 100, output: 5, miss: { lost: 90, cause: "x", expected: false } },
		{ ts: 4, kind: "turn", model: "m", input: 0, cacheRead: 0, cacheWrite: 100, output: 5, miss: { lost: 70, cause: "y", expected: true } },
		{ ts: 5, kind: "askclaude", model: "m", input: 20, cacheRead: 200, cacheWrite: 0, output: 5 },
		{ ts: 6, kind: "unattributed", model: "m", input: 70, cacheRead: 0, cacheWrite: 0, output: 0 },
	]);
	assert.equal(s.hitRate, 90 / 300);
	const report = formatReport(s, 24, "fixture.jsonl").join("\n");
	assert.match(report, /cache refresh\s+1 req\b/);
	assert.match(report, /AskClaude\s+1 turn\b/);
	assert.match(report, /stream difference\s+1 diff\b/);
	assert.equal(s.misses.length, 1);
	assert.equal(s.expectedMisses.length, 1);
	assert.equal(s.lostTokens, 90);
});

test("the ledger keeps generation order, filters by time, and skips torn lines", () => {
	const generations = [
		'{"ts":10,"kind":"turn"}\n{"ts":20,"kind":"one-shot"}\n{"ts": 30, "kind": "tu',
		'{"ts":40,"kind":"warm"}\n',
	];
	assert.deepEqual(parseLedger(generations, 15).map((e) => e.kind), ["one-shot", "warm"]);
});

test("malformed ledger entries, prototype/unknown kinds, and missing token fields never crash or poison totals with NaN", () => {
	const entries = parseLedger([
		'{"ts":100,"kind":"toString"}\n' +
		'{"ts":100,"kind":"future-kind","input":10,"cacheRead":20,"cacheWrite":0,"output":5}\n' +
		'{"ts":100,"kind":"turn"}\n' +
		'{"ts":100,"kind":"turn","input":10,"cacheRead":90,"cacheWrite":0,"output":5,"miss":true}\n' +
		'null\n[]\n{"ts":"bad","kind":"turn"}\n',
	], 50);
	assert.deepEqual(entries.map((e) => e.kind), ["future-kind", "turn", "turn"]);
	const s = summarizeLedger(entries);
	assert.equal(s.byKind.turn.input, 10);
	assert.equal(s.byKind.turn.cacheRead, 90);
	assert.equal(s.hitRate, 0.9);
	assert.equal(s.misses.length, 0);
	const report = formatReport(s, 24, "fixture.jsonl").join("\n");
	assert.match(report, /future-kind\s+1 turn/);
	assert.doesNotMatch(report, /NaN/);
});

test("a refresh keeps the entry alive when it read the prompt, whatever it wrote after it", () => {
	const kept = (cacheRead, cacheWrite) => refreshKeptEntry(prev(), { cacheRead, cacheWrite });
	assert.equal(kept(100_000, 0), true);
	assert.equal(kept(99_900, 300), true, "the first fork of a tool wait writes its own prompt");
	assert.equal(kept(99_998, 3_200), true, "and the reply with the tool call, which can be long");
	assert.equal(kept(50_000, 0), false, "part of the prompt was not read");
	assert.equal(kept(90_000, 12_000), false, "a partial hit wrote the rest again");
	assert.equal(kept(0, 100_000), false);
});
