// Which model ran each attempt of a Claude response, and which attempts are billed.
// Claude Code can answer on another model than the one requested: after a refusal, when
// the account cannot use a model, or from a fallbackModel chain. Billing rules:
// https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/pricing
// https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/pricing

import type { SDKModelRefusalFallbackMessage } from "@anthropic-ai/claude-agent-sdk";
import { parseVariantId } from "./models.js";

type Report = Record<string, unknown>;

/** Refusals billed even when they come before any output. Anthropic says this list can change. */
const BILLED_REFUSALS: ReadonlySet<unknown> = new Set(["bio", "frontier_llm", "reasoning_extraction"]);

/** Catalog id for a model Claude Code reports, without its window or date suffix. */
export function claudeModelId(id: unknown): string | undefined {
	if (typeof id !== "string") return undefined;
	const plain = id.trim().replace(/\[1m\]$/i, "").replace(/-20\d{6}$/, "");
	return plain.startsWith("claude-") ? plain : undefined;
}

export interface DeclinedAttempt {
	/** Undefined for the requested model. */
	model?: string;
	report: Report;
	billed: boolean;
}

/** One Claude response, which can hold several attempts by different models. */
export class ResponseAttempts {
	/** The model behind the returned message when it isn't the requested one. */
	model?: string;
	/** The returned message is itself a refusal that isn't billed. */
	waived = false;
	/** Attempts that refused and handed over. The top-level usage leaves them out. */
	declined: DeclinedAttempt[] = [];
	private categories: unknown[] = [];
	private named = false;
	private retryCategory: unknown;
	private startOutput: unknown;
	private wrote = false;
	private readonly requested: string;

	constructor(requested: string) {
		this.requested = parseVariantId(claudeModelId(requested) ?? requested).baseId;
	}

	/** A stream event of this response, from its message_start on. */
	event(event: any): void {
		if (event?.type === "message_start") {
			this.name(event.message?.model);
			this.startOutput = event.message?.usage?.output_tokens;
		} else if (event?.type === "content_block_start") {
			if (event.content_block?.type !== "fallback") this.wrote = true;
			this.handover(event.content_block);
		} else if (event?.type === "message_delta") {
			this.usage(this.reported(event.usage, event.delta), event.delta);
		}
	}

	/**
	 * Claude Code is retrying this response's refusal on another model. It sends this before
	 * the response's message_delta, from which it removes the refusal category. `original_model`
	 * is the selected model, so it can't be used to check which model refused.
	 */
	retrying({ direction, scope, api_refusal_category }: SDKModelRefusalFallbackMessage): void {
		if (direction === "retry" && scope !== "local") this.retryCategory = api_refusal_category;
	}

	/** A message_delta's usage. A refusal that wrote nothing can repeat message_start's placeholder output count. */
	reported<T>(usage: T, delta: { stop_reason?: unknown } | undefined): T {
		if (delta?.stop_reason !== "refusal" || this.wrote) return usage;
		if (!usage || typeof usage !== "object" || !("output_tokens" in usage) || usage.output_tokens !== this.startOutput) return usage;
		return { ...usage, output_tokens: 0 };
	}

	/** An unstreamed message; several can share one response id. */
	message(message: any): void {
		if (!this.named) this.name(message.model);
		for (const block of message.content ?? []) this.handover(block);
		this.usage(message.usage, message);
	}

	private other(id: unknown): string | undefined {
		const model = claudeModelId(id);
		return model === this.requested ? undefined : model;
	}

	private name(id: unknown): void {
		if (!claudeModelId(id)) return;
		this.named = true;
		this.model = this.other(id);
	}

	private handover(block: any): void {
		if (block?.type !== "fallback") return;
		this.categories.push(block.trigger?.category);
		this.name(block.to?.model);
	}

	private usage(usage: any, { stop_reason, stop_details }: any = {}): void {
		if (!usage) return;
		const category = stop_details ? stop_details.category : this.retryCategory;
		if (stop_reason) this.waived = stop_reason === "refusal" && usage.output_tokens === 0 && !BILLED_REFUSALS.has(category);
		const entries: any[] = Array.isArray(usage.iterations) ? usage.iterations.filter(Boolean) : [];
		const served = entries.filter(entry => entry.type === "fallback_message").at(-1);
		if (!served) return;
		this.name(served.model);
		// One attempt can have several entries. Each attempt here precedes one fallback block.
		const attempts: any[][] = [];
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (attempts.at(-1)?.[0].model === entry.model) attempts.at(-1)!.push(entry);
			else attempts.push([entry]);
		}
		this.declined = attempts.flatMap((attempt, hop) => {
			const billed = attempt.some(entry => entry.output_tokens > 0) || BILLED_REFUSALS.has(this.categories[hop]);
			return attempt.map(report => ({ model: this.other(report.model), report, billed }));
		});
	}
}
