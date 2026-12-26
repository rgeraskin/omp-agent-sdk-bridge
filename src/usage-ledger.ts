// Usage ledger: streamed requests, SDK result aggregates, and unexplained
// differences between reported and streamed main-loop usage.
// Conversation requests are also checked for cache misses within the cache lifetime.

import { CACHE_SETTLE_MS, LARGE_CACHE_WRITE_TOKENS } from "./cache-settle.js";
import { ResponseAttempts } from "./served-model.js";

export type CallKind = "turn" | "turn-summary" | "one-shot" | "warm" | "askclaude" | "unattributed";
/** How the bridge prepared Claude Code's session for a turn; "in-query" is a request after a tool result, "fork" a copy of another session's conversation. */
export type SyncPath = "reuse" | "extend" | "rebuild" | "fork" | "clean-start" | "in-query" | "continuation";

export interface CallTokens {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
}

/** Hashes of what makes up the cached prefix, to name the cause of a miss. */
export interface Fingerprint {
	system: string;
	tools: string;
	thinking: string;
}

export interface Miss {
	/** Prompt tokens that should have been read from the cache but were written again. */
	lost: number;
	cause: string;
	/** True when the miss follows from something OMP did on purpose (compaction, /tree). */
	expected: boolean;
}

export interface LedgerEntry extends CallTokens {
	/** When the request started, ms since epoch. */
	ts: number;
	kind: CallKind;
	model: string;
	/** Short OMP session key, for telling conversations apart. */
	session?: string;
	sync?: SyncPath;
	aborted?: boolean;
	/** A billed attempt that refused; another model continued the response. */
	declined?: boolean;
	miss?: Miss;
	/** How long the bridge held the tool results that triggered this request (cache-settle.ts). */
	heldMs?: number;
}

export interface PrevCall {
	/** When its response started; with cacheWrite, tells whether that write was readable yet. */
	startedAt?: number;
	endedAt: number;
	prompt: number;
	cacheWrite?: number;
	model: string;
	fingerprint?: Fingerprint;
	/** How its query's session was synced; "in-query" for a later request of that query. */
	sync?: SyncPath;
}

export interface CallInfo {
	startedAt: number;
	model: string;
	tokens: CallTokens;
	fingerprint?: Fingerprint;
	sync?: SyncPath;
	/** Why the history changed since the previous request (compaction, /tree, a side conversation's main conversation moving on). */
	historyRewritten?: string;
	/** OMP messages converted after a rollback to the clean point of an aborted or failed query. */
	rolledBack?: number;
}

/** Misses smaller than this are noise (a short tail, a tool result) rather than waste. */
export const MIN_LOST_TOKENS = 2048;

export function zeroTokens(): CallTokens {
	return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

export function promptTokens(t: CallTokens): number {
	return t.input + t.cacheRead + t.cacheWrite;
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Tokens from an Anthropic usage object (message_start, message_delta, a result's usage). */
export function tokensFromReport(report: unknown, into: CallTokens = zeroTokens()): CallTokens {
	if (!report || typeof report !== "object") return into;
	const r = report as Record<string, unknown>;
	into.input = count(r.input_tokens) ?? into.input;
	into.cacheRead = count(r.cache_read_input_tokens) ?? into.cacheRead;
	into.cacheWrite = count(r.cache_creation_input_tokens) ?? into.cacheWrite;
	into.output = count(r.output_tokens) ?? into.output;
	return into;
}

/**
 * Whether a request lost a cached prefix it should have read, and why. Undefined when it
 * read what it should have, when the previous request is too old for its cache entry to
 * be alive, or when the model differs (each model has its own cache).
 */
export function detectMiss(prev: PrevCall | undefined, cur: CallInfo, ttlSeconds: number): Miss | undefined {
	if (!prev || prev.model !== cur.model) return undefined;
	// A little slack: the entry's clock starts when the previous request was processed.
	if ((cur.startedAt - prev.endedAt) / 1000 > ttlSeconds - 15) return undefined;
	const shared = Math.min(prev.prompt, promptTokens(cur.tokens));
	const lost = shared - cur.tokens.cacheRead;
	if (lost < MIN_LOST_TOKENS || cur.tokens.cacheRead >= 0.8 * shared) return undefined;

	if (cur.historyRewritten) return { lost, cause: cur.historyRewritten, expected: true };
	const before = prev.fingerprint;
	const now = cur.fingerprint;
	if (before && now) {
		if (before.tools !== now.tools) return { lost, cause: "OMP's tool list changed", expected: false };
		if (before.system !== now.system) return { lost, cause: "the system prompt changed (persona, skills, rules or project context)", expected: false };
		if (before.thinking !== now.thinking) return { lost, cause: "thinking settings changed", expected: false };
	}
	if (prev.startedAt !== undefined && (prev.cacheWrite ?? 0) >= LARGE_CACHE_WRITE_TOKENS && cur.startedAt - prev.startedAt < CACHE_SETTLE_MS) {
		const seconds = ((cur.startedAt - prev.startedAt) / 1000).toFixed(1);
		return { lost, cause: `sent ${seconds}s after a ${formatTokens(prev.cacheWrite!)} cache write, before it was readable`, expected: false };
	}
	if (cur.sync === "rebuild") return { lost, cause: "the bridge rebuilt Claude Code's session from OMP's history", expected: false };
	if (cur.sync === "extend" && cur.rolledBack !== undefined) {
		return { lost, cause: `after an aborted or failed query the bridge converted ${cur.rolledBack} OMP messages, which don't match the requests Claude Code sent for them`, expected: false };
	}
	// In the one-request clean-start case, Claude Code 2.1.308 replayed the same
	// environment/output-style block on the first resume, but read only a partial
	// prefix. The ledger can recognize that shape, not prove the cache's cause.
	if (cur.sync === "reuse" && prev.sync === "clean-start" && cur.tokens.cacheRead > 0 && before && now) {
		return { lost, cause: "partial cache hit on the first resume after a single request (Claude Code may rewrite its environment and output-style block)", expected: false };
	}
	return { lost, cause: "unexplained: the prefix should have been cached", expected: false };
}

/** Who ran a request; a model is undefined when it is the requested one. */
export interface CallServing {
	model?: string;
	/** Billed attempts that refused before the returned one. */
	declined: { model?: string; tokens: CallTokens }[];
}

/**
 * Follows the requests of one Claude Code query from its stream events. A request runs
 * from message_start to message_stop; one cut off before message_stop (abort, error) is
 * still counted when the query ends.
 */
export class QueryMeter {
	private call: { startedAt: number; tokens: CallTokens; attempts: ResponseAttempts } | undefined;
	private calls = 0;
	private turnCalls = 0;
	/** What streamed for the SDK result's turn, not what streamed since query start. */
	private observed: CallTokens = zeroTokens();

	constructor(
		private readonly onCall: (index: number, startedAt: number, tokens: CallTokens, aborted: boolean, serving: CallServing) => void,
		/** A request's response started; its cache write is already known. */
		private readonly onStart?: (startedAt: number, tokens: CallTokens) => void,
		private readonly requested = "",
	) {}

	/** Feed every stream event of the query. */
	event(event: unknown): void {
		if (!event || typeof event !== "object") return;
		const e = event as { type?: unknown; message?: { usage?: unknown }; delta?: { stop_reason?: unknown }; usage?: unknown };
		if (e.type === "message_start") {
			if (this.call) this.finish(true);
			this.call = { startedAt: Date.now(), tokens: tokensFromReport(e.message?.usage), attempts: new ResponseAttempts(this.requested) };
			this.call.attempts.event(e);
			this.onStart?.(this.call.startedAt, this.call.tokens);
		} else if (e.type === "content_block_start") {
			this.call?.attempts.event(e);
		} else if (e.type === "message_delta" && this.call) {
			tokensFromReport(this.call.attempts.reported(e.usage, e.delta), this.call.tokens);
			this.call.attempts.event(e);
		} else if (e.type === "message_stop" && this.call) {
			this.finish(false);
		}
	}

	/** End of the query: a request still open was cut off. */
	close(): void {
		if (this.call) this.finish(true);
	}

	/** The SDK's result.usage is per turn and covers only the main agent loop. */
	result(resultUsage: unknown): { kind: "turn-summary" | "unattributed"; tokens: CallTokens } | undefined {
		if (this.call) this.finish(false);
		const observed = this.observed;
		const turnCalls = this.turnCalls;
		this.observed = zeroTokens();
		this.turnCalls = 0;
		if (!resultUsage || typeof resultUsage !== "object") return undefined;
		const total = tokensFromReport(resultUsage);
		if (turnCalls === 0) return { kind: "turn-summary", tokens: total };
		const extra: CallTokens = {
			input: Math.max(0, total.input - observed.input),
			cacheRead: Math.max(0, total.cacheRead - observed.cacheRead),
			cacheWrite: Math.max(0, total.cacheWrite - observed.cacheWrite),
			output: Math.max(0, total.output - observed.output),
		};
		// Small differences can come from missing final deltas.
		return promptTokens(extra) + extra.output > 64 ? { kind: "unattributed", tokens: extra } : undefined;
	}

	private finish(aborted: boolean): void {
		const call = this.call!;
		this.call = undefined;
		this.turnCalls++;
		const { model, declined } = call.attempts;
		const refused = declined.map((attempt) => ({ ...attempt, tokens: tokensFromReport(attempt.report) }));
		// The result may count refused attempts too, so none of them is an unexplained difference.
		for (const tokens of [call.tokens, ...refused.map((attempt) => attempt.tokens)]) {
			this.observed.input += tokens.input;
			this.observed.cacheRead += tokens.cacheRead;
			this.observed.cacheWrite += tokens.cacheWrite;
			this.observed.output += tokens.output;
		}
		this.onCall(this.calls++, call.startedAt, call.tokens, aborted, {
			model, declined: refused.filter((attempt) => attempt.billed).map(({ model, tokens }) => ({ model, tokens })),
		});
	}
}

// --- The ledger file ---

function validKind(value: unknown): value is CallKind {
	return typeof value === "string" && value.length > 0 && !Object.hasOwn(Object.prototype, value);
}

function nonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function validMiss(value: unknown): value is Miss {
	return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
		typeof (value as Miss).lost === "number" && Number.isFinite((value as Miss).lost) && (value as Miss).lost >= 0);
}

/** Entries from `sinceMs` on, from snapshots supplied oldest first. */
export function parseLedger(snapshots: readonly string[], sinceMs = 0): LedgerEntry[] {
	const entries: LedgerEntry[] = [];
	for (const text of snapshots) {
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				const entry = JSON.parse(line) as unknown;
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
				const rec = entry as LedgerEntry;
				if (typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts >= sinceMs && validKind(rec.kind)) {
					entries.push(rec);
				}
			} catch { /* a torn last line from a crash */ }
		}
	}
	return entries;
}

// --- Report ---

export interface KindTotals extends CallTokens {
	records: number;
}

export interface LedgerSummary {
	byKind: Partial<Record<CallKind, KindTotals>>;
	/** Share of conversation prompt tokens read from the cache. */
	hitRate: number | undefined;
	misses: LedgerEntry[];
	expectedMisses: LedgerEntry[];
	lostTokens: number;
}

export function summarizeLedger(entries: LedgerEntry[]): LedgerSummary {
	const byKind: LedgerSummary["byKind"] = Object.create(null);
	const misses: LedgerEntry[] = [];
	const expectedMisses: LedgerEntry[] = [];
	for (const e of entries) {
		if (!e || typeof e !== "object" || !validKind(e.kind)) continue;
		const t = (byKind[e.kind] ??= { records: 0, ...zeroTokens() });
		t.records++;
		t.input += nonNegative(e.input);
		t.cacheRead += nonNegative(e.cacheRead);
		t.cacheWrite += nonNegative(e.cacheWrite);
		t.output += nonNegative(e.output);
		if (validMiss(e.miss)) (e.miss.expected ? expectedMisses : misses).push(e);
	}
	const turns = byKind.turn;
	const prompt = turns ? promptTokens(turns) : 0;
	return {
		byKind,
		hitRate: prompt > 0 ? turns!.cacheRead / prompt : undefined,
		misses,
		expectedMisses,
		lostTokens: misses.reduce((sum, e) => sum + e.miss!.lost, 0),
	};
}

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 10_000) return `${Math.round(n / 1000)}K`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
	return String(n);
}

const KIND_LABELS: Record<CallKind, string> = {
	turn: "conversation",
	"turn-summary": "conversation total",
	"one-shot": "compaction/titles",
	warm: "cache refresh",
	askclaude: "AskClaude",
	unattributed: "stream difference",
};

export function formatReport(summary: LedgerSummary, hours: number, ledgerPath: string): string[] {
	const lines = [`Claude bridge usage, last ${hours}h`];
	const kinds = Object.keys(summary.byKind) as CallKind[];
	if (!kinds.length) return [...lines, "  no usage recorded", `  ledger: ${ledgerPath}`];
	for (const kind of kinds) {
		const t = summary.byKind[kind]!;
		const unit = kind === "turn" || kind === "warm" ? "req" : kind === "unattributed" ? "diff" : "turn";
		const label = Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind] : kind;
		lines.push(`  ${label.padEnd(18)} ${String(t.records).padStart(5)} ${unit.padEnd(4)}  ` +
			`read ${formatTokens(t.cacheRead).padStart(6)}  write ${formatTokens(t.cacheWrite).padStart(6)}  ` +
			`in ${formatTokens(t.input).padStart(5)}  out ${formatTokens(t.output).padStart(6)}`);
	}
	if (summary.hitRate !== undefined) lines.push(`  conversation cache hit rate: ${(summary.hitRate * 100).toFixed(1)}%`);
	if (summary.byKind.unattributed) {
		lines.push("  SDK main-loop totals differed from streamed usage; the difference is not a request count.");
	}
	if (summary.misses.length) {
		lines.push(`  cache misses inside the cache lifetime: ${summary.misses.length}, ${formatTokens(summary.lostTokens)} tokens re-written`);
		for (const e of [...summary.misses].sort((a, b) => b.miss!.lost - a.miss!.lost).slice(0, 8)) {
			lines.push(`    ${new Date(e.ts).toLocaleString()}  ${e.model}  ${formatTokens(e.miss!.lost)}  ${e.miss!.cause}`);
		}
	} else {
		lines.push("  no unexpected cache misses");
	}
	if (summary.expectedMisses.length) {
		const lost = summary.expectedMisses.reduce((sum, e) => sum + e.miss!.lost, 0);
		lines.push(`  expected re-writes after compaction or /tree: ${summary.expectedMisses.length} (${formatTokens(lost)} tokens)`);
	}
	lines.push(`  ledger: ${ledgerPath}`);
	return lines;
}

/**
 * Whether a cache refresh shows that the previous request's entry is still reusable: it read
 * that prompt. What it wrote is new, such as the reply and the refresh's own short prompt.
 */
export function refreshKeptEntry(prev: PrevCall, { cacheRead }: { cacheRead: number }): boolean {
	return prev.prompt - cacheRead < MIN_LOST_TOKENS;
}
