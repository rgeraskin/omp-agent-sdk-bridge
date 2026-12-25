// Claude-plan usage is not billed in dollars per request. On idle decisions,
// drop OMP's dollar floor when the expected saving exceeds the refresh cost.
// Streaming spend stops, compaction, lifetime and idle limits still apply.
interface WarmingDecision {
	warmCost: number;
	missCost: number;
	continuationProbability: number;
	action: "warm" | "compact" | "stop";
}

export function subscriptionWarmingAction(event: WarmingDecision, onSubscription: boolean): "warm" | undefined {
	if (!onSubscription || event.action !== "stop") return undefined;
	const { warmCost, missCost, continuationProbability } = event;
	if (!Number.isFinite(warmCost) || !Number.isFinite(missCost) || !Number.isFinite(continuationProbability)) return undefined;
	if (missCost <= 0 || warmCost <= 0) return undefined;
	return continuationProbability * missCost > warmCost ? "warm" : undefined;
}

// OMP 19.5 limited its cache warmer to providers its catalog assigns a refresh
// method (Anthropic pre-warm, Bedrock replay); an extension provider cannot opt
// in. The bridge then schedules the idle refreshes OMP used to drive, with OMP's
// own constants and economics (session/cache-warmer.ts in OMP 19.4).

/** Chance a real request arrives before an idle entry expires (OMP's measured constant). */
export const IDLE_CONTINUATION_PROBABILITY = 0.15;
/** Warming stops this long after the conversation went idle or its tool call began. */
export const MAX_WARMING_AGE_MS = 30 * 60_000;
/** OMP sends a refresh only when it is expected to save at least this many dollars. */
export const MINIMUM_EXPECTED_SAVINGS = 0.05;
/** Billed output a refresh is priced at before one was observed (OMP's pessimistic prior). */
export const REPLAY_OUTPUT_PRIOR_TOKENS = 512;
const EXPIRY_MARGIN_MS = 10_000;

/**
 * Refresh at 90% of the lifetime, keeping at least ten seconds of margin; undefined when too short.
 * `ageMs` is the time since the last request that used the entry: its lifetime counts from there,
 * not from the end of the reply.
 */
export function warmDelayMs(ttlMs: number, ageMs = 0): number | undefined {
	if (ttlMs - ageMs <= EXPIRY_MARGIN_MS) return undefined;
	return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - EXPIRY_MARGIN_MS) - ageMs));
}

export interface WarmEconomics {
	/** Tokens the next request would read from (or write to) the cache. */
	promptTokens: number;
	/** Dollars per million tokens. */
	cost: { output: number; cacheRead: number; cacheWrite: number };
	/** Output a refresh is billed for: the last observed one, else the prior. */
	refreshOutputTokens?: number;
}

/** Price of a refresh, and what losing the cache would add to the next request; undefined when unknown. */
function refreshCosts({ promptTokens, cost, refreshOutputTokens }: WarmEconomics): { warmCost: number; missCost: number } | undefined {
	if (!(promptTokens > 0)) return undefined;
	const read = promptTokens * cost.cacheRead / 1e6;
	const write = promptTokens * cost.cacheWrite / 1e6;
	const warmCost = read + (refreshOutputTokens ?? REPLAY_OUTPUT_PRIOR_TOKENS) * cost.output / 1e6;
	const missCost = Math.max(0, write - read);
	if (!Number.isFinite(warmCost) || !Number.isFinite(missCost) || missCost <= 0 || warmCost <= 0) return undefined;
	return { warmCost, missCost };
}

/**
 * Whether an idle refresh is worth sending. On a verified Claude plan the
 * break-even rule applies (as {@link subscriptionWarmingAction}); otherwise
 * OMP's rule with its dollar floor.
 */
export function idleWarmWorthIt(economics: WarmEconomics, breakEven: boolean): boolean {
	const costs = refreshCosts(economics);
	if (!costs) return false;
	const expected = IDLE_CONTINUATION_PROBABILITY * costs.missCost;
	return breakEven ? expected > costs.warmCost : expected - costs.warmCost >= MINIMUM_EXPECTED_SAVINGS;
}

/**
 * Whether a refresh is worth sending while a tool runs. The next request is certain
 * to come, only its time is unknown, so OMP's streaming rule applies: refresh until
 * the dollars `spent` on this wait would exceed what losing the cache costs.
 */
export function toolWaitWarmWorthIt(economics: WarmEconomics, spent: number, breakEven: boolean): boolean {
	const costs = refreshCosts(economics);
	if (!costs || spent + costs.warmCost > costs.missCost) return false;
	return breakEven || costs.missCost - costs.warmCost >= MINIMUM_EXPECTED_SAVINGS;
}
