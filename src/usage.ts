// Maps Claude Code's usage report onto OMP's Usage and prices it with OMP's own cost
// function, so the footer and stats price bridge turns exactly as they price any other
// model. The cost is an API-equivalent estimate: a subscription doesn't bill per token,
// but it's the figure the same usage would cost on the API.

import type { SDKAssistantMessage, SDKModelRefusalFallbackMessage, SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Usage } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { ResponseAttempts } from "./served-model.js";

export interface TokenPrice {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	longContext?: unknown;
	timeBased?: unknown;
}

/** Anything priced per million tokens: a registered model's `cost`, OMP's calculateCost. */
export type PriceFn = (model: { cost: TokenPrice }, usage: Usage) => unknown;

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

type Report = Record<string, unknown>;

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Write Claude Code's cumulative usage snapshot into `target` and price it. Each snapshot
 * replaces the previous one, since Claude Code reports running totals per message.
 * Returns the reasoning-token count when Claude Code reports one.
 */
export function applyClaudeUsage(
	target: Usage,
	report: Report,
	model: { cost: TokenPrice },
	price: PriceFn,
): number | undefined {
	const input = count(report.input_tokens);
	const output = count(report.output_tokens);
	const cacheRead = count(report.cache_read_input_tokens);
	const cacheWrite = count(report.cache_creation_input_tokens);
	if (input !== undefined) target.input = input;
	if (output !== undefined) target.output = output;
	if (cacheRead !== undefined) target.cacheRead = cacheRead;
	if (cacheWrite !== undefined) target.cacheWrite = cacheWrite;

	// The 5-minute and 1-hour cache writes bill at different rates, so OMP prices them
	// separately when Claude Code reports the split.
	const creation = report.cache_creation as Report | null | undefined;
	if (creation && typeof creation === "object") {
		const fiveMinute = count(creation.ephemeral_5m_input_tokens) ?? 0;
		const oneHour = count(creation.ephemeral_1h_input_tokens) ?? 0;
		if (fiveMinute > 0 || oneHour > 0) {
			target.cttl = {
				...(fiveMinute > 0 ? { ephemeral5m: fiveMinute } : {}),
				...(oneHour > 0 ? { ephemeral1h: oneHour } : {}),
			};
		} else {
			delete target.cttl;
		}
	} else if (target.cttl) {
		const splitTotal = (target.cttl.ephemeral5m ?? 0) + (target.cttl.ephemeral1h ?? 0);
		if (target.cacheWrite === 0 || splitTotal > target.cacheWrite) delete target.cttl;
	}

	const details = report.output_tokens_details as Report | null | undefined;
	const reasoning = count(details?.thinking_tokens) ?? count(report.reasoning_tokens) ?? count(report.thinking_tokens);
	if (reasoning !== undefined) target.reasoningTokens = reasoning;
	target.totalTokens = target.input + target.output + target.cacheRead + target.cacheWrite;
	price(model, target);
	return reasoning;
}

/** Sum separately priced responses without counting earlier prompts toward compaction. */
function combinedUsage(prior: Usage, latest: Usage): Usage {
	const total = { ...latest, cost: { ...latest.cost }, contextTokens: latest.totalTokens };
	for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
		total[key] += prior[key];
		total.cost[key] += prior.cost[key];
	}
	total.totalTokens += prior.totalTokens;
	total.cost.total += prior.cost.total;
	if (prior.reasoningTokens !== undefined) total.reasoningTokens = (latest.reasoningTokens ?? 0) + prior.reasoningTokens;
	if (prior.cttl) {
		total.cttl = {
			ephemeral5m: (latest.cttl?.ephemeral5m ?? 0) + (prior.cttl.ephemeral5m ?? 0),
			ephemeral1h: (latest.cttl?.ephemeral1h ?? 0) + (prior.cttl.ephemeral1h ?? 0),
		};
	}
	return total;
}

/** Tokens a model ran; `model` is undefined for the requested one. */
interface ServedTokens {
	model?: string;
	usage: Usage;
}

const COSTS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

/**
 * One OMP reply. Each Claude response reports cumulative snapshots of its own usage.
 * Token counts cover the returned attempts; the cost also includes billed attempts that
 * refused and handed over, each at the price of the model that ran it.
 */
export class ReplyUsage {
	private prior?: Usage;
	private current?: Usage;
	private attempts: ResponseAttempts;
	private rows: ServedTokens[] = [];
	private settled: ServedTokens[] = [];
	private id?: string;
	private state?: "streaming" | "stopped" | "unstreamed";
	total?: Usage;

	constructor(private readonly requested: string) {
		this.attempts = new ResponseAttempts(requested);
	}

	/** The model behind the latest response, when it isn't the requested one. */
	get servedModel(): string | undefined {
		return this.attempts.model;
	}

	/** Tokens of every response and billed refusal, by the model that ran them. */
	byModel(): Map<string | undefined, Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">> {
		const totals = new Map<string | undefined, Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>();
		for (const { model, usage } of [...this.settled, ...this.rows]) {
			const { input, output, cacheRead, cacheWrite } = usage;
			const sum = totals.get(model);
			totals.set(model, !sum ? { input, output, cacheRead, cacheWrite } : {
				input: sum.input + input, output: sum.output + output,
				cacheRead: sum.cacheRead + cacheRead, cacheWrite: sum.cacheWrite + cacheWrite,
			});
		}
		return totals;
	}

	/** `modelFor` finds the price of a served model; it gets undefined for the requested one. */
	observe(
		message: SDKPartialAssistantMessage | SDKAssistantMessage,
		modelFor: (served: string | undefined) => { cost: TokenPrice },
		price: PriceFn,
	): Usage | undefined {
		let report: unknown;
		if (message.type === "assistant") {
			const { id, usage } = message.message;
			// A streamed block's assistant snapshot precedes the final message_delta.
			if (!usage || message.error || (this.state !== "unstreamed" && this.state && (!id || id === this.id))) return;
			if (id !== this.id) this.begin(id);
			this.state = "unstreamed";
			this.attempts.message(message.message);
			report = usage;
		} else if (message.event.type === "message_start") {
			this.begin(message.event.message?.id);
			this.state = "streaming";
			report = message.event.message?.usage;
		} else if (message.event.type === "message_delta") {
			if (message.event.delta?.stop_reason) this.state = "stopped";
			report = this.attempts.reported(message.event.usage, message.event.delta);
		}
		if (message.type === "stream_event") this.attempts.event(message.event);
		if (!report) return;
		const { model, waived, declined } = this.attempts;
		const current = this.current ??= emptyUsage();
		applyClaudeUsage(current, report as Report, modelFor(model), price);
		if (waived) current.cost = emptyUsage().cost;
		this.rows = [{ model, usage: current }];
		for (const attempt of declined) {
			if (!attempt.billed) continue;
			const usage = emptyUsage();
			applyClaudeUsage(usage, attempt.report, modelFor(attempt.model), price);
			for (const key of COSTS) current.cost[key] += usage.cost[key];
			this.rows.push({ model: attempt.model, usage });
		}
		this.total = this.prior ? combinedUsage(this.prior, current) : current;
		return this.total;
	}

	/** Claude Code's notice that it retries the open response's refusal on another model. */
	retrying(notice: SDKModelRefusalFallbackMessage): void {
		this.attempts.retrying(notice);
	}

	private begin(id: string | undefined): void {
		// A second start before a stop replaces an interrupted attempt.
		if (this.state === "stopped" || this.state === "unstreamed") {
			this.prior = this.total;
			this.settled.push(...this.rows);
		}
		this.rows = [];
		this.attempts = new ResponseAttempts(this.requested);
		this.current = undefined;
		this.id = id;
	}
}
