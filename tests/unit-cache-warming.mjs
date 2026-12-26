import test from "node:test";
import assert from "node:assert/strict";

import { idleWarmWorthIt, subscriptionWarmingAction, toolWaitWarmWorthIt, warmDelayMs } from "../src/cache-warming.ts";

// A real 89K-token conversation lost its cache over an idle gap: expected
// savings of about $0.046 were just under OMP's floor.
const idle = { warmCost: 0.0178, missCost: 0.4267, continuationProbability: 0.15, action: "stop" };

test("on a Claude plan, a refresh worth more than it costs is sent despite OMP's dollar floor", () => {
	assert.equal(subscriptionWarmingAction(idle, true), "warm");
});

test("on an API key, OMP's own decision stands", () => {
	assert.equal(subscriptionWarmingAction(idle, false), undefined);
});

test("a refresh that costs at least as much as it is expected to save stays stopped", () => {
	assert.equal(subscriptionWarmingAction({ ...idle, warmCost: 0.07 }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, continuationProbability: 0.01 }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, missCost: 2, warmCost: 1, continuationProbability: 0.5 }, true), undefined);
});

test("OMP's 'warm' and 'compact' stand, and missing economics are left alone", () => {
	assert.equal(subscriptionWarmingAction({ ...idle, action: "warm" }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, action: "compact" }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, missCost: 0, warmCost: 0 }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, missCost: Number.NaN }, true), undefined);
});

// The bridge's own idle refreshes (OMP 19.5+) reuse OMP's economics: an idle
// request arrives in time with p=0.15; a refresh costs the cache read plus its output.
const opus = { output: 25, cacheRead: 0.5, cacheWrite: 6.25 };

test("idle refreshes fire 90% into the cache lifetime, keeping ten seconds of margin", () => {
	assert.equal(warmDelayMs(300_000), 270_000);
	assert.equal(warmDelayMs(3_600_000), 3_240_000);
	assert.equal(warmDelayMs(60_000), 50_000);
	assert.equal(warmDelayMs(10_000), undefined);
});

test("the lifetime counts from the request, so a long reply brings the refresh forward", () => {
	assert.equal(warmDelayMs(300_000, 60_000), 210_000);
	assert.equal(warmDelayMs(300_000, 280_000), 1, "still alive: refresh at once");
	assert.equal(warmDelayMs(300_000, 291_000), undefined, "too close to expiry to land in time");
	assert.equal(warmDelayMs(300_000, 400_000), undefined, "already expired");
});

test("a Claude plan refreshes whenever the expected saving exceeds the refresh cost", () => {
	// 100K tokens: 0.15 * (0.625 - 0.05) = $0.086 against 0.05 + a few output tokens.
	assert.equal(idleWarmWorthIt({ promptTokens: 100_000, cost: opus, refreshOutputTokens: 3 }, true), true);
	// OMP's $0.05 floor stops the same refresh off-plan.
	assert.equal(idleWarmWorthIt({ promptTokens: 100_000, cost: opus, refreshOutputTokens: 3 }, false), false);
	assert.equal(idleWarmWorthIt({ promptTokens: 1_000_000, cost: opus, refreshOutputTokens: 3 }, false), true);
});

test("before a refresh was observed, its output is priced at OMP's pessimistic prior", () => {
	// 512 output tokens add $0.0128, so break-even moves from ~200 to ~35K prompt tokens.
	assert.equal(idleWarmWorthIt({ promptTokens: 30_000, cost: opus }, true), false);
	assert.equal(idleWarmWorthIt({ promptTokens: 30_000, cost: opus, refreshOutputTokens: 3 }, true), true);
	assert.equal(idleWarmWorthIt({ promptTokens: 40_000, cost: opus }, true), true);
});

test("no prompt, no prices, or nothing to lose never refreshes", () => {
	assert.equal(idleWarmWorthIt({ promptTokens: 0, cost: opus }, true), false);
	assert.equal(idleWarmWorthIt({ promptTokens: 100_000, cost: { output: 0, cacheRead: 0, cacheWrite: 0 } }, true), false);
	assert.equal(idleWarmWorthIt({ promptTokens: 100_000, cost: { ...opus, cacheWrite: 0.5 } }, true), false);
	assert.equal(idleWarmWorthIt({ promptTokens: Number.NaN, cost: opus }, true), false);
});

// While a tool runs, the next request is certain to come: OMP's streaming rule
// refreshes until the refreshes have cost as much as losing the cache would.
test("a tool wait refreshes until the spend reaches the cost of the miss", () => {
	// 100K tokens: a refresh reads $0.05, a miss costs $0.575 more than a hit.
	const economics = { promptTokens: 100_000, cost: opus, refreshOutputTokens: 0 };
	assert.equal(toolWaitWarmWorthIt(economics, 0, true), true);
	assert.equal(toolWaitWarmWorthIt(economics, 0.5, true), true);
	assert.equal(toolWaitWarmWorthIt(economics, 0.55, true), false);
	assert.equal(toolWaitWarmWorthIt(economics, 0.5, false), true);
});

test("off a Claude plan, a tool wait keeps OMP's dollar floor", () => {
	const small = { promptTokens: 8_000, cost: opus, refreshOutputTokens: 0 };
	assert.equal(toolWaitWarmWorthIt(small, 0, true), true);
	assert.equal(toolWaitWarmWorthIt(small, 0, false), false);
});

test("a tool wait with no prompt, no prices or nothing to lose never refreshes", () => {
	assert.equal(toolWaitWarmWorthIt({ promptTokens: 0, cost: opus }, 0, true), false);
	assert.equal(toolWaitWarmWorthIt({ promptTokens: 100_000, cost: { output: 0, cacheRead: 0, cacheWrite: 0 } }, 0, true), false);
	assert.equal(toolWaitWarmWorthIt({ promptTokens: 100_000, cost: { ...opus, cacheWrite: 0.5 } }, 0, true), false);
});
