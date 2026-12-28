// All per-query and per-turn mutable state lives here. Each started provider
// query owns a fresh context; a tool-result callback uses the same context.
//
// Extracted from index.ts so tests can import without activating the extension.

import type { AssistantMessage, AssistantMessageEventStream, Context, Model } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import type { McpResult } from "./extract-tool-results.js";
import type { PromptStream } from "./prompt-stream.js";
import type { Query, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources";
import type { Fingerprint } from "./usage-ledger.js";
import type { ThinkingPlan } from "./effort.js";
import { emptyUsage, ReplyUsage } from "./usage.js";

export interface PendingToolCall {
	toolName: string;
	resolve: (result: McpResult) => void;
}

/**
 * OMP 19.4.9+ request-trace observers (`StreamOptions.onSseEvent` / `onProviderRetry`),
 * typed here so older OMP typings still compile. They drive OMP's "waiting for a
 * response" line, which shows after 20s unless frames keep arriving.
 */
export interface RequestTraceHooks {
	onSseEvent?: (event: { event: string | null; data: string; raw: string[] }) => void;
	onProviderRetry?: (retry: { at: number; attempt: number; maxAttempts?: number; status?: number; reason?: string; delayMs: number }) => void;
}

export class QueryContext {
	// Query-scoped (fully isolated per query)
	activeQuery: Query | null = null;
	fingerprint?: Fingerprint;
	sessionKey?: string;
	modelPlan?: { cliModel: string; thinking: ThinkingPlan; maxTokens?: number; cwd?: string; systemKey?: string; toolsKey?: string };
	/** Rebind the active AbortSignal for the current turn of this query (persistent or in-memory). */
	setSignal?: (signal: AbortSignal | undefined) => void;
	/**
	 * The current OMP request's trace observers. Claude Code owns the HTTP stream,
	 * so the bridge reports its stream events and API retries in their place.
	 */
	trace?: RequestTraceHooks;
	/** A session-owned SDK query that keeps its history only in memory. */
	memory?: {
		requestKey: string;
		finalAssistant?: string;
		idle: boolean;
		/** Set while Claude Code stops after a capped tool call. Resolves when it is idle or gone. */
		interrupted?: { promise: Promise<void>; resolve: () => void };
	};
	/** Newest OMP history rewrite represented in this SDK query. */
	historyRewriteAt = 0;
	/** Stop this SDK query without ending OMP's turn, before replacing its history. */
	retire: (() => void) | undefined;
	/** The session file this query resumed, whose tool rounds a rollback can keep. */
	mirrorSessionId: string | undefined;
	/** Claude Code's transcript UUID for the newest top-level assistant message. */
	lastAssistantUuid?: string;
	currentPiStream: AssistantMessageEventStream | null = null;
	history: readonly string[] = [];
	toolAssistant?: string;
	lastRequestMessage?: Context["messages"][number];
	pendingToolCalls = new Map<string, PendingToolCall>();
	pendingResults = new Map<string, McpResult>();
	turnToolCallIds: string[] = [];
	awaitingHook = false;
	resumeAfterTools?: () => void;
	/** The tool round feeding this OMP stream, kept even after message_start. */
	deliveredToolIds?: readonly string[];
	rateLimitStop?: SDKRateLimitInfo;
	autoLearnCapture = false;
	/** A refusal retried in this query is shown to the user. Not for OMP's side requests and captures. */
	warnsRefusal = false;
	toolsDisabled = false;
	/** The SDK child must close without waiting for tool results or another prompt. */
	terminalTurn = false;
	/** Calls of this batch whose MCP handler has started. */
	claimedToolCallIds = new Set<string>();
	/** OMP's history up to this query's prompt, before any tool round. */
	openedAt = 0;
	/** Visible text of the replies in this query's finished tool rounds. */
	roundText = "";
	/** Tool and input of each call in the batch OMP is running. */
	toolCallKeys = new Map<string, string>();
	deferredUserMessages: ContentBlockParam[][] = [];
	/** Error text from a failed Claude Code result (is_error / non-success subtype). */
	resultError: string | undefined = undefined;
	/** Set when a request was billed to Extra Usage and the bridge stopped the query. */
	extraUsageBlocked = false;
	/** Claude Code's open input for this query; steers are written into it mid-turn. */
	promptStream: PromptStream | null = null;
	/** Steers written to Claude Code but not yet echoed back as consumed. */
	pendingSteerUuids = new Set<string>();
	/** Set by the abort handler; a tool-result hold that wakes after it delivers nothing. */
	aborted = false;
	/** When this query's latest large cache write is readable (cache-settle.ts); 0 for none. */
	cacheReadableAt = 0;
	/** When this query's latest request started its response: its cache lifetime counts from there. */
	cacheTouchedAt = 0;
	/** The query is now blocked on OMP running its tools: keep its cache alive meanwhile. */
	onToolWait?: () => void;
	/** The tool wait is over; stop its cache refreshes. */
	endToolWait?: () => void;
	/** Ends the current cache-settle hold at once, on abort or teardown. */
	cancelCacheHold?: () => void;
	/** Hold on the tool results that trigger the next request, for its ledger entry. */
	heldMs = 0;

	// Per-turn (reset together)
	turnOutput: AssistantMessage | null = null;
	replyUsage!: ReplyUsage;
	failedResponse?: "schema_enforcement_failed" | "refusal";
	/** SDK message behind each block: Claude Code names those when it withdraws a response. */
	readonly blockUuids = new WeakMap<object, string>();
	turnStarted = false;
	responseStart = 0;
	streamResponseId?: string;
	streamedResponse = false;
	streamedStop = false;
	replacementPrefix?: string;
	turnSawToolCall = false;

	get turnBlocks(): Array<any> {
		if (!this.turnOutput) throw new Error("turnBlocks accessed before resetTurnState");
		return this.turnOutput.content;
	}

	resetTurnState(model: Model<any>): void {
		this.turnOutput = {
			role: "assistant", content: [],
			api: model.api, provider: model.provider, model: model.id,
			usage: emptyUsage(),
			stopReason: "stop", timestamp: Date.now(),
		};
		this.replyUsage = new ReplyUsage(model.id);
		this.failedResponse = undefined;
		this.turnStarted = false;
		this.responseStart = 0;
		this.streamResponseId = undefined;
		this.lastAssistantUuid = undefined;
		this.streamedResponse = false;
		this.streamedStop = false;
		this.replacementPrefix = undefined;
		this.turnSawToolCall = false;
		// turnToolCallIds and claimedToolCallIds are NOT reset — they persist across
		// tool-result delivery callbacks within the same assistant message.
	}
}
