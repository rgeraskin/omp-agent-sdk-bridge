import { StringEnum, Type, calculateCost, getModels, type AssistantMessage, type AssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions, type Tool, type Usage } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import * as piAi from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { filterProviderReplayMessages } from "@oh-my-pi/pi-agent-core";
import { normalizeAnthropicToolSchema } from "@oh-my-pi/pi-ai/providers/anthropic";
import { createModelManager } from "@oh-my-pi/pi-catalog";
import { anthropicModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import * as ompSettings from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgImagesBlockImages } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { convertToLlm, replaceLlmImagesWithText } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createSdkMcpServer, query, type AccountInfo, type McpSdkServerConfigWithInstance, type Query, type SDKAPIRetryMessage, type SDKMessage, type SDKModelRefusalFallbackMessage, type SDKRateLimitInfo, type SDKUserMessage, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import type { Base64ImageSource, ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources";
import * as piTui from "@oh-my-pi/pi-tui";
import { getAgentDir, parseStreamingJsonThrottled, VERSION as OMP_VERSION } from "@oh-my-pi/pi-utils";
import { clearStreamingPartialJson, getStreamingPartialJson, kStreamingLastParseLen, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { createSession, deleteSession, getClaudeDir, repairToolPairing, type Session } from "cc-session-io";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendOpenPrompt, branchSession as _branchSession, extendCleanSession as _extendCleanSession, sessionFileBytes, sessionFileHasEntry, sessionPath, writeNewMirror, type ToolRound } from "./session-extend.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { createHash, randomUUID } from "crypto";
import { PROVIDER_ID, messageContentToText, convertPiMessages, isInvisibleReply, isProtectedThinking, thinkingRewriteAt } from "./convert.js";
import { buildVariantModels, buildModels, parseVariantId, resolveRuntime, TWO_HUNDRED_K_CONTEXT, type ClaudeCodeRuntimeModel, type LongContextSettings, resolveModel, withSupplementalModels } from "./models.js";
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./skills.js";
import { verifyWrittenSession as _verifyWrittenSession } from "./session-verify.js";
import { isSideConversation, sideSnapshot, withoutSignedThinking } from "./side-conversation.js";
import { ompFeatures } from "./omp-version.js";
import { canonicalObjectKeys, messageFingerprint, historyMatches, replyMatches } from "./history-fingerprint.js";
import { extractAllToolResults as _extractAllToolResults, type McpResult } from "./extract-tool-results.js";
import { QueryContext, type RequestTraceHooks } from "./query-state.js";
import { makePromptStream, userMessage } from "./prompt-stream.js";
import { loadConfig, type Config, type ForwardSettings } from "./config.js";
import { composeAppend, customPromptParts, droppedPromptBlocks, extractOmpPromptParts, isAgentPrompt } from "./omp-prompt.js";
import { ensurePersonaStyle, type PersonaStyle } from "./persona-style.js";
import { authRouteNotice, ccChildEnv, checkBillingRoute, getEnvValue, outputTokenLimit, promptCacheSeconds } from "./child-env.js";
import { planThinking, type ThinkingModel, type ThinkingPlan } from "./effort.js";
import { askClaudeToolPolicy, resolveAskClaudeMode, type AskClaudeMode } from "./askclaude-tools.js";
import { jsonSchemaToZodSchema } from "./typebox-to-zod.js";
import { applyClaudeUsage, emptyUsage, ReplyUsage } from "./usage.js";
import { claudeModelId } from "./served-model.js";
import { idleWarmWorthIt, MAX_WARMING_AGE_MS, subscriptionWarmingAction, toolWaitWarmWorthIt, warmDelayMs } from "./cache-warming.js";
import { cacheReadableAt } from "./cache-settle.js";
import { buildUsageReport, recordUsageObservation } from "./usage-report.js";
import { buildActionSummary, type ToolCallState } from "./askclaude-ui.js";
import { explainRateLimitFailure, isExtraUsage, isPlanLimitMessage, isPlanLimitRefusal, newRateLimitTracker, nextRateLimitStop, rateLimitNotice } from "./rate-limit.js";
import { QueryMeter, detectMiss, formatReport, formatTokens, promptTokens, refreshKeptEntry, summarizeLedger, tokensFromReport, type Fingerprint, type LedgerEntry, type PrevCall, type SyncPath } from "./usage-ledger.js";
import { appendLedger, readLedger, readUsageState, updateUsageState } from "./usage-storage.js";

// OMP 19.2 replaced pi-tui: `Text` is gone and renderers return rows objects instead.
// The width helpers exist only on 19.2+, so their absence selects the older `Text` path.
// The specifier must stay a string literal: OMP maps only literal imports of its own
// packages to the copy inside its binary, so a computed one fails to resolve there.
const widthHelpers: { wrap?: (text: string, width: number) => string[] } = await import("@oh-my-pi/pi-tui/text/width").catch(() => ({}));
// OMP 19.5+ refreshes a prompt cache only for providers its catalog assigns a refresh
// method; the module's absence means an older OMP whose own warmer drives the bridge.
const cacheRefreshPolicy: { promptCacheRefresh?: (model: Model<any>) => string | undefined } =
	await import("@oh-my-pi/pi-catalog/compat/prompt-cache-refresh").catch(() => ({}));
// OMP's Cache Warming setting ("off" | "streaming" | "idle"), read from the session's scoped settings.
// Dynamic for the same reason: a module absent from an older OMP must not fail activation.
const ompSessionSettings: Partial<Record<"cfgProvidersCacheWarming" | "cfgProvidersCacheRetention", { get(settings: ompSettings.Settings): unknown }>> =
	await import("@oh-my-pi/pi-coding-agent/session/settings").catch(() => ({}));
// Older pi-tui's `Text` component, which the 19.2 types this builds against no longer declare.
const legacyTui = piTui as { Text?: new (text: string, paddingX: number, paddingY: number) => { render(width: number): string[] } };
const LegacyText = legacyTui.Text;

function textBlock(text: string): { render(width: number): string[] } {
	const wrap = widthHelpers.wrap;
	if (wrap) return { render: (width: number) => wrap(text, width) };
	if (LegacyText) return new LegacyText(text, 0, 0);
	return { render: () => text.split("\n") };
}

// Compat (#2): use factory if available (pi-ai ≥0.66), else fall back to constructor (gsd-pi etc.)
const _piAi = piAi as any;
const newAssistantMessageEventStream: () => AssistantMessageEventStream =
	typeof _piAi.createAssistantMessageEventStream === "function"
		? _piAi.createAssistantMessageEventStream
		: () => new _piAi.AssistantMessageEventStream();

// --- Debug logging ---
// CLAUDE_BRIDGE_DEBUG=1 enables debug logging to ~/.omp/agent/claude-bridge.log

const DEBUG = process.env.CLAUDE_BRIDGE_DEBUG === "1";
const CAPTURE_CLI_DEBUG = process.env.CLAUDE_BRIDGE_CLI_DEBUG === "1";
const DEBUG_LOG_PATH = process.env.CLAUDE_BRIDGE_DEBUG_PATH || join(getAgentDir(), "claude-bridge.log");
const DIAG_LOG_PATH = join(getAgentDir(), "claude-bridge-diag.log");

// Name + version for CLAUDE_AGENT_SDK_CLIENT_APP, so Claude Code's User-Agent says
// which app is driving it.
const BRIDGE_VERSION = (() => {
	try {
		const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
		return String(JSON.parse(readFileSync(pkgPath, "utf-8")).version ?? "dev");
	} catch {
		return "dev";
	}
})();
const CLIENT_APP = `omp-agent-sdk-bridge/${BRIDGE_VERSION}`;
const ISSUES_URL = "https://github.com/poog26/omp-agent-sdk-bridge/issues";

// Ensure log directories exist when debug is enabled
if (DEBUG) {
	try {
		mkdirSync(dirname(DEBUG_LOG_PATH), { recursive: true });
		mkdirSync(dirname(DIAG_LOG_PATH), { recursive: true });
	} catch {
		// If directory creation fails, debug functions will throw on first use
	}
}

// Unique per module evaluation — confirms whether subagents share module state
const moduleInstanceId = Math.random().toString(36).slice(2, 8);

function debug(...args: string[]) {
	if (!DEBUG) return;
	try { appendFileSync(DEBUG_LOG_PATH, `[${new Date().toISOString()}] [${moduleInstanceId}] ${args.join(" ")}\n`); } catch { /* diagnostics are best-effort */ }
}

// Raw SDK logs and stderr can include conversation content. Capture them only
// on separate, explicit opt-in, and never put them in the bridge metadata log.
let nextCliDebugSeq = 1;
function makeCliDebugOptions(tag: string): { debug?: boolean; debugFile?: string; stderr?: (data: string) => void } {
	if (!CAPTURE_CLI_DEBUG) return {};
	const seq = nextCliDebugSeq++;
	const ts = new Date().toISOString().replace(/[:.]/g, "-");
	const logDir = join(dirname(DEBUG_LOG_PATH), "cc-cli-logs");
	try { mkdirSync(logDir, { recursive: true }); } catch { /* ignore */ }
	const debugFile = join(logDir, `${ts}-${tag}-${seq}.log`);
	debug(`cli-debug: ${tag} #${seq} → ${debugFile}`);
	return {
		debug: true,
		debugFile,
		stderr: (data: string) => {
			try { appendFileSync(`${debugFile}.stderr`, data); } catch { /* diagnostics are best-effort */ }
		},
	};
}

/** Unconditional diagnostic dump — for "should never happen" paths */
function diagDump(label: string, data: Record<string, unknown>) {
	const ts = new Date().toISOString();
	const entry = { ts, moduleInstanceId, label, ...data };
	// Diagnostics must never take a turn down with them.
	try {
		mkdirSync(dirname(DIAG_LOG_PATH), { recursive: true });
		appendFileSync(DIAG_LOG_PATH, JSON.stringify(entry) + "\n");
	} catch { /* ignore */ }
	debug(`DIAG: ${label} (see ${DIAG_LOG_PATH})`);
}

// --- Constants ---


const SDK_TO_PI_TOOL_NAME: Record<string, string> = {
	read: "read", write: "write", edit: "edit", bash: "bash",
};

type ProviderSettings = Readonly<NonNullable<Config["provider"]>>;
interface ProviderBinding {
	readonly settings: ProviderSettings;
	readonly longContext: LongContextSettings;
	readonly models: Array<ThinkingModel & { id: string; contextWindow: number }>;
	/** List prices by catalog id, including models hidden from the picker: Claude Code can still answer on one. */
	readonly prices: ReadonlyMap<string, Model<any>["cost"]>;
}

function longContextFor(settings: ProviderSettings): LongContextSettings {
	return {
		plan: settings.plan ?? "pro",
		longContextExtraUsage: settings.longContextExtraUsage ?? false,
		contextWindow: settings.contextWindow ?? "auto",
		disableOneMContext: process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT === "1",
		forceTwoHundredK: settings.forceTwoHundredK,
	};
}

function runtimeForModel(model: { id: string }, { models, longContext }: ProviderBinding): ClaudeCodeRuntimeModel {
	const { baseId } = parseVariantId(model.id);
	const catalogWindow = models.find((m) => m.id === baseId)?.contextWindow;
	return resolveRuntime(model.id, longContext, catalogWindow);
}

function childEnv(runtime: ClaudeCodeRuntimeModel | undefined, maxOutputTokens?: number, tools?: readonly Tool[]): NodeJS.ProcessEnv {
	const { settings } = bridgeSession().provider;
	return ccChildEnv({
		billing: settings.billing, clientApp: CLIENT_APP, promptCacheTtl: settings.promptCacheTtl,
		tools,
		disableOneMContext: runtime?.servedWindow === TWO_HUNDRED_K_CONTEXT, maxOutputTokens,
		disableRefusalFallback: settings.disableRefusalFallback, disableModelAccessFallback: settings.disableModelAccessFallback,
	});
}

interface StartedQuery {
	sdkQuery: Query;
	accountInfo(): Promise<AccountInfo | undefined>;
	ready?: Promise<boolean>;
	reportLimit(info: SDKRateLimitInfo | undefined, current?: SDKRateLimitInfo): SDKRateLimitInfo | undefined;
}

/** Explicit billing holds input until this subprocess reports its route. Usage
 * observations share that metadata request where applicable but never control it. */
function startQuery(args: Parameters<typeof query>[0], billing = bridgeSession().provider.settings.billing ?? "inherit"): StartedQuery {
	const owner = bridgeSession();
	const epoch = owner.epoch;
	const input = args.prompt;
	const gated = async function* () {
		// A transport may pull synchronously inside query(), before ready is assigned.
		await Promise.resolve();
		if (!await ready!.catch(() => false)) return;
		if (typeof input === "string") yield userMessage(input);
		else yield* input;
	};
	// Send inline settings over stdin, not the process command line.
	const sdkQuery = query({
		prompt: billing === "inherit" ? input : gated(),
		// OMP already composed these messages, including steers. Never dispatch
		// a slash command or expand an @file a second time in Claude Code.
		options: { ...args.options, settingsDelivery: "initialize", verbatimPrompts: true },
	});
	let account: Promise<AccountInfo | undefined> | undefined;
	const accountInfo = () => account ??= sdkQuery.accountInfo().catch(() => undefined);
	const ready = billing === "inherit" ? undefined : accountInfo().then((info) => {
		checkBillingRoute(billing, args.options?.env ?? {}, info ?? {});
		return true;
	});
	void ready?.catch(() => {});
	let path: string | undefined;
	const env = args.options?.env ?? process.env;
	return { sdkQuery, ready, accountInfo, reportLimit(info, current) {
		if (info) {
			if (epoch === owner.epoch && isExtraUsage(info) && !owner.provider.settings.allowExtraUsage) {
				owner.warmBlocked = true;
				discardWarmRecipe(owner);
				// Nobody sees a closed subagent's refreshes, and they would be billed the same way.
				for (const parked of parkedSessions.values()) {
					if (!parked.provider.settings.allowExtraUsage) discardWarmRecipe(parked);
				}
			}
			path ??= usageStatePath(env, args.options?.cwd);
			const seenAt = Date.now();
			void accountInfo().then((owner) => {
				updateUsageState(path!, (state) => recordUsageObservation(state, info, owner, seenAt));
			});
		}
		return reportRateLimit(info, current);
	} };
}

// Claude Code settings applied to every bridge-spawned process (flag tier, so they
// override ~/.claude/settings.json).
//   claudeMdExcludes: OMP already forwards its own context files; Claude Code loading
//     CLAUDE.md/AGENTS.md as well would duplicate them, and ~/.claude/CLAUDE.md is a
//     persona written for a different harness.
//   disableAllHooks: hooks in ~/.claude/settings.json are written for interactive
//     Claude Code (notifications, memory capture); OMP owns its own.
//   outputStyle: OMP owns persona; a Claude Code output style would stack on top.
//   includeGitInstructions: false keeps a git-status snapshot out of the cached
//     system block, so commits and staging don't bust the prompt cache.
const CLAUDE_MD_EXCLUDES = ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"];
function claudeSettings(opts: { gitInstructions?: boolean; outputStyle?: string; maxTokens?: number } = {}) {
	const { settings: providerSettings } = bridgeSession().provider;
	return {
		claudeMdExcludes: CLAUDE_MD_EXCLUDES,
		// User settings can override inherited environment variables.
		...(opts.maxTokens === undefined ? {} : { env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(opts.maxTokens) } }),
		autoMemoryEnabled: providerSettings.autoMemoryEnabled ?? false,
		...(providerSettings.claudeHooks ? {} : { disableAllHooks: true }),
		...(opts.outputStyle ? { outputStyle: opts.outputStyle } : providerSettings.claudeOutputStyle ? {} : { outputStyle: "default" }),
		...(opts.gitInstructions ? {} : { includeGitInstructions: false }),
	};
}

// OMP's personality becomes Claude Code's output style (replacing the preset's
// terminal-tone section) unless the user opted into Claude Code's own style or
// into plain appending. Falls back to appending if the style can't be written.
const PERSONA_PLUGIN_DIR = join(getAgentDir(), "claude-bridge", "persona-plugin");
const USAGE_STATE_DIR = join(getAgentDir(), "claude-bridge", "usage");

function usageStatePath(env: NodeJS.ProcessEnv, cwd = process.cwd()): string {
	const configured = process.platform === "win32"
		? Object.keys(env).find((name) => name.toUpperCase() === "CLAUDE_CONFIG_DIR") : "CLAUDE_CONFIG_DIR";
	const dir = resolve(cwd, getClaudeDir(configured ? env[configured] : undefined));
	const identity = process.platform === "win32" ? dir.toLowerCase() : dir;
	return join(USAGE_STATE_DIR, `${createHash("sha256").update(identity).digest("hex")}.json`);
}
function personaStyleFor(personality: string | undefined, forward: ForwardSettings): PersonaStyle | undefined {
	if (!personality || forward.personality === false) return undefined;
	const { settings: providerSettings } = bridgeSession().provider;
	if (providerSettings.claudeOutputStyle || providerSettings.personaAs === "append") return undefined;
	try {
		return ensurePersonaStyle(personality, PERSONA_PLUGIN_DIR);
	} catch (e) {
		debug("persona style: could not write output style, appending persona instead");
		return undefined;
	}
}

function thinkingOptions(plan: ThinkingPlan): Pick<SdkOptions, "effort" | "thinking"> {
	if (plan.disabled) return { thinking: { type: "disabled" } };
	if (plan.display) return { effort: plan.effort, thinking: { type: "adaptive", display: plan.display } };
	return plan.effort ? { effort: plan.effort } : {};
}

// --- Error handling ---

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (err && typeof err === "object") {
		const obj = err as Record<string, unknown>;
		if (typeof obj.message === "string") return obj.message;
		if (typeof obj.error === "string") return obj.error;
		try { return JSON.stringify(err); } catch {}
	}
	return String(err);
}

// --- Session persistence ---

interface SessionState {
	sessionId: string;
	cursor: number;
	cwd: string;
	history: readonly string[];
	finalAssistant?: string;
	/** Claude Code keeps the first system prompt on disk, even after a snapshot:false turn. */
	recordedPrompt?: string;
	/** How OMP may replay a finished /btw turn: its visible text alone, right after the question at `at`. */
	textReplay?: { at: number; replies: readonly string[] };
	// Force the next syncSharedSession call down the REBUILD path. Set when
	// pi has mutated its messages array out from under us (compact, tree
	// navigation) or after an abort left the JSONL in an indeterminate state.
	// REBUILD wipes and rewrites the file to match pi's current history.
	needsRebuild?: boolean;
	// After an interrupted SDK query, never send a successor to the old writer's
	// path. The superseded ID is removed when the replacement owns its own file.
	forceRotate?: boolean;
	// Byte length of the leading part of CC's JSONL that mirrors OMP's
	// priors[0..cleanCursor) exactly as CC itself wrote it: measured when a query
	// starts, so it stays valid after that query is aborted or fails. A rebuild
	// keeps these bytes verbatim, plus CC's records through the newest tool round
	// of the query it has written (toolRounds), and converts only what follows.
	// Rebuilding from OMP's history alone can't reproduce the records CC adds on
	// its own (resume placeholders, environment/date/output-style attachments) or
	// its record format, so the rebuilt request diverged and every cached message
	// after the divergence had to be written again. Unset after a history rewrite.
	cleanBytes?: number;
	cleanCursor?: number;
	toolRounds?: ToolRound[];
	// Set when a query completed: the whole file is clean, including the final
	// assistant message that OMP's next context carries after `cursor`.
	completed?: boolean;
	// Claude Code's transcript entry for finalAssistant: a fork resumes up to it,
	// so anything appended to the file after the turn stays out of the fork.
	finalUuid?: string;
	/** Earlier IDs of this conversation whose directories its records may point into. Only these are ever removed
	 * for it: a path in the conversation's text proves nothing about who owns the directory. */
	outputIds?: readonly string[];
}

type SdkOptions = NonNullable<Parameters<typeof query>[0]["options"]>;

interface WarmRecipe {
	sessionKey: string;
	model: string;
	maxTokens?: number;
	mirror: SessionState;
	lastMessage: Context["messages"][number];
	requestLength: number;
	mcpTools: Tool[];
	personality?: string;
	options: SdkOptions;
	onSubscription: boolean;
	cancel?: () => void;
	/** The query is still open, blocked on a tool OMP runs; otherwise the conversation is settled. */
	toolWait: boolean;
	/** When a request last wrote or read the cache entry: its lifetime counts from there. */
	touchedAt: number;
	ttlMs: number;
	/** Bridge-owned warming (OMP 19.5+): when the wait began, the next refresh, the last one's billed output, and the dollars spent. */
	waitingSince?: number;
	timer?: NodeJS.Timeout;
	refreshOutputTokens?: number;
	spent: number;
}

const DEFAULT_SESSION_KEY = "default";
class BridgeSession {
	askClaudeToolName?: string;
	sessions = new Map<string, SessionState>();
	warmRecipe?: WarmRecipe;
	warmRevision = 0;
	warmBlocked = false;
	pendingToolRecoveries = new Map<string, { toolIds: readonly string[]; error?: string }>();
	/** Session keys that were shown a refusal warning in their current turn. */
	refusalWarned = new Set<string>();
	lastCalls = new Map<string, PrevCall>();
	rewrittenSessions = new Map<string, string>();
	rolledBackSessions = new Map<string, number>();
	activeQueryContexts = new Set<QueryContext>();
	stopQueries = new Set<() => void>();
	rateLimitTracker = newRateLimitTracker();
	ctx?: ExtensionContext;
	settings?: ompSettings.Settings;
	epoch = 0;
	closed = false;
	/** This conversation was parked and came back, so it is likely to come back again. */
	revived = false;
	/** {@link mainDepartures} when this session started. */
	startedAtDeparture = 0;
	detached?: BridgeSession;

	constructor(readonly provider: ProviderBinding, readonly isDetached = false) {}
}

const bridgeScope = new AsyncLocalStorage<BridgeSession>();
let testSession: BridgeSession | undefined;
/** The most recent detached (no OMP session) owner, so tests can inspect its mirrors. */
let lastDetachedSession: BridgeSession | undefined;
// Closed sessions this process can still reopen, by OMP session id. OMP disposes an idle
// subagent's session and reopens its file in a new binding of this module when it is messaged again.
const parkedSessions = new Map<string, BridgeSession>();
const MAX_PARKED_SESSIONS = 64;
/** How many times a main conversation was left: its subagents may be closed only later. */
let mainDepartures = 0;
// A parked subagent has released its UI, but its refresh may still incur a charge.
let mainSession: BridgeSession | undefined;
// The host invokes the binding's hook in this scope. Replacing the payload
// cannot change which runner executes the hook.
const bindingScope = new AsyncLocalStorage<{ owner?: BridgeSession }>();
type NotifyDispatch = () => Promise<void>;
const byProviderState = new WeakMap<object, BridgeSession>();

function bridgeSession(): BridgeSession {
	return bridgeScope.getStore() ?? (testSession ??= new BridgeSession({ settings: {}, longContext: longContextFor({}), models: [], prices: new Map() }, true));
}

interface SessionSlot { s: SessionState | null }
function sessionSlot(key: string): SessionSlot {
	const { sessions } = bridgeSession();
	return {
		get s() { return sessions.get(key) ?? null; },
		set s(v: SessionState | null) { if (v) sessions.set(key, v); else sessions.delete(key); },
	};
}


function* retainedToolIds(session: Session) {
	for (const record of session.messages) {
		if (record.type !== "assistant") continue;
		for (const block of record.message.content) {
			if (block.type === "tool_use") yield block.id;
		}
	}
}

function convertAndImportMessages(
	session: Session,
	messages: Context["messages"],
	customToolNameToSdk?: Map<string, string>,
	modelId?: string,
	rewriteAt?: number,
): void {
	const { anthropicMessages, sanitizedIds } = convertPiMessages(messages, {
		customToolNameToSdk, retainedToolIds: retainedToolIds(session), modelId, rewriteAt,
	});

	debug(`convertAndImportMessages: ${messages.length} pi msgs → ${anthropicMessages.length} anthropic msgs`);
	debug(`convertAndImportMessages: imported roles:`, anthropicMessages.map((m, i) => {
		const c = m.content;
		if (typeof c === "string") return `[${i}]${m.role}:text`;
		if (Array.isArray(c)) return `[${i}]${m.role}:${(c).map((b) => b.type).join("+")}`;
		return `[${i}]${m.role}:?`;
	}).join(" "));
	if (sanitizedIds.size > 0) {
		debug(`convertAndImportMessages: sanitized ${sanitizedIds.size} tool IDs:`,
			[...sanitizedIds.entries()].map(([orig, clean]) => orig === clean ? orig : `${orig}→${clean}`).join(", "));
	}
	// Pre-repair for debug logging; importMessages also repairs internally (idempotent).
	const repaired = repairToolPairing(anthropicMessages);
	if (repaired.length !== anthropicMessages.length) {
		debug(`convertAndImportMessages: repairToolPairing ${anthropicMessages.length} → ${repaired.length} msgs`);
	}
	if (repaired.length) session.importMessages(repaired);
}

/** OMP carries results in history, including on the first call after reopening. */
function toolResultTail(messages: Context["messages"]) {
	const { results, stopIdx } = _extractAllToolResults(messages);
	if (!results.length) return { results, ids: undefined, stopIdx };
	const assistant = messages[stopIdx];
	const ids = new Set(results.map((result) => result.toolCallId));
	const calls = assistant?.role === "assistant"
		? assistant.content.filter((block) => block.type === "toolCall") : [];
	const callIds = new Set(calls.map((call) => call.id));
	if (ids.has(undefined) || ids.has("") || ids.size !== results.length || callIds.size !== calls.length ||
		callIds.size !== ids.size || calls.some((call) => !ids.has(call.id))) {
		throw new Error("claude-bridge: tool results do not match the preceding tool calls.");
	}
	return { results, ids, stopIdx };
}

const CAPTURE_OPENING = "Automated capture turn — not a user reply; user has not responded to your previous turn.";
const CAPTURE_SILENT_ENDING = "Then stop. Do not run other tools, resume prior work, answer pending questions, or produce a continuation reply. Yield; wait for the user's next prompt.";
const CAPTURE_COMPLETION = 'Do not run other tools, resume prior work, or answer pending questions. Then finish this private capture with exactly "Done." as the entire reply, whether or not you saved anything.';
const CAPTURE_TOOL_ERROR = "Auto-Learn capture stopped: only learn and manage_skill may run.";

// The hidden message loses its custom type at the provider boundary but keeps
// its developer role and agent attribution.
function isCapturePrompt(message: Context["messages"][number] | undefined): boolean {
	return message?.role === "developer" && message.attribution === "agent" && Array.isArray(message.content) &&
		message.content.some((block) => block.type === "text" &&
			block.text.startsWith(CAPTURE_OPENING) && block.text.endsWith(CAPTURE_SILENT_ENDING));
}

function isCaptureTurn(messages: Context["messages"]): boolean {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		// OMP can add a reminder of its own after the capture prompt.
		if (isCapturePrompt(message)) return true;
		if (message.role === "user") return false;
	}
	return false;
}

function isCaptureTool(name: string | undefined): boolean {
	return name === "learn" || name === "manage_skill";
}

/**
 * Index where this request's new input starts: the run of user/developer
 * messages at the end of the history. OMP can put more than one message there
 * (an extension's hidden context message after the user's prompt, for example).
 * All of them are this turn's prompt. Writing all but the last into the resumed
 * transcript leaves it ending on an unanswered user turn, which Claude Code
 * closes with a synthetic "No response requested." reply. Returns
 * messages.length when the history doesn't end with user input.
 */
function trailingPromptStart(messages: Context["messages"], replay = false): number {
	let i = messages.length;
	while (i > 0) {
		const message = messages[i - 1];
		if (message.role !== "user" && message.role !== "developer" && !(replay && isInvisibleReply(message))) break;
		i--;
	}
	return i;
}

/** Where appendOpenPrompt() can't be used, Claude Code puts a "No response requested." of its own before this
 * prompt. After that, a bare "[continue]" made Claude repeat it and stop. */
const CONTINUE_AFTER_RESULTS = "The tool results above are complete. Continue the task from them.";

/** Extract this turn's trailing user/developer messages as one prompt string. Returns null if the history doesn't end with user input. */
function extractUserPrompt(messages: Context["messages"], replay = false): string | null {
	const prompt = messages.slice(trailingPromptStart(messages, replay)).filter((message) => message.role === "user" || message.role === "developer");
	if (!prompt.length) return null;
	const texts = prompt.map((message) => {
		if (typeof message.content === "string") return message.content;
		const text = messageContentToText(message.content);
		// Without a private acknowledgment, Claude Code may retry a thinking-only completion.
		return isCapturePrompt(message) && text.endsWith(CAPTURE_SILENT_ENDING)
			? text.slice(0, -CAPTURE_SILENT_ENDING.length) + CAPTURE_COMPLETION : text;
	});
	return texts.filter((text) => text.trim()).join("\n\n");
}

/** Extract this turn's trailing user/developer messages as ContentBlockParam[] (preserving images).
 *  Returns null if no images — caller should fall back to string prompt. */
function extractUserPromptBlocks(messages: Context["messages"], replay = false): ContentBlockParam[] | null {
	const prompt = messages.slice(trailingPromptStart(messages, replay)).filter((message) => message.role === "user" || message.role === "developer");
	if (!prompt.length) return null;
	let hasImage = false;
	const blocks: ContentBlockParam[] = [];
	for (const message of prompt) {
		if (typeof message.content === "string") {
			if (message.content.trim()) blocks.push({ type: "text", text: message.content });
			continue;
		}
		if (!Array.isArray(message.content)) {
			debug(`extractUserPromptBlocks: content is ${typeof message.content}`);
			continue;
		}
		debug(`extractUserPromptBlocks: ${message.content.length} blocks, types=${message.content.map((b) => b.type).join(",")}`);
		const capture = isCapturePrompt(message);
		for (const block of message.content) {
			if (block.type === "text" && block.text) {
				blocks.push({ type: "text", text: capture && block.text.endsWith(CAPTURE_SILENT_ENDING)
					? block.text.slice(0, -CAPTURE_SILENT_ENDING.length) + CAPTURE_COMPLETION : block.text });
			} else if (block.type === "image") {
				debug(`image block: mimeType=${block.mimeType}, data length=${(block.data ?? "").length}, keys=${Object.keys(block).join(",")}`);
				if (!block.data || !block.mimeType) {
					debug(`image block missing data or mimeType, skipping`);
					continue;
				}
				hasImage = true;
				blocks.push({
					type: "image",
					source: { type: "base64", media_type: block.mimeType as Base64ImageSource["media_type"], data: block.data },
				});
			}
		}
	}
	return hasImage ? blocks : null;
}

function newAssistantOutput(model: Model<any>, text: string, stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

function systemPromptText(systemPrompt: Context["systemPrompt"] | string | undefined): string | undefined {
	if (!systemPrompt) return undefined;
	return Array.isArray(systemPrompt) ? systemPrompt.join("\n\n") : systemPrompt;
}


// --- One-shot calls (compaction, titles, recaps, handoffs) ---

/** The whole transcript as one prompt, retaining image blocks in their original order. */
function oneShotPrompt(messages: Context["messages"]): string | ContentBlockParam[] {
	const image = (block: unknown): block is { type: "image"; data: string; mimeType: Base64ImageSource["media_type"] } => {
		const value = block as { type?: string; mimeType?: string; data?: string } | null;
		return value?.type === "image" && Boolean(value.data) && /^(image\/(jpeg|png|gif|webp))$/.test(value.mimeType ?? "");
	};
	const label: Record<string, string> = { user: "User", developer: "System note", assistant: "Assistant", toolResult: "Tool result" };
	if (messages.some((m) => Array.isArray(m.content) && m.content.some(image))) {
		const blocks: ContentBlockParam[] = [];
		for (const message of messages) {
			if (messages.length > 1) blocks.push({ type: "text", text: `## ${label[message.role] ?? message.role}\n` });
			const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
			for (const block of content) {
				if (image(block)) blocks.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
				else if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
				else if (block.type === "toolCall") blocks.push({ type: "text", text: `[tool call ${block.name} ${JSON.stringify(block.arguments)}]` });
			}
		}
		return blocks;
	}
	const text = (m: Context["messages"][number]): string => {
		if (m.role === "assistant") {
			return (Array.isArray(m.content) ? m.content : [])
				.map((b: any) => b.type === "text" ? b.text : b.type === "toolCall" ? `[tool call ${b.name} ${JSON.stringify(b.arguments ?? {})}]` : "")
				.filter(Boolean).join("\n");
		}
		const content = (m as { content?: unknown }).content;
		return typeof content === "string" ? content : messageContentToText(content as any);
	};
	if (messages.length === 1) return text(messages[0]);
	return messages.map((m) => `## ${label[m.role] ?? m.role}\n${text(m)}`).join("\n\n");
}

function resultErrorText(message: SDKMessage): string {
	if (message.type === "result") {
		const outcome = mapStopReason(message.stop_reason);
		if (outcome.stop === "error" && outcome.reason === "schema_enforcement_failed") return outcome.error;
	}
	const result = message as SDKMessage & { subtype?: string; errors?: unknown; error?: unknown; result?: unknown };
	if (Array.isArray(result.errors) && result.errors.length) return result.errors.map(String).join("\n");
	if (typeof result.error === "string") return result.error;
	if (typeof result.result === "string" && result.result) return result.result;
	return `Claude Code failed: ${result.subtype ?? "unknown result"}`;
}

/** Claude Code flags failures with is_error on a result whose subtype may still be "success". */
function isErrorResult(message: SDKMessage): boolean {
	const r = message as SDKMessage & { subtype?: string; is_error?: boolean };
	return r.subtype !== "success" || r.is_error === true;
}

// OMP replays its last request with maxTokens: 1. Only the owning session's
// exact request tail is a replay, and it can only read a completed mirror.
function readyWarmRecipe(owner: BridgeSession, model: Model<any>): WarmRecipe | undefined {
	const recipe = owner.warmRecipe;
	if (recipe?.model === model.id && !recipe.cancel && !owner.warmBlocked &&
		owner.sessions.get(recipe.sessionKey) === recipe.mirror) return recipe;
	return undefined;
}

function discardWarmRecipe(owner: BridgeSession): void {
	owner.warmRevision++;
	stopWarming(owner);
}

/** Drop the recipe and its refreshes; unlike a discard, the running query may still arm another. */
function stopWarming(owner: BridgeSession): void {
	const recipe = owner.warmRecipe;
	owner.warmRecipe = undefined;
	clearTimeout(recipe?.timer);
	recipe?.cancel?.();
}

/**
 * Clear a session that OMP is closing, but keep its own conversation for the binding that
 * may reopen it. Only this process knows the mirror's ID, and one binding takes it over.
 */
function parkSession(owner: BridgeSession, sessionKey: string | undefined, clear: () => void): void {
	const state = sessionKey === undefined ? undefined : owner.sessions.get(sessionKey);
	if (sessionKey === undefined || !state) return clear();
	const lastCall = owner.lastCalls.get(sessionKey);
	const { warmBlocked } = owner;
	// As after an abort: the interrupted Claude Code process may still be writing the file.
	const interrupted = [...owner.activeQueryContexts].some((active) => active.mirrorSessionId === state.sessionId);
	// Most finished subagents are never messaged again, so refreshing them all costs more than
	// it saves. One that already came back keeps its armed refresh, within the same idle horizon.
	const recipe = owner.warmRecipe;
	const keepWarm = owner.revived && owner.ctx?.agent?.kind === "sub" && !interrupted &&
		owner.startedAtDeparture === mainDepartures && recipe?.timer !== undefined && recipe.mirror === state;
	if (keepWarm) owner.warmRecipe = undefined;
	clear();
	owner.sessions.set(sessionKey, interrupted ? { ...state, needsRebuild: true, forceRotate: true, completed: false } : state);
	if (lastCall) owner.lastCalls.set(sessionKey, lastCall);
	owner.warmBlocked = warmBlocked;
	const replaced = parkedSessions.get(sessionKey);
	if (replaced) discardWarmRecipe(replaced);
	if (keepWarm) owner.warmRecipe = recipe;
	parkedSessions.delete(sessionKey);
	parkedSessions.set(sessionKey, owner);
	if (parkedSessions.size > MAX_PARKED_SESSIONS) {
		const [oldest, dropped] = parkedSessions.entries().next().value!;
		discardWarmRecipe(dropped);
		parkedSessions.delete(oldest);
	}
}

/** Hand a parked conversation to the binding that reopened its OMP session. */
function takeParkedSession(owner: BridgeSession, sessionKey: string | undefined): void {
	const parked = sessionKey === undefined ? undefined : parkedSessions.get(sessionKey);
	if (sessionKey === undefined || !parked) return;
	parkedSessions.delete(sessionKey);
	discardWarmRecipe(parked);
	const state = parked.sessions.get(sessionKey);
	if (!state || owner.sessions.has(sessionKey)) return;
	owner.sessions.set(sessionKey, state);
	const lastCall = parked.lastCalls.get(sessionKey);
	if (lastCall) owner.lastCalls.set(sessionKey, lastCall);
	owner.warmBlocked = parked.warmBlocked;
	owner.revived = true;
	debug(`session_start: resuming parked session ${state.sessionId.slice(0, 8)}`);
}

/** True when OMP's warmer will not refresh this model, so the bridge schedules the refreshes itself. */
function bridgeOwnsWarming(model: Model<any>): boolean {
	const policy = cacheRefreshPolicy.promptCacheRefresh;
	if (!policy) return false;
	try { return policy(model) === undefined; } catch { return false; }
}

/** OMP's Cache Warming setting for this session; its default when unreadable. */
function ompWarmingMode(owner: BridgeSession): unknown {
	try { return owner.settings ? ompSessionSettings.cfgProvidersCacheWarming?.get(owner.settings) ?? "idle" : "idle"; }
	catch { return "idle"; }
}

function ompCacheRetention(owner: BridgeSession): unknown {
	try { return owner.settings && ompSessionSettings.cfgProvidersCacheRetention?.get(owner.settings); }
	catch { return undefined; }
}

/** Arm the next refresh of `recipe`, 90% into its cache lifetime, for at most 30 minutes. */
function scheduleBridgeWarm(owner: BridgeSession, model: Model<any>, recipe: WarmRecipe): void {
	clearTimeout(recipe.timer);
	recipe.timer = undefined;
	if (owner.warmBlocked || owner.warmRecipe !== recipe || !bridgeOwnsWarming(model)) return;
	const delay = warmDelayMs(recipe.ttlMs, Date.now() - recipe.touchedAt);
	if (delay === undefined) return debug("cache-warm(bridge): the cache expires too soon to refresh");
	recipe.waitingSince ??= Date.now();
	if (Date.now() + delay > recipe.waitingSince + MAX_WARMING_AGE_MS) {
		debug("cache-warm(bridge): time limit reached");
		return;
	}
	const timer = setTimeout(() => {
		recipe.timer = undefined;
		void bridgeWarmTick(owner, model, recipe).catch((error) => debug(`cache-warm(bridge): ${errorMessage(error)}`));
	}, delay);
	timer.unref?.();
	recipe.timer = timer;
}

async function bridgeWarmTick(owner: BridgeSession, model: Model<any>, recipe: WarmRecipe): Promise<void> {
	// A closed session has no recipe, unless it was parked with one.
	if (readyWarmRecipe(owner, model) !== recipe) return;
	const mode = ompWarmingMode(owner);
	// "streaming" covers active runs only, so not a settled conversation.
	if (mode !== "idle" && !(mode === "streaming" && recipe.toolWait)) return debug(`cache-warm(bridge): OMP cache warming is ${String(mode)}`);
	if (ompCacheRetention(owner) === "none") return debug("cache-warm(bridge): OMP cache retention is none");
	const { ctx } = owner;
	if (!recipe.toolWait && ctx?.hasPendingMessages?.()) return debug("cache-warm(bridge): the next prompt is already queued");
	// OMP never refreshes a settled subagent: most are not messaged again. One that came back is likely to return.
	if (!recipe.toolWait && ctx?.agent?.kind === "sub" && !owner.revived) return debug("cache-warm(bridge): the subagent has finished");
	// A new turn replaces a settled conversation's recipe, and a tool wait ends with OMP's run, even without the tool's result.
	if (ctx && ctx.isIdle() === recipe.toolWait) return;
	if (ctx?.model && (ctx.model.provider !== PROVIDER_ID || ctx.model.id !== recipe.model)) return debug("cache-warm(bridge): OMP moved to another model");
	// The timer can fire late, as after the machine slept. Refreshing an expired cache would write the whole prompt.
	if (warmDelayMs(recipe.ttlMs, Date.now() - recipe.touchedAt) === undefined || Date.now() > recipe.waitingSince! + MAX_WARMING_AGE_MS) {
		return debug("cache-warm(bridge): the timer fired too late");
	}
	const { settings: providerSettings } = owner.provider;
	const promptTokens = owner.lastCalls.get(recipe.sessionKey)?.prompt ?? 0;
	const breakEven = recipe.onSubscription && providerSettings.cacheWarming !== "omp";
	const economics = { promptTokens, cost: model.cost, refreshOutputTokens: recipe.refreshOutputTokens };
	if (!(recipe.toolWait ? toolWaitWarmWorthIt(economics, recipe.spent, breakEven) : idleWarmWorthIt(economics, breakEven))) {
		return debug(`cache-warm(bridge): not worth it (prompt=${promptTokens}, breakEven=${breakEven}, toolWait=${recipe.toolWait}, spent=$${recipe.spent.toFixed(4)})`);
	}
	const sentAt = Date.now();
	const stream = newAssistantMessageEventStream();
	await runCacheWarm(model, recipe, undefined, stream);
	const result = await stream.result();
	if (result.stopReason !== "stop") return debug(`cache-warm(bridge): stopped (${result.errorMessage ?? result.stopReason})`);
	const { cacheRead, cacheWrite, output, cost } = result.usage;
	if (result.upstreamModel || cacheRead <= cacheWrite) return debug("cache-warm(bridge): the refresh missed the cache");
	recipe.touchedAt = sentAt;
	recipe.refreshOutputTokens = output;
	recipe.spent += cost.total;
	scheduleBridgeWarm(owner, model, recipe);
}

async function runCacheWarm(
	model: Model<any>,
	recipe: WarmRecipe,
	signal: AbortSignal | undefined,
	stream: AssistantMessageEventStream,
): Promise<void> {
	const owner = bridgeSession();
	const { settings: providerSettings } = owner.provider;
	const journal = owner.ctx?.sessionManager;
	const journalId = journal?.getSessionId();
	const leafId = journal?.getLeafId();
	const output = newAssistantOutput(model, "", "stop");
	let sdkQuery: Query | undefined;
	let startedAt: number | undefined;
	let limit: SDKRateLimitInfo | undefined;
	let cancelled = false;
	const close = () => {
		const child = sdkQuery;
		sdkQuery = undefined;
		if (!child) return;
		void child.interrupt().catch(() => {});
		try { child.close(); } catch { /* already closed */ }
	};
	const cancel = () => { cancelled = true; close(); };
	recipe.cancel = cancel;
	owner.stopQueries.add(cancel);
	signal?.addEventListener("abort", cancel, { once: true });
	try {
		signal?.throwIfAborted();
		if (recipe.personality) {
			// A different session can have pruned this content-addressed style.
			// Never refresh with a different system prompt if it can't be restored.
			ensurePersonaStyle(recipe.personality, PERSONA_PLUGIN_DIR);
		}
		const toolContext = new QueryContext();
		toolContext.toolsDisabled = true;
		// Keep the original catalog, system prompt and thinking settings. MCP
		// handlers and hooks deny execution without changing the advertised tools.
		// Each binding owns its mirror ID; the fork must never write to it.
		const started = startQuery({
			prompt: "Prompt-cache refresh sent automatically by the OMP bridge. No reply is needed.",
			options: {
				...recipe.options,
				env: childEnv(runtimeForModel(model, owner.provider), recipe.maxTokens, recipe.mcpTools),
				mcpServers: buildMcpServers(recipe.mcpTools, toolContext),
				hooks: denyToolHooks,
				resume: recipe.mirror.sessionId,
				forkSession: true,
				persistSession: false,
				maxTurns: 1,
				...makeCliDebugOptions("cache-warm"),
			},
		}, recipe.onSubscription && (providerSettings.billing ?? "inherit") === "inherit"
			? "subscription" : providerSettings.billing);
		sdkQuery = started.sdkQuery;
		if (signal?.aborted || cancelled) cancel();
		await started.ready;
		if (cancelled) throw new Error("Operation aborted");
		for await (const message of started.sdkQuery) {
			if (cancelled) break;
			if (message.type === "rate_limit_event") {
				const info = message.rate_limit_info;
				limit = started.reportLimit(info, limit);
				if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
					close();
					throw new Error(EXTRA_USAGE_STOP_MESSAGE);
				}
			} else if (message.type === "stream_event") {
				const event = message.event;
				if (event.type === "message_start" && event.message.usage) {
					noteServedModel(output, event.message.model);
					updateUsage(output, event.message.usage as unknown as Record<string, unknown>, model);
					if (startedAt === undefined) {
						startedAt = Date.now();
						// OMP needs a partial to count usage if the refresh is cancelled.
						stream.push({ type: "start", partial: output });
					}
				} else if (event.type === "message_delta" && event.usage && startedAt !== undefined) {
					updateUsage(output, event.usage as unknown as Record<string, unknown>, model);
				} else if (event.type === "content_block_start" || event.type === "content_block_delta" || event.type === "message_stop") {
					// Close before leaving the iterator; don't await another frame,
					// including a late Extra Usage event or the SDK's result.
					close();
					if (startedAt === undefined) throw new Error("Claude Code returned no cache-refresh usage");
					break;
				}
			} else if (message.type === "system" && message.subtype === "thinking_tokens" && startedAt !== undefined) {
				close(); // Hidden thinking is generation too, without any visible block.
				break;
			} else if (message.type === "assistant" || message.type === "result") {
				close();
				throw new Error(message.type === "result" && isErrorResult(message)
					? resultErrorText(message) : "Claude Code did not stream a cache refresh");
			}
		}
		if (cancelled) throw new Error("Operation aborted");
		if (sdkQuery) throw new Error("Claude Code ended before the cache-refresh cutoff");
	} catch (error) {
		output.stopReason = (cancelled || signal?.aborted) && !isExtraUsage(limit) ? "aborted" : "error";
		output.errorMessage = output.stopReason === "aborted" ? "Operation aborted" : explainRateLimitFailure(errorMessage(error), limit);
	} finally {
		close();
		owner.stopQueries.delete(cancel);
		signal?.removeEventListener("abort", cancel);
		recipe.cancel = undefined;
		// While tools run, OMP journals each result of a batch as it finishes; the open query is still the same.
		const sameJournal = !journal || (journal.getSessionId() === journalId && (recipe.toolWait || journal.getLeafId() === leafId));
		if (!sameJournal) {
			output.stopReason = "aborted";
			output.errorMessage = "Operation aborted";
		}
		if (startedAt !== undefined) {
			const { input, output: generated, cacheRead, cacheWrite } = output.usage;
			debug(`cache-warm: ${output.stopReason} cacheRead=${cacheRead} cacheWrite=${cacheWrite} output=${generated}`);
			recordCall({ ts: startedAt, kind: "warm", model: output.upstreamModel ?? model.id, session: recipe.sessionKey.slice(-8),
				input, output: generated, cacheRead, cacheWrite, ...(output.stopReason === "stop" ? {} : { aborted: true }) },
				sameJournal && owner.warmRecipe === recipe ? recipe.sessionKey : undefined);
		}
		// OMP journals the result against its current leaf. If it moved,
		// keep the charge only in the ledger, including for the partial
		// message OMP retains on cancellation.
		if (!sameJournal) output.usage = emptyUsage();
		markStreamComplete(stream);
		if (output.stopReason === "stop") {
			stream.push({ type: "done", reason: "stop", message: output });
		} else {
			stream.push({ type: "error", reason: output.stopReason === "aborted" ? "aborted" : "error", error: output });
		}
		stream.end();
	}
}

async function runOneShot(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
	maxTokens: number | undefined,
): Promise<void> {
	let sdkQuery: ReturnType<typeof query> | undefined;
	let wasAborted = false;
	let limit: SDKRateLimitInfo | undefined;
	const onAbort = () => {
		wasAborted = true;
		void sdkQuery?.interrupt().catch(() => {});
		try { sdkQuery?.close(); } catch {}
	};
	const owner = bridgeSession();
	const { settings: providerSettings } = owner.provider;
	owner.stopQueries.add(onAbort);
	const usage = new ReplyUsage(model.id);
	const startedAt = Date.now();
	let resultUsage: Record<string, unknown> | undefined;
	const finishUsage = (output: AssistantMessage) => {
		if (usage.total) {
			output.usage = usage.total;
			if (usage.servedModel) output.upstreamModel = usage.servedModel;
			for (const [served, tokens] of usage.byModel()) recordCall({ ts: startedAt, kind: "one-shot", model: served ?? model.id, ...tokens });
		} else if (resultUsage) {
			updateUsage(output, resultUsage, model);
			const { input, output: generated, cacheRead, cacheWrite } = output.usage;
			recordCall({ ts: startedAt, kind: "one-shot", model: model.id, input, output: generated, cacheRead, cacheWrite });
		}
	};

	try {
		const prompt = oneShotPrompt(context.messages);
		if (typeof prompt === "string" && !prompt.trim()) throw new Error("claude-bridge: one-shot call has an empty prompt");
		const cwd = (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
		const runtime = runtimeForModel(model, owner.provider);
		const cliModel = runtime.cliModelId;
		const thinking = planThinking(model, options ?? {});
		const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;
		debug(`one-shot: spawn model=${cliModel} registered=${model.id} msgs=${context.messages.length} effort=${thinking.effort ?? (thinking.disabled ? "off" : "default")} promptLength=${prompt.length}`);

		const started = startQuery({
			prompt: typeof prompt === "string" ? prompt : (async function* () { yield userMessage(prompt); })(),
			options: {
				cwd,
				env: childEnv(runtime, maxTokens),
				tools: [],
				includePartialMessages: true,
				strictMcpConfig: true,
				// The user's settings can hold the login (apiKeyHelper, env). Their hooks have no place here.
				settingSources: ["user"] as SettingSource[],
				settings: { ...claudeSettings({ maxTokens }), disableAllHooks: true },
				skills: [],
				persistSession: false,
				// OMP's own system prompt for this call (e.g. the summarizer's), not the preset.
				systemPrompt: systemPromptText(context.systemPrompt) ?? "",
				model: cliModel,
				maxTurns: 1,
				...thinkingOptions(thinking),
				...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
				...makeCliDebugOptions("one-shot"),
			},
		});
		sdkQuery = started.sdkQuery;

		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}
		await started.ready;

		let assistantText = "";
		let finalText = "";
		let finished = false;
		let stopReason: "stop" | "length" = "stop";
		let assistantStop: string | undefined;
		let continued = false;
		let exhausted = false;
		let errorText: string | undefined;

		for await (const message of sdkQuery) {
			if (wasAborted) break;
			if (message.type === "stream_event" && !message.parent_tool_use_id) {
				usage.observe(message, servingModel(model), calculateCost);
				if (message.event.type === "message_delta" && message.event.delta.stop_reason === "max_tokens") continued = true;
			} else if (message.type === "assistant" && !message.parent_tool_use_id) {
				if (message.error === "max_output_tokens") {
					exhausted = true;
					continue;
				}
				usage.observe(message, servingModel(model), calculateCost);
				assistantStop = message.message.stop_reason ?? assistantStop;
				for (const block of message.message.content) {
					if (block.type === "text") assistantText += block.text;
				}
			} else if (message.type === "system" && message.subtype === "model_refusal_fallback") {
				usage.retrying(message);
			} else if (message.type === "result") {
				logServedContextWindow("one-shot", message, model);
				resultUsage = message.usage as unknown as Record<string, unknown>;
				if (exhausted && message.subtype === "success" && message.is_error) {
					finished = true;
					stopReason = "length";
					break;
				}
				if (isErrorResult(message)) {
					errorText = resultErrorText(message);
					break;
				}
				const outcome = mapStopReason(message.stop_reason ?? assistantStop);
				if (outcome.stop === "error") errorText = outcome.error;
				else if (outcome.stop === "toolUse") errorText = "Claude Code ended the one-shot request without an answer";
				else {
					finished = true;
					stopReason = outcome.stop;
					// After an automatic continuation, result contains only the last fragment.
					if (!continued && message.subtype === "success") finalText = message.result;
				}
			} else if (message.type === "rate_limit_event") {
				const info = message.rate_limit_info;
				limit = started.reportLimit(info, limit);
				if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
					errorText = EXTRA_USAGE_STOP_MESSAGE;
					try { sdkQuery.close(); } catch {}
					break;
				}
			}
		}

		const output = newAssistantOutput(model, "", stopReason);
		finishUsage(output);
		const text = finalText || assistantText;
		if (wasAborted || errorText || !finished || (!text.trim() && stopReason !== "length")) {
			output.stopReason = wasAborted ? "aborted" : "error";
			output.errorMessage = wasAborted ? "Operation aborted" :
				explainRateLimitFailure(errorText ?? (!finished ? INCOMPLETE_STREAM : "Claude Code returned empty text"), limit);
			if (omp.capsSchemaRetries && !wasAborted && errorText === SCHEMA_ERROR) markSchemaFailure(output);
			if (!wasAborted && !finished && !errorText && assistantText) output.content.push({ type: "text", text: assistantText });
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
			return;
		}
		debug(`one-shot: done textLen=${text.length}`);
		stream.push({ type: "start", partial: output });
		emitTextBlock(stream, output, text);
		stream.push({ type: "done", reason: stopReason, message: output });
		stream.end();
	} catch (err) {
		const reason = wasAborted || options?.signal?.aborted ? "aborted" : "error";
		const msg = reason === "aborted" ? "Operation aborted" : explainRateLimitFailure(errorMessage(err), limit);
		const failed = newAssistantOutput(model, "", reason, msg);
		finishUsage(failed);
		stream.push({ type: "error", reason, error: failed });
		stream.end();
	} finally {
		owner.stopQueries.delete(onAbort);
		options?.signal?.removeEventListener("abort", onAbort);
		try { sdkQuery?.close(); } catch {}
	}
}

/** Update the panel and return only the typed event relevant to a stopped query. */
function reportRateLimit(info: SDKRateLimitInfo | undefined, current?: SDKRateLimitInfo): SDKRateLimitInfo | undefined {
	if (!info) return current;
	debug(`rate_limit_event: status=${info.status} window=${info.rateLimitType ?? "-"} resetsAt=${info.resetsAt ?? "-"} utilization=${info.utilization ?? "-"} overage=${isExtraUsage(info)}`);
	const { ctx, rateLimitTracker, provider: { settings: providerSettings } } = bridgeSession();
	const parkedCharge = !ctx && bridgeSession().closed && isExtraUsage(info);
	const notice = rateLimitNotice(info, rateLimitTracker, parkedCharge ? PROVIDER_ID : ctx?.model?.provider);
	if (notice && parkedCharge) {
		const message = `Claude bridge: background subagent cache refresh — ${notice.message}`;
		if (mainSession?.ctx?.ui) mainSession.ctx.ui.notify(message, notice.level);
		else console.warn(message);
	} else if (notice) ctx?.ui?.notify(notice.message, notice.level);
	return nextRateLimitStop(current, info, Boolean(providerSettings.allowExtraUsage));
}

/** Warn that Claude Code retried a refused request on another model, unless `warned` already has `key`. */
function warnRefusal(message: SDKModelRefusalFallbackMessage, warned: Set<string>, key: string): void {
	const { ctx } = bridgeSession();
	// "local" is one of Claude Code's own side questions or subagents. OMP's subagents have no interface.
	if (warned.has(key) || message.direction !== "retry" || message.scope === "local" || ctx?.agent?.kind === "sub") return;
	warned.add(key);
	const refused = claudeModelId(message.original_model) ?? message.original_model;
	const retried = claudeModelId(message.fallback_model) ?? message.fallback_model;
	const category = message.api_refusal_category ? ` (${message.api_refusal_category})` : "";
	ctx?.ui?.notify(`Claude bridge: ${refused} refused a request${category}. Claude Code retried it on ${retried}.`, "warning");
}

// --- Usage ledger (usage-ledger.ts) ---
//
// Every request Claude Code makes for the bridge is written to the ledger. Conversation
// requests are checked against the previous one of the same OMP session, so a cache
// miss inside the cache lifetime is caught with its likeliest cause.

const LEDGER_PATH = join(getAgentDir(), "claude-bridge", "usage-ledger.jsonl");
// Misses this large are worth interrupting for; smaller ones only go to the ledger.
const MISS_NOTIFY_TOKENS = 20_000;

/** What makes up a turn's cached prefix, hashed, so a miss can be traced to what changed. */
function callFingerprint(system: unknown, tools: Tool[], thinking: unknown): Fingerprint {
	const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 12);
	return {
		system: hash(system),
		tools: hash(tools.map((t) => [t.name, t.description, t.parameters])),
		thinking: hash(thinking),
	};
}

/** Ledger an observation; conversation requests also get cache-miss diagnostics. */
function recordCall(entry: LedgerEntry, sessionKey?: string, fingerprint?: Fingerprint, ttlSeconds?: number): void {
	const { ctx, lastCalls, rewrittenSessions, rolledBackSessions, provider: { settings: providerSettings } } = bridgeSession();
	if (sessionKey !== undefined) {
		const prev = lastCalls.get(sessionKey);
		// When Claude Code chooses the lifetime, don't warn beyond a known write.
		const ttl = promptCacheSeconds(providerSettings.promptCacheTtl) ?? prev?.ttlSeconds ?? 300;
		const historyRewritten = entry.kind === "turn" ? rewrittenSessions.get(sessionKey) : undefined;
		if (historyRewritten !== undefined) rewrittenSessions.delete(sessionKey);
		const rolledBack = entry.kind === "turn" ? rolledBackSessions.get(sessionKey) : undefined;
		if (rolledBack !== undefined) rolledBackSessions.delete(sessionKey);
		const miss = detectMiss(prev, { startedAt: entry.ts, model: entry.model, tokens: entry, sync: entry.sync, fingerprint, historyRewritten, rolledBack }, ttl);
		if (miss) entry.miss = miss;
		if (entry.kind !== "warm") {
			lastCalls.delete(sessionKey);
			lastCalls.set(sessionKey, { startedAt: entry.ts, endedAt: Date.now(), prompt: promptTokens(entry), cacheWrite: entry.cacheWrite,
				ttlSeconds: entry.cacheWrite ? ttlSeconds : prev?.ttlSeconds, model: entry.model, fingerprint, sync: entry.sync });
			if (lastCalls.size > 128) {
				const oldest = lastCalls.keys().next().value!;
				lastCalls.delete(oldest);
				rewrittenSessions.delete(oldest);
				rolledBackSessions.delete(oldest);
			}
		} else if (prev?.model === entry.model && !entry.aborted && refreshKeptEntry(prev, entry)) {
			prev.endedAt = Date.now();
		}
	}
	appendLedger(LEDGER_PATH, entry);

	if (entry.miss && !entry.miss.expected) {
		debug(`cache miss: ${entry.kind} ${entry.model} lost=${entry.miss.lost} sync=${entry.sync ?? "-"} cause=${entry.miss.cause}`);
		if (entry.miss.lost >= MISS_NOTIFY_TOKENS) {
			ctx?.ui?.notify(`Claude bridge: cache miss, ${formatTokens(entry.miss.lost)} tokens written again (${entry.miss.cause}). /claude-usage for details.`, "warning");
		}
	}
	if (entry.kind === "unattributed") {
		debug(`main-loop stream difference: ${formatTokens(promptTokens(entry) + entry.output)} tokens`);
	}
}

interface SyncResult {
	sessionId: string | null;
	/** How the session was prepared, for the ledger. */
	path: SyncPath;
	/** Resume `sessionId` as a new session (forkSession): a copy of another key's conversation. */
	fork?: boolean;
	/** With fork: the transcript entry to resume up to (resumeSessionAt). */
	forkAt?: string;
}

/**
 * Ensure the shared session has all messages up to (but not including) the last user message.
 * Returns session ID to resume from, or null if no resume needed.
 */
// Read the session file we just wrote and sanity-check it. Warns instead of
// throwing — CC may be more tolerant than our checks, so a false positive
// shouldn't block the user. Pure logic is in session-verify.js; this wrapper
// fans each warning out to debug log + piUI notify + diagDump.
function verifyWrittenSession(
	jsonlPath: string,
	expectedSessionId: string,
	expectedRecordCount: number,
	cwd: string,
): void {
	const warnings = _verifyWrittenSession(jsonlPath, expectedSessionId, expectedRecordCount);
	for (const msg of warnings) {
		debug(`WARNING session verify: ${msg}`);
		bridgeSession().ctx?.ui?.notify(
			`Session file issue: ${msg}\n` +
			`cwd=${cwd} realpath=${safeRealpath(cwd)} CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"}\n` +
			`Please report it at ${ISSUES_URL}` +
			(DEBUG ? ` and attach ${DEBUG_LOG_PATH}` : ` (rerun with CLAUDE_BRIDGE_DEBUG=1 to capture a debug log)`),
			"warning",
		);
		diagDump("session_verify_fail", { msg, jsonlPath, cwd, realpath: safeRealpath(cwd), claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null });
	}
}

function safeRealpath(p: string): string {
	try { return realpathSync(p); } catch (e) { return `<failed: ${(e as Error).message}>`; }
}

// Diagnostic snapshot of where a session file was just written. Catches the
// class of bugs where pi writes to ~/.claude/projects/<X> but CC SDK reads
// from ~/.claude/projects/<Y> (symlinks, CLAUDE_CONFIG_DIR, hash mismatch).
function debugSessionPaths(label: string, cwd: string, jsonlPath: string): void {
	const realCwd = safeRealpath(cwd);
	let fileSize: number | null = null;
	let fileExists = false;
	try {
		const st = statSync(jsonlPath);
		fileExists = true;
		fileSize = st.size;
	} catch { /* file may not exist yet */ }
	debug(`${label}: cwd=${cwd}`);
	if (realCwd !== cwd) debug(`${label}: realpath(cwd)=${realCwd} (DIFFERS — symlink-resolved path is what CC SDK uses)`);
	debug(`${label}: jsonlPath=${jsonlPath}`);
	debug(`${label}: fileExists=${fileExists}${fileSize != null ? ` size=${fileSize}` : ""}`);
	debug(`${label}: env.CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"} HOME=${process.env.HOME ?? "(unset)"}`);
}

// Two semantic paths:
//   REUSE — pi's history is in sync with the existing sharedSession (or drifted
//     only by the trailing final-assistant message that pi appends after
//     streamSimple returns, which CC's own persisted session already has).
//     Returns the existing sessionId. Keeps CC's prompt cache warm.
//   REBUILD — no session yet, or pi's history has diverged (non-trailing
//     missed messages, e.g. another provider took a turn). Wipes the existing
//     session file (if any) and writes a fresh one containing all prior
//     messages, reusing the same sessionId across rebuilds so UUIDs stay
//     stable for the lifetime of pi's session.
//
// Why a full rebuild rather than patching:
//   Injecting deltas into an existing session creates a branch that CC's
//   --resume doesn't follow (documented attempt prior to this). A complete
//   overwrite at the same path is simpler and correct.
//
// Why reuse the sessionId across rebuilds:
//   CC re-reads the JSONL on every --resume call — no in-process UUID
//   caching. Validated in tests/exp-session-clear.mjs, including the case
//   where CC had appended its own tool_use/tool_result records between
//   rebuilds. Preserving the UUID means stable log correlation across
//   provider switches and no orphaned session files.
//
// Log strings still say "Case 1/2/3/4" so existing diagnostics (int-cache.sh,
// int-session-resume.mjs) keep grepping the same anchors.
function syncSharedSession(
	messages: Context["messages"],
	cwd: string,
	customToolNameToSdk?: Map<string, string>,
	modelId?: string,
	key: string = DEFAULT_SESSION_KEY,
	replaceActiveQuery = false,
	history = messages.map(messageFingerprint),
	forkSource?: SessionState,
	// Where the prompt sent with this resume starts. A provider turn sends the whole
	// trailing run of user input; AskClaude appends exactly one delegated prompt.
	promptStart = trailingPromptStart(messages, true),
	// The conversation a side request carries. Its own mirror starts as a copy of this one.
	branchSource?: SessionState,
): SyncResult {
	const slot = sessionSlot(key);
	const last = messages[messages.length - 1];
	// A replacement or retry can start after a tool result rather than a prompt.
	// All the completed results must be in the resumed mirror.
	const priorMessages = last?.role === "toolResult" || (replaceActiveQuery && last?.role !== "user" && last?.role !== "developer")
		? messages : messages.slice(0, promptStart);
	if (slot.s && slot.s.cwd !== cwd) {
		const { sessionId, cwd: previousCwd, outputIds } = slot.s;
		slot.s = null;
		// Nothing else would delete an aside's own copy.
		if (isSideConversation(key)) removeMirror(sessionId, previousCwd, outputIds);
	}
	if (slot.s && !replaceActiveQuery) {
		const { textReplay, completed, needsRebuild } = slot.s;
		if (textReplay && completed && !needsRebuild && priorMessages.length === textReplay.at + 1 &&
			textReplay.replies.includes(history[textReplay.at]) && historyMatches(slot.s.history, history, textReplay.at)) {
			// Claude's session also holds the turn's thinking and tool rounds. Keep them: they are in the cache.
			slot.s = { ...slot.s, cursor: priorMessages.length, history, finalAssistant: undefined };
		}
		const state = slot.s;
		if (priorMessages.length < state.cursor ||
			!historyMatches(state.history, history, state.cursor) ||
			(state.finalAssistant !== undefined &&
				(priorMessages.length === state.cursor || !replyMatches(state.finalAssistant, history[state.cursor])))) {
			slot.s = { ...state, needsRebuild: true, cleanBytes: undefined, cleanCursor: undefined, toolRounds: undefined, completed: false };
			const { lastCalls, rewrittenSessions } = bridgeSession();
			if (lastCalls.has(key)) rewrittenSessions.set(key, "OMP changed the outbound conversation history");
		}
	}
	let bytes: number | undefined;
	if (slot.s) {
		bytes = sessionFileBytes(slot.s.sessionId, cwd);
		if (bytes === undefined) {
			// Keep an interrupted ID so clean-start recovery still rotates it.
			slot.s = { ...slot.s, needsRebuild: true, completed: false, cleanBytes: undefined, cleanCursor: undefined, toolRounds: undefined };
		}
	}

	// REUSE path
	//
	// Guard on priorMessages.length >= cursor: a shorter incoming context cannot
	// be a continuation of the cached session. This is the general invariant for
	// pi-side history rewrites such as /compact and session_tree: without it,
	// missed = [].slice(cursor) can falsely hit REUSE and resume an unrelated
	// longer CC session. See issue #25.
	if (!replaceActiveQuery && slot.s && !slot.s.needsRebuild && priorMessages.length >= slot.s.cursor) {
		const missed = priorMessages.slice(slot.s.cursor);
		const trailingAssistantOnly =
			Boolean(slot.s.completed) && missed.length === 1 && (missed[0] as { role?: string }).role === "assistant";
		if (missed.length === 0 || trailingAssistantOnly) {
			slot.s = {
				...slot.s, cursor: priorMessages.length, cwd, history, finalAssistant: undefined, finalUuid: undefined, textReplay: undefined,
				cleanBytes: bytes, cleanCursor: priorMessages.length, toolRounds: undefined, completed: false,
			};
			debug(`Case 3: ${trailingAssistantOnly ? "advanced cursor past trailing assistant, " : ""}resuming session ${slot.s.sessionId.slice(0, 8)}, cursor=${slot.s.cursor}`);
			debug(`syncResult: path=reuse sessionId=${slot.s.sessionId} cursor=${slot.s.cursor}`);
			return { sessionId: slot.s.sessionId, path: "reuse" };
		}
	}

	// EXTEND path: OMP's history before `cursor` is unchanged (no compaction or
	// tree move), so keep CC's own records for it and convert only the rest.
	if (!replaceActiveQuery && slot.s && priorMessages.length >= slot.s.cursor) {
		const extended = extendCleanSession(slot, key, priorMessages, cwd, history, customToolNameToSdk, modelId);
		if (extended) return extended;
	}

	// FORK path: a new key whose conversation is another key's completed turn
	// (OMP's Auto-Learn capture runs on a copy of the main conversation and
	// passes the main session as its promptCacheKey). Resuming that session as a
	// fork keeps Claude Code's own records, so the copy reads the cached prefix
	// instead of writing the whole conversation again. The fork is one-off: a key
	// that keeps talking rebuilds on its next turn.
	if (!replaceActiveQuery && !slot.s && forkSource?.completed && !forkSource.needsRebuild &&
		forkSource.cwd === cwd && forkSource.finalAssistant !== undefined && forkSource.finalUuid !== undefined &&
		priorMessages.length === forkSource.cursor + 1 && replyMatches(forkSource.finalAssistant, history[forkSource.cursor]) &&
		historyMatches(forkSource.history, history, forkSource.cursor) &&
		sessionFileHasEntry(forkSource.sessionId, cwd, forkSource.finalUuid)) {
		debug(`syncResult: path=fork from=${forkSource.sessionId.slice(0, 8)} priors=${priorMessages.length}`);
		return { sessionId: forkSource.sessionId, path: "fork", fork: true, forkAt: forkSource.finalUuid };
	}

	// BRANCH path: a side request's first turn. Unlike FORK it also works while the main
	// query runs, takes messages Claude Code hasn't written, and leaves a mirror that
	// follow-ups can resume.
	if (!replaceActiveQuery && !slot.s && branchSource && branchSource.cwd === cwd) {
		const branched = branchMainSession(slot, branchSource, priorMessages, cwd, history, customToolNameToSdk, modelId);
		if (branched) return branched;
	}

	// REBUILD path
	// A closing SDK process may still append to the old mirror.
	if (priorMessages.length === 0) {
		debug(`Case 1: clean start, ${messages.length} total messages`);
		return { sessionId: null, path: "clean-start" };
	}
	const previousSessionId = slot.s?.sessionId;
	const previousCursor = slot.s?.cursor ?? 0;
	// preserveId: rebuild in place (deleteSession + createSession with the
	// existing UUID), so prompt-cache UUIDs stay stable for log correlation
	// and for any tools that key off them. Skipped only when there's a
	// concurrent writer we shouldn't race — see forceRotate docs above.
	const preserveId = previousSessionId !== undefined && !slot.s?.forceRotate && !replaceActiveQuery;
	// A cold owner never adopts an ID another process might still be writing.
	const targetId = preserveId ? previousSessionId : undefined;
	const configDir = getEnvValue(process.env, "CLAUDE_CONFIG_DIR");
	const replacedIds = slot.s?.outputIds;
	if (targetId) {
		// Wipe prior jsonl + companion dir (no-op if nothing to wipe). A /btw copy may point into the directory.
		if (outputsInUse(targetId)) rmSync(sessionPath(targetId, cwd), { force: true });
		else deleteSession(targetId, cwd, configDir);
	}
	const session = createSession({
		projectPath: cwd,
		claudeDir: configDir,
		...(targetId ? { sessionId: targetId } : {}),
		...(modelId ? { model: modelId } : {}),
	});
	convertAndImportMessages(session, priorMessages, customToolNameToSdk, modelId);
	if (!session.messages.length) return { sessionId: null, path: "clean-start" };
	writeNewMirror(session);
	verifyWrittenSession(session.jsonlPath, session.sessionId, session.messages.length, cwd);
	slot.s = { sessionId: session.sessionId, cursor: priorMessages.length, cwd, history, cleanBytes: sessionFileBytes(session.sessionId, cwd), cleanCursor: priorMessages.length };
	// Records converted from OMP's history hold every output in full.
	if (previousSessionId && !preserveId && !replaceActiveQuery) removeMirror(previousSessionId, cwd, replacedIds);
	else releaseOutputs(replacedIds, cwd);
	if (previousSessionId === undefined) {
		debug(`Case 2: first turn with ${priorMessages.length} prior messages → session ${session.sessionId.slice(0, 8)}, ${session.messages.length} records`);
	} else if (preserveId) {
		const missedCount = priorMessages.length - previousCursor;
		debug(`Case 4: ${missedCount} missed messages, ${priorMessages.length} total → rewrote session ${session.sessionId.slice(0, 8)} (same id), ${session.messages.length} records`);
	} else {
		debug(`Case 4 post-abort: ${priorMessages.length} total → new session ${session.sessionId.slice(0, 8)} (was ${previousSessionId.slice(0, 8)}, rotated to avoid race with orphan writer), ${session.messages.length} records`);
	}
	debugSessionPaths(`${session.sessionId.slice(0, 8)}`, cwd, session.jsonlPath);
	debug(`syncResult: path=rebuild sessionId=${session.sessionId} priors=${priorMessages.length} ${previousSessionId === undefined ? "first" : preserveId ? "preserved" : "rotated-post-abort"}`);
	return { sessionId: session.sessionId, path: "rebuild" };
}

/** Converts the messages after the records a session keeps, honoring history rewrites marked before them. */
function tailImporter(priorMessages: Context["messages"], customToolNameToSdk?: Map<string, string>, modelId?: string) {
	return (session: Session, tail: Context["messages"], answeredResults: Context["messages"] = []): void => {
		if (!tail.length) return;
		let rewriteAt = -Infinity;
		const tailSet = new Set<unknown>(tail);
		for (const msg of priorMessages) {
			if (tailSet.has(msg)) continue;
			const marker = thinkingRewriteAt(msg);
			if (marker !== undefined) rewriteAt = Math.max(rewriteAt, marker);
		}
		for (const msg of answeredResults) {
			const marker = thinkingRewriteAt(msg);
			if (marker !== undefined) rewriteAt = Math.max(rewriteAt, marker);
		}
		convertAndImportMessages(session, tail, customToolNameToSdk, modelId, rewriteAt);
	};
}

/** BRANCH path wrapper: see session-extend.ts. Falls back to a rebuild on any failure. */
function branchMainSession(
	slot: { s: SessionState | null },
	main: SessionState,
	priorMessages: Context["messages"],
	cwd: string,
	history: readonly string[],
	customToolNameToSdk?: Map<string, string>,
	modelId?: string,
): SyncResult | undefined {
	if (priorMessages.length < main.cursor || !historyMatches(main.history, history, main.cursor)) return undefined;
	// The round a yield ended on is recorded before its reply is in the history: compare it here.
	if (!main.completed && main.finalAssistant !== undefined && !replyMatches(main.finalAssistant, history[main.cursor])) return undefined;
	try {
		const answered = main.completed && !main.needsRebuild && priorMessages.length > main.cursor && replyMatches(main.finalAssistant, history[main.cursor]);
		const result = _branchSession({ ...main, finalUuid: answered ? main.finalUuid : undefined }, priorMessages, cwd, tailImporter(priorMessages, customToolNameToSdk, modelId));
		if (!result) return undefined;
		verifyWrittenSession(sessionPath(result.sessionId, cwd), result.sessionId, result.totalRecords, cwd);
		slot.s = { sessionId: result.sessionId, cursor: priorMessages.length, cwd, history, cleanBytes: result.cleanBytes, cleanCursor: priorMessages.length };
		slot.s.recordedPrompt = main.recordedPrompt;
		slot.s.outputIds = withOutputs(main.outputIds, main.sessionId, cwd);
		debug(`syncResult: path=fork sessionId=${result.sessionId.slice(0, 8)} from=${main.sessionId.slice(0, 8)} kept=${result.keptRecords} records, converted ${result.convertedMessages} msgs`);
		return { sessionId: result.sessionId, path: "fork" };
	} catch {
		debug("branchMainSession failed, falling back to a full rebuild");
		return undefined;
	}
}

/** EXTEND path wrapper: see session-extend.ts. Falls back to a rebuild on any failure. */
function extendCleanSession(
	slot: { s: SessionState | null },
	sessionKey: string,
	priorMessages: Context["messages"],
	cwd: string,
	history: readonly string[],
	customToolNameToSdk?: Map<string, string>,
	modelId?: string,
): SyncResult | undefined {
	const state = slot.s;
	if (!state) return undefined;
	try {
		const result = _extendCleanSession(state, priorMessages, cwd, tailImporter(priorMessages, customToolNameToSdk, modelId));
		if (!result) return undefined;
		verifyWrittenSession(sessionPath(result.sessionId, cwd), result.sessionId, result.totalRecords, cwd);
		slot.s = { sessionId: result.sessionId, cursor: priorMessages.length, cwd, history, cleanBytes: result.cleanBytes, cleanCursor: priorMessages.length };
		slot.s.recordedPrompt = state.recordedPrompt;
		const rotated = result.sessionId !== state.sessionId;
		slot.s.outputIds = rotated ? withOutputs(state.outputIds, state.sessionId, cwd) : state.outputIds;
		if (rotated) removeMirror(state.sessionId, cwd);
		const { lastCalls, rolledBackSessions } = bridgeSession();
		if (lastCalls.has(sessionKey) && (!state.completed || state.needsRebuild)) rolledBackSessions.set(sessionKey, result.convertedMessages);
		debug(`syncResult: path=extend sessionId=${result.sessionId.slice(0, 8)} kept=${result.keptRecords} records, converted ${result.convertedMessages} msgs${result.sessionId !== state.sessionId ? ` (rotated from ${state.sessionId.slice(0, 8)})` : ""}`);
		return { sessionId: result.sessionId, path: "extend" };
	} catch (e) {
		debug("extendCleanSession failed, falling back to a full rebuild");
		return undefined;
	}
}

/** `ids` plus `sessionId`, if Claude Code saved anything beside that session: copied records may point to it. */
function withOutputs(ids: readonly string[] | undefined, sessionId: string, cwd: string): readonly string[] | undefined {
	return existsSync(sessionPath(sessionId, cwd).replace(/\.jsonl$/, "")) ? [...ids ?? [], sessionId] : ids;
}

/** Whether another conversation's records may point into this session's directory. */
function outputsInUse(sessionId: string): boolean {
	return [...bridgeSession().sessions.values()].some((state) => state.outputIds?.includes(sessionId));
}

/** Delete the directories of replaced mirrors that no conversation's records need any more. */
function releaseOutputs(sessionIds: readonly string[] = [], cwd: string): void {
	for (const sessionId of sessionIds) {
		if (existsSync(sessionPath(sessionId, cwd)) || outputsInUse(sessionId)) continue;
		try {
			deleteSession(sessionId, cwd, getEnvValue(process.env, "CLAUDE_CONFIG_DIR"));
		} catch {
			debug(`could not remove the directory of mirror ${sessionId.slice(0, 8)}`);
		}
	}
}

/** Delete a bridge-owned mirror after its SDK consumer has settled. A closing Claude Code process can
 * still append to it, which creates the file again, so look twice more. Its directory stays while
 * other records may point into it. `outputIds` are the dropped conversation's earlier directories. */
function removeMirror(sessionId: string, cwd: string, outputIds?: readonly string[]): void {
	const { sessions } = bridgeSession();
	const configDir = getEnvValue(process.env, "CLAUDE_CONFIG_DIR");
	// Decided once: a later look must not take the directory from records that left the map since.
	const keepDirectory = outputsInUse(sessionId);
	// Windows can keep the file busy briefly after the SDK closes the process.
	const delays = [100, 300, 1000];
	const again = [1000, 5000];
	const attempt = (retry: number, check = 0): void => {
		if ((retry > 0 || check > 0) && [...sessions.values()].some((state) => state.sessionId === sessionId)) return;
		try {
			if (keepDirectory) rmSync(sessionPath(sessionId, cwd), { force: true });
			else deleteSession(sessionId, cwd, configDir);
			if (check < again.length) setTimeout(() => attempt(0, check + 1), again[check]).unref();
		} catch {
			if (retry < delays.length) setTimeout(() => attempt(retry + 1, check), delays[retry]).unref();
			else debug(`could not remove temporary mirror ${sessionId.slice(0, 8)}`);
		}
	};
	attempt(0);
	releaseOutputs(outputIds, cwd);
}

/**
 * Note a tool round of the running query, so a rollback after an abort can keep
 * Claude Code's records through it: see latestRoundOnDisk. Claude Code may not
 * have written the round's records yet, so the file is only read on rollback.
 */
function recordToolRound(slot: SessionSlot, queryCtx: QueryContext, messages: Context["messages"], results: McpResult[]): void {
	const state = slot.s;
	if (!state || state.sessionId !== queryCtx.mirrorSessionId || state.needsRebuild || state.completed) return;
	if (state.cleanBytes === undefined || state.cleanCursor === undefined) return;
	let cursor = messages.length;
	while (cursor > 0 && messages[cursor - 1].role !== "assistant") cursor--;
	const toolUseIds = results.map((r) => r.toolCallId).filter((id): id is string => Boolean(id));
	if (cursor <= state.cleanCursor || toolUseIds.length === 0) return;
	const end = messages.slice(cursor).every((m) => m.role === "toolResult") ? messages.length : undefined;
	slot.s = { ...state, toolRounds: [...(state.toolRounds ?? []), { cursor, toolUseIds, end }] };
}

// The reason OMP gives the abort that follows an accepted `yield`: the run is over, not interrupted.
const TERMINAL_RESULT_ABORT = Symbol.for("pi-agent-core.terminal-tool-result");

/**
 * Note the tool round OMP ended the run on. Its results never come back to the query: the next request
 * brings them from OMP, to follow Claude Code's records of the calls.
 */
function recordFinalRound(slot: SessionSlot, queryCtx: QueryContext): void {
	const state = slot.s;
	if (!state || state.sessionId !== queryCtx.mirrorSessionId || state.needsRebuild || state.completed) return;
	if (state.cleanBytes === undefined || queryCtx.turnToolCallIds.length === 0) return;
	// As after delivered results: the next request must still hold this history and this reply.
	const cursor = queryCtx.history.length;
	slot.s = {
		...state, cursor, history: queryCtx.history, finalAssistant: queryCtx.toolAssistant,
		toolRounds: [...(state.toolRounds ?? []), { cursor: cursor + 1, toolUseIds: [...queryCtx.turnToolCallIds] }],
	};
}

// @internal
export const __test = {
	getSharedSession(key: string = DEFAULT_SESSION_KEY) {
		return (lastDetachedSession ?? bridgeSession()).sessions.get(key) ?? null;
	},
	syncSharedSession,
	processStreamEvent,
	deliverToolResults,
};

// --- Provider helpers: tool name mapping ---

function mapToolName(name: string, customToolNameToPi?: Map<string, string>): string {
	const normalized = name.toLowerCase();
	const builtin = SDK_TO_PI_TOOL_NAME[normalized];
	if (builtin) return builtin;
	if (customToolNameToPi) {
		const mapped = customToolNameToPi.get(name) ?? customToolNameToPi.get(normalized);
		if (mapped) return mapped;
	}
	if (normalized.startsWith(MCP_TOOL_PREFIX)) return name.slice(MCP_TOOL_PREFIX.length);
	return name;
}

// Renames for Claude Code SDK param names that differ from pi's native names.
// Keys not listed here pass through unchanged, so new pi params work automatically.
const SDK_KEY_RENAMES: Record<string, Record<string, string>> = {
	read:  { file_path: "path" },
	write: { file_path: "path" },
	edit:  { file_path: "path", old_string: "oldText", new_string: "newText", old_text: "oldText", new_text: "newText" },
};
const kSdkToolName = Symbol("sdkToolName");

// Map native SDK keys only. Namespaced MCP calls already use the OMP tool schema.
// OMP's prepareArguments handles any further structural transforms (e.g. edit).
function mapToolArgs(
	sdkToolName: string, args: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const input = args ?? {};
	const renames = SDK_KEY_RENAMES[sdkToolName.toLowerCase()];
	if (!renames) return input;
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		const piKey = renames[key] ?? key;
		if (!(piKey in result)) result[piKey] = value; // first alias wins
	}
	// No injected bash timeout: OMP 18's bash applies its own default, and a value
	// written into the stored args made every rebuilt session miss the prompt cache.
	return result;
}

// --- Provider helpers: tool resolution ---

// --- Provider helpers: tool bridge ---

// --- Query state ---
// QueryContext lives in query-state.js so tests can import it without
// activating the extension.

function contextForToolResults(sessionKey: string, ids: ReadonlySet<string> | undefined): QueryContext | undefined {
	if (!ids) return undefined;
	for (const queryCtx of bridgeSession().activeQueryContexts) {
		if (queryCtx.sessionKey === sessionKey && queryCtx.turnToolCallIds.length === ids.size &&
			queryCtx.turnToolCallIds.every((id) => ids.has(id))) return queryCtx;
	}
	return undefined;
}

function resolveMcpTools(context: Context, excludeToolName?: string): {
	mcpTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const mcpTools: Tool[] = [];
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();

	if (!context.tools) return { mcpTools, customToolNameToSdk, customToolNameToPi };

	for (const tool of context.tools) {
		if (tool.name === excludeToolName) continue;
		const sdkName = `${MCP_TOOL_PREFIX}${tool.name}`;
		mcpTools.push(tool);
		customToolNameToSdk.set(tool.name, sdkName);
		customToolNameToSdk.set(tool.name.toLowerCase(), sdkName);
		customToolNameToPi.set(sdkName, tool.name);
		customToolNameToPi.set(sdkName.toLowerCase(), tool.name);
	}

	return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

// Creates an MCP server that bridges pi tools to the SDK. Each tool handler
// blocks on a Promise until pi delivers the tool result via streamSimple.
// Handlers are assigned toolCallIds from turnToolCallIds (populated when the SDK
// emits tool_use blocks). Results are matched by ID, not position.
// Handlers close over the captured `queryCtx`, ensuring they operate on the
// correct query's state while multiple queries run concurrently.
const SIDE_TOOL_ERROR = "Tools are not available for this side request";
const WITHDRAWN_TOOL_CALL: McpResult = { isError: true, content: [{ type: "text", text: "This tool call was withdrawn" }] };
const denyToolHooks = {
	PreToolUse: [{ hooks: [async () => ({
		hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: SIDE_TOOL_ERROR },
	})] }],
};

const callKey = (name: string, input: unknown) => JSON.stringify([name, input ?? {}], canonicalObjectKeys);

/**
 * The call a starting handler belongs to. MCP doesn't say, and Claude Code can start calls in another
 * order or leave one out (a hook denied it), so match by tool and input. Equal calls are interchangeable.
 */
function claimToolCall(c: QueryContext, name: string, input: unknown): string | undefined {
	// These are MCP arguments, not native Claude Code aliases. A late handler for
	// a withdrawn call must never consume a different call's result.
	const key = callKey(name, input);
	// A non-streamed batch can arrive one call per message, with the SDK
	// starting the handlers only after it has emitted the whole batch.
	for (const pending of c.pendingResults.keys()) {
		if (c.toolCallKeys.get(pending) === key) return pending;
	}
	const id = c.turnToolCallIds.find((candidate) => {
		if (c.claimedToolCallIds.has(candidate)) return false;
		const saved = c.toolCallKeys.get(candidate);
		if (saved !== undefined) return saved === key;
		// A handler can start before finishToolBatch stores the keys.
		const block = c.turnOutput?.content.find((b) => b.type === "toolCall" && b.id === candidate);
		return block?.type === "toolCall" && callKey(block.name, block.arguments) === key;
	});
	if (id) c.claimedToolCallIds.add(id);
	return id;
}

/** Start Claude Code on the unanswered prompt at the end of the resumed transcript. */
function continueOpenTurn(options: NonNullable<Parameters<typeof query>[0]["options"]>, env: NodeJS.ProcessEnv): typeof options {
	return {
		...options,
		env: { ...env, CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1", CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "0" },
		// Such a turn begins during startup. Without this, Claude Code doesn't count on the tools yet and tells
		// Claude that it has none.
		...(options.mcpServers ? { extraArgs: { ...options.extraArgs, "mcp-config": JSON.stringify({
			mcpServers: { [MCP_SERVER_NAME]: { type: "sdk", name: MCP_SERVER_NAME } },
		}) } } : {}),
	};
}

function buildMcpServers(tools: Tool[], queryCtx: QueryContext): Record<string, McpSdkServerConfigWithInstance> | undefined {
	if (!tools.length) return undefined;
	const mcpTools = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		// Project root intersections for Claude's tools/list; OMP still
		// validates calls against the original schema.
		inputSchema: jsonSchemaToZodSchema(tool.parameters && "allOf" in tool.parameters && Array.isArray(tool.parameters.allOf)
			? normalizeAnthropicToolSchema(tool.parameters) : tool.parameters),
		handler: async (input: unknown): Promise<McpResult> => {
			if (queryCtx.toolsDisabled) return { isError: true, content: [{ type: "text", text: SIDE_TOOL_ERROR }] };
			if (queryCtx.autoLearnCapture && !isCaptureTool(tool.name)) {
				return { isError: true, content: [{ type: "text", text: CAPTURE_TOOL_ERROR }] };
			}
			const toolCallId = claimToolCall(queryCtx, tool.name, input);
			if (!toolCallId) return WITHDRAWN_TOOL_CALL;
			if (queryCtx.awaitingHook) {
				queryCtx.awaitingHook = false;
				finishToolBatch(queryCtx);
			}
			if (queryCtx.pendingResults.has(toolCallId)) {
				const result = queryCtx.pendingResults.get(toolCallId)!;
				queryCtx.pendingResults.delete(toolCallId);
				queryCtx.toolCallKeys.delete(toolCallId);
				if (queryCtx.turnToolCallIds.includes(toolCallId)) queryCtx.claimedToolCallIds.add(toolCallId);
				debug(`mcp handler: ${tool.name} [${toolCallId}] → resolved from queue (${queryCtx.pendingResults.size} remaining)`);
				return result;
			}
			debug(`mcp handler: ${tool.name} [${toolCallId}] → waiting`);
			return new Promise<McpResult>((resolve) => {
				queryCtx.pendingToolCalls.set(toolCallId, { toolName: tool.name, resolve });
			});
		},
	}));
	const server = createSdkMcpServer({ name: MCP_SERVER_NAME, version: "1.0.0", tools: mcpTools });
	return { [MCP_SERVER_NAME]: server };
}

// --- Usage helpers ---

// Prices with OMP's own calculator (the one every other model's footer uses), so the
// catalog's long-context tiers and cache-write TTLs apply here too.
/** Prices a response by the model that served it, or by the requested one when that model has no known price. */
function servingModel(model: Model<any>): (served: string | undefined) => Model<any> {
	return (served) => {
		if (!served) return model;
		const cost = bridgeSession().provider.prices.get(served);
		if (cost) return { ...model, id: served, cost };
		debug(`usage: no list price for served model ${served}; pricing it as ${model.id}`);
		return model;
	};
}

function updateUsage(output: AssistantMessage, usage: Record<string, unknown>, model: Model<any>): void {
	applyClaudeUsage(output.usage, usage, servingModel(model)(output.upstreamModel), calculateCost);
	logUsage(output, model);
}

function logUsage(output: AssistantMessage, model: Model<any>): void {
	if (!DEBUG) return;
	const reasoning = output.usage.reasoningTokens;
	const promptTokens = output.usage.input + output.usage.cacheRead + output.usage.cacheWrite;
	const cachePct = promptTokens > 0 ? Math.round(output.usage.cacheRead / promptTokens * 100) : 0;
	const reasoningText = reasoning != null ? ` reasoning=${reasoning}` : "";
	debug(`usage: in=${output.usage.input} out=${output.usage.output} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite} total=${output.usage.totalTokens}${reasoningText} cachePct=${cachePct}% model=${model.id}`);
}

// Log the *served* context window reported by an SDK result message
// (modelUsage[id].contextWindow), which can differ from the window pi
// registered (model.contextWindow) when the runtime entitlement doesn't
// match the docs — e.g. bare Opus served 200K on Pro, or [1m] not honored.
// The result message's modelUsage is otherwise discarded; this makes the
// gap observable. See issue #18.
function logServedContextWindow(label: string, message: SDKMessage, model: Model<any>): void {
	const modelUsage = (message as any).modelUsage as Record<string, { contextWindow?: number; maxOutputTokens?: number }> | undefined;
	if (!modelUsage) return;
	for (const [k, v] of Object.entries(modelUsage)) {
		debug(`${label}: served contextWindow=${v.contextWindow ?? "?"} maxOutputTokens=${v.maxOutputTokens ?? "?"} servedModel=${k} registered=${model.contextWindow}`);
	}
}

// --- Provider helpers: misc ---

const omp = ompFeatures(OMP_VERSION);

const SCHEMA_ERROR = "Claude Code could not satisfy the output or tool schema; the response was discarded.";

type Outcome = { stop: "stop" | "length" | "toolUse" } | { stop: "error"; error: string; reason: "schema_enforcement_failed" | "refusal" };

// OMP owns the retry budget and decides whether an earlier reply makes replay unsafe.
function markSchemaFailure(output: AssistantMessage): void {
	output.stopDetails = { type: "schema_enforcement_failed" };
	output.errorId = AIError.create(AIError.Flag.ProviderFinishError);
}

function mapStopReason(reason: string | null | undefined): Outcome {
	switch (reason) {
		case "tool_use": return { stop: "toolUse" };
		case "max_tokens":
		case "model_context_window_exceeded": return { stop: "length" };
		case "schema_enforcement_failed":
			return { stop: "error", error: SCHEMA_ERROR, reason };
		case "refusal": return { stop: "error", error: "Claude Code refused the request", reason };
		default: return { stop: "stop" };
	}
}

function setTurnStop(c: QueryContext, reason: string): void {
	const outcome = mapStopReason(reason);
	c.turnOutput!.stopReason = outcome.stop;
	if (outcome.stop === "error") {
		c.failedResponse = outcome.reason;
		c.resultError = outcome.error;
	}
}

function emitTextBlock(stream: AssistantMessageEventStream, output: AssistantMessage, text: string): void {
	if (!text) return;
	const contentIndex = output.content.length;
	output.content.push({ type: "text", text });
	stream.push({ type: "text_start", contentIndex, partial: output });
	stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
	stream.push({ type: "text_end", contentIndex, content: text, partial: output });
}

const REPLACEMENT_MISMATCH = "Claude Code replaced a cut-off reply after streaming different text; the partial reply is not final.";

function visibleText(message: AssistantMessage): string {
	return message.content.map((block) => block.type === "text" ? block.text : "").join("");
}

function responseText(c: QueryContext): string {
	let text = "";
	for (let i = c.responseStart; i < c.turnBlocks.length; i++) {
		const block = c.turnBlocks[i];
		if (block.type === "text") text += block.text;
	}
	return text;
}

/**
 * Keep only the blocks that pass. OMP rebuilds the reply from the events it was sent, so a block
 * removed silently comes back in OMP's final reply, a removed tool call still runs, and later
 * content indexes point at the wrong blocks. A repeated `start` makes OMP begin again with nothing,
 * so send it what is left. Redacted thinking and `fallback` blocks have no stream events.
 */
function withdrawBlocks(c: QueryContext, keep: (block: AssistantMessage["content"][number], index: number) => boolean): void {
	const output = c.turnOutput!;
	const shown = output.content.length;
	output.content = output.content.filter(keep);
	if (!c.turnStarted || output.content.length === shown) return;
	const stream = c.currentPiStream!;
	stream.push({ type: "start", partial: output });
	for (const [contentIndex, block] of c.turnBlocks.entries()) {
		const complete = block.index === undefined; // otherwise its own stop event ends it
		if (block.type === "text") {
			stream.push({ type: "text_start", contentIndex, partial: output });
			if (block.text) stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: output });
			if (complete) stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
		} else if (block.type === "thinking") {
			stream.push({ type: "thinking_start", contentIndex, partial: output });
			if (block.thinking) stream.push({ type: "thinking_delta", contentIndex, delta: block.thinking, partial: output });
			if (complete) stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
		} else if (block.type === "toolCall") {
			stream.push({ type: "toolcall_start", contentIndex, partial: output });
			const delta = getStreamingPartialJson(block);
			if (delta) stream.push({ type: "toolcall_delta", contentIndex, delta, partial: output });
			if (complete) stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
		}
	}
}

function dropResponseProtectedThinking(c: QueryContext): void {
	withdrawBlocks(c, (block, index) => index < c.responseStart || !isProtectedThinking(block));
}

function toolArguments(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function finalToolArguments(json: string | undefined, input: unknown): Record<string, unknown> | undefined {
	if (!json) return toolArguments(input);
	try { return toolArguments(JSON.parse(json)); } catch { return undefined; }
}

function rejectCaptureTool(c: QueryContext): void {
	c.terminalTurn = true;
	c.resultError = CAPTURE_TOOL_ERROR;
}

function noteServedModel(output: AssistantMessage, id: string | undefined): void {
	const served = claudeModelId(id);
	if (!served) return;
	if (served !== parseVariantId(output.model).baseId) output.upstreamModel = served;
	else delete output.upstreamModel; // back on the requested model
}

/** Answer the handlers of withdrawn calls, and keep the other calls paired with theirs. */
function withdrawToolCalls(c: QueryContext, withdrawn: readonly string[]): void {
	for (const id of withdrawn) {
		c.pendingToolCalls.get(id)?.resolve(WITHDRAWN_TOOL_CALL);
		c.pendingToolCalls.delete(id);
		c.claimedToolCallIds.delete(id);
		c.toolCallKeys.delete(id);
		c.pendingResults.delete(id);
	}
	c.turnToolCallIds = withdrawn === c.turnToolCallIds ? [] : c.turnToolCallIds.filter((id) => !withdrawn.includes(id));
	if (!c.turnToolCallIds.length) c.turnSawToolCall = false;
}

/** A client retry replaces a refused attempt. A server handoff continues from its text. */
function discardAttempt(c: QueryContext, keepText: boolean): void {
	withdrawBlocks(c, (block, i) => i < c.responseStart ||
		(keepText && (block.type === "text" || block.type === "fallback")));
	withdrawToolCalls(c, c.turnToolCallIds);
}

function replaceRefusal(c: QueryContext): void {
	if (c.failedResponse !== "refusal") return;
	discardAttempt(c, false);
	c.failedResponse = undefined;
	c.resultError = undefined;
	c.turnOutput!.stopReason = "stop";
}

function applyFallback(c: QueryContext, { from, to }: { from: { model: string }; to: { model: string } }): void {
	// One handoff can arrive both as a stream event and as a complete message.
	const last = c.turnBlocks.at(-1);
	if (last?.type === "fallback" && last.from.model === from.model && last.to.model === to.model) return;
	discardAttempt(c, true);
	c.turnBlocks.push({ type: "fallback", from, to });
	noteServedModel(c.turnOutput!, to.model);
}

/** Claude Code can also withdraw a response it could not parse, without a refusal. */
function retractBlocks(c: QueryContext, uuids: readonly string[]): void {
	const kept = (block: object) => !uuids.includes(c.blockUuids.get(block)!);
	c.responseStart = c.turnBlocks.slice(0, c.responseStart).filter(kept).length;
	withdrawToolCalls(c, c.turnBlocks.filter((block) => block.type === "toolCall" && !kept(block)).map((block) => block.id));
	withdrawBlocks(c, kept);
}

/**
 * The connection broke after a finished call, before the stop reason. Claude Code says so in a message
 * of its own, keeps the blocks it sent as complete messages and waits for the results of the finished
 * calls before its next request. So end the reply here with the same blocks. Returns false when no
 * call was finished.
 */
function finishBrokenToolBatch(c: QueryContext): boolean {
	const cut = c.turnBlocks.slice(c.responseStart).filter((block) => block.type !== "fallback" && !c.blockUuids.has(block));
	const cutCalls = cut.filter((block) => block.type === "toolCall").map((block) => block.id);
	if (cutCalls.length === c.turnToolCallIds.length) return false;
	withdrawToolCalls(c, cutCalls);
	withdrawBlocks(c, (block) => !cut.includes(block));
	setTurnStop(c, "tool_use"); // an earlier response may have ended at the output limit
	finishToolBatch(c);
	return true;
}

/**
 * A reply hit the output limit inside a tool call. OMP answers the call itself and asks for a
 * smaller one. An unsaved conversation exists only in this child, so interrupt Claude Code's own
 * retry instead of closing it: the result of the stopped turn makes the child idle again, and
 * OMP's answer becomes its next prompt.
 */
function pauseCappedBatch(c: QueryContext, memory: NonNullable<QueryContext["memory"]>): void {
	memory.finalAssistant = messageFingerprint(c.turnOutput!);
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	memory.interrupted = { promise, resolve };
	withdrawToolCalls(c, c.turnToolCallIds);
	finalizeCurrentStream(c, "length");
	void c.activeQuery?.interrupt().catch((error) => debug(`provider: interrupt failed: ${errorMessage(error)}`));
}

function finishToolBatch(c: QueryContext): void {
	const output = c.turnOutput!;
	if (c.failedResponse === "refusal") {
		// Claude Code may still retry on another model within this query.
		discardAttempt(c, true);
		return;
	}
	if (c.memory && output.stopReason === "length" && !c.toolsDisabled && !c.resultError) {
		pauseCappedBatch(c, c.memory);
		return;
	}
	if (c.toolsDisabled || output.stopReason === "length" || c.resultError || c.turnBlocks.some((block) =>
		block.type === "toolCall" && block.index !== undefined)) {
		// failTurn drops the calls of a failed batch. A call cut by the output limit stays: OMP never
		// runs it, but asks Claude to split the work and continues the turn.
		c.terminalTurn = true;
		if (c.toolsDisabled) c.resultError = SIDE_TOOL_ERROR;
		else if (output.stopReason !== "length") c.resultError ??= "Claude Code returned incomplete or invalid tool arguments";
		return;
	}
	// A PreToolUse hook can deny the only call. In that case the SDK never
	// invokes its handler and continues directly with Claude's reply.
	if (bridgeSession().provider.settings.claudeHooks && c.turnToolCallIds.length === 1 &&
		!c.claimedToolCallIds.has(c.turnToolCallIds[0])) {
		c.awaitingHook = true;
		return;
	}
	output.stopReason = "toolUse";
	c.toolAssistant = messageFingerprint(output);
	if (c.openedAt) {
		c.roundText += visibleText(output);
		if (c.roundText && !c.roundText.endsWith("\n\n")) c.roundText += "\n\n";
	}
	for (const block of c.turnBlocks) {
		if (block.type === "toolCall") c.toolCallKeys.set(block.id, callKey(block.name, block.arguments));
	}
	const stream = c.currentPiStream!;
	c.currentPiStream = null;
	stream.push({ type: "done", reason: "toolUse", message: output });
	markStreamComplete(stream);
	stream.end();
	c.onToolWait?.();
}


// --- Provider: streaming function ---
//
// Push-based streaming with MCP tool bridge:
// 1. streamSimple starts a query() and kicks off consumeQuery() in background
// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
// 3. On tool_use: ends the current OMP stream, nulls it out. The MCP handler
//    blocks the generator naturally — no events arrive until resolved.
// 4. Pi executes the tool, calls streamSimple again. We swap in the new stream,
//    resolve the MCP handler, and the generator unblocks — events flow to new stream.
//
// Note: resetTurnState clears the response state while the generator may still
// have queued messages from the previous turn. This is safe because step 3 nulls
// currentPiStream, so any leftover messages hit the `!queryCtx.currentPiStream` guard
// in consumeQuery and are skipped before resetTurnState runs.

const completedStreams = new WeakSet<object>();

function markStreamComplete(stream: AssistantMessageEventStream | null): void {
	if (stream) completedStreams.add(stream as object);
}

function claimCurrentPiStream(stream: AssistantMessageEventStream, label: string, c: QueryContext): void {
	if (c.currentPiStream && !completedStreams.has(c.currentPiStream as object)) {
		debug(`WARNING: currentPiStream overwritten before terminal event (${label}); activeQuery=${Boolean(c.activeQuery)} pendingHandlers=${c.pendingToolCalls.size}`);
	}
	c.currentPiStream = stream;
}

function ensureTurnStarted(c: QueryContext): void {
	if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
		c.currentPiStream!.push({ type: "start", partial: c.turnOutput });
		c.turnStarted = true;
	}
}

function finalizeCurrentStream(c: QueryContext, stopReason?: string): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	debug(`provider: finalizeCurrentStream called, stopReason=${stopReason}`);
	if (!c.turnStarted) ensureTurnStarted(c);
	const reason = stopReason === "length" ? "length" : "stop";
	const stream = c.currentPiStream;
	stream!.push({ type: "done", reason, message: c.turnOutput });
	markStreamComplete(stream);
	stream!.end();
	c.currentPiStream = null;
}

function clearOpenBlockIndices(c: QueryContext): void {
	for (const block of c.turnBlocks) {
		if (block.index !== undefined) delete block.index;
		if (block.type === "toolCall") {
			clearStreamingPartialJson(block);
			delete block[kSdkToolName];
		}
	}
}

/** The request-trace observers OMP passed for this turn (OMP 19.4.9+; absent before). */
function traceHooks(options: SimpleStreamOptions | undefined): RequestTraceHooks | undefined {
	// Older OMP typings lack these fields; read them structurally.
	const hooks: RequestTraceHooks = (options ?? {}) as unknown as RequestTraceHooks;
	const { onSseEvent, onProviderRetry } = hooks;
	return onSseEvent || onProviderRetry ? { onSseEvent, onProviderRetry } : undefined;
}

/** Report one Claude stream event as a provider frame, so OMP sees the request is live. */
function reportFrame(c: QueryContext, event: { type: string }, eventName = event.type): void {
	if (!c.trace?.onSseEvent || !c.currentPiStream) return;
	try {
		c.trace.onSseEvent({ event: eventName, data: JSON.stringify(event), raw: [] });
	} catch {} // Diagnostic only: an observer failure must not touch the stream.
}

/** Report Claude Code's own API retry (`system/api_retry`) as a provider retry. */
function reportRetry(c: QueryContext, message: SDKAPIRetryMessage): void {
	if (!c.trace?.onProviderRetry || !c.currentPiStream) return;
	try {
		c.trace.onProviderRetry({
			at: Date.now(), attempt: message.attempt, maxAttempts: message.max_retries + 1,
			...(message.error_status != null ? { status: message.error_status } : {}),
			reason: String(message.error).slice(0, 200), delayMs: message.retry_delay_ms,
		});
	} catch {}
}

/** Maps Anthropic stream events to OMP stream events (text, thinking, toolcall).
 *  On message_stop with tool_use: ends currentPiStream so pi can execute the tool. */
function processStreamEvent(
	message: SDKMessage,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	c: QueryContext,
): void {
	if (!c.currentPiStream || !c.turnOutput || message.type !== "stream_event") return;
	const event = (message as SDKMessage & { event: any }).event;

	if (event?.type === "message_start") {
		replaceRefusal(c);
		noteServedModel(c.turnOutput, event.message?.model);
		clearOpenBlockIndices(c);
		if (c.streamedResponse && !c.streamedStop) {
			withdrawBlocks(c, (block, index) =>
				index < c.responseStart || (block.type !== "toolCall" && !isProtectedThinking(block)));
		}
		c.responseStart = c.turnBlocks.length;
		c.streamResponseId = event.message?.id;
		c.lastAssistantUuid = undefined;
		c.streamedResponse = true;
		c.streamedStop = false;
		c.replacementPrefix = undefined;
		withdrawToolCalls(c, c.turnToolCallIds);
		c.pendingResults.clear();
		c.toolCallKeys.clear();
		c.turnSawToolCall = false;
		const usage = c.replyUsage.observe(message, servingModel(model), calculateCost);
		if (usage) c.turnOutput.usage = usage;
		return;
	}

	if (event?.type === "content_block_start") {
		c.streamedResponse = true;
		c.replyUsage.observe(message, servingModel(model), calculateCost);
		if (c.autoLearnCapture && event.content_block?.type === "tool_use" &&
			!isCaptureTool(customToolNameToPi.get(event.content_block.name))) {
			rejectCaptureTool(c);
			return;
		}
		ensureTurnStarted(c);
		if (event.content_block?.type === "fallback") {
			applyFallback(c, event.content_block);
		} else if (event.content_block?.type === "text") {
			c.turnBlocks.push({ type: "text", text: "", index: event.index });
			c.currentPiStream!.push({ type: "text_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "thinking") {
			c.turnBlocks.push({ type: "thinking", thinking: "", thinkingSignature: "", index: event.index });
			c.currentPiStream!.push({ type: "thinking_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "redacted_thinking") {
			// The start frame contains the whole opaque block; there is no UI delta.
			c.turnBlocks.push({ type: "redactedThinking", data: event.content_block.data });
		} else if (event.content_block?.type === "tool_use") {
			c.turnSawToolCall = true;
			c.turnToolCallIds.push(event.content_block.id);
			// The raw JSON rides on OMP's own symbol, as its native providers do: OMP's tool
			// renderers read it to preview a call (a write's content) while it streams.
			const toolBlock = {
				type: "toolCall", id: event.content_block.id,
				name: mapToolName(event.content_block.name, customToolNameToPi),
				arguments: (event.content_block.input as Record<string, unknown>) ?? {},
				index: event.index,
				[kSdkToolName]: event.content_block.name,
			};
			setStreamingPartialJson(toolBlock, "");
			c.turnBlocks.push(toolBlock);
			c.currentPiStream!.push({ type: "toolcall_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else {
			debug("processStreamEvent: unhandled content_block_start type", event.content_block?.type);
		}
		return;
	}

	if (event?.type === "content_block_delta") {
		const index = c.turnBlocks.findIndex((b: any, i: number) => i >= c.responseStart && b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		if (event.delta?.type === "text_delta" && block.type === "text") {
			block.text += event.delta.text;
			c.currentPiStream!.push({ type: "text_delta", contentIndex: index, delta: event.delta.text, partial: c.turnOutput });
		} else if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
			block.thinking += event.delta.thinking;
			c.currentPiStream!.push({ type: "thinking_delta", contentIndex: index, delta: event.delta.thinking, partial: c.turnOutput });
		} else if (event.delta?.type === "input_json_delta" && block.type === "toolCall") {
			const partialJson = (getStreamingPartialJson(block) ?? "") + event.delta.partial_json;
			setStreamingPartialJson(block, partialJson);
			const parsed = parseStreamingJsonThrottled(partialJson, block[kStreamingLastParseLen] ?? 0);
			if (parsed) {
				block.arguments = mapToolArgs(block[kSdkToolName], parsed.value);
				block[kStreamingLastParseLen] = parsed.parsedLen;
			}
			c.currentPiStream!.push({ type: "toolcall_delta", contentIndex: index, delta: event.delta.partial_json, partial: c.turnOutput });
		} else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
			block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
		} else {
			debug("processStreamEvent: unhandled content_block_delta type", event.delta?.type);
		}
		return;
	}

	if (event?.type === "content_block_stop") {
		const index = c.turnBlocks.findIndex((b: any, i: number) => i >= c.responseStart && b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		if (block.type === "text") {
			delete block.index;
			c.currentPiStream!.push({ type: "text_end", contentIndex: index, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			delete block.index;
			c.currentPiStream!.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: c.turnOutput });
		} else if (block.type === "toolCall") {
			const args = finalToolArguments(getStreamingPartialJson(block), block.arguments);
			clearStreamingPartialJson(block);
			if (!args) return; // retain the unfinished marker, never publish a preview as final
			delete block.index;
			block.arguments = mapToolArgs(block[kSdkToolName], args);
			delete block[kSdkToolName];
			c.currentPiStream!.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput });
		}
		return;
	}

	if (event?.type === "message_delta") {
		if (event.delta?.stop_reason) {
			c.streamedStop = true;
			setTurnStop(c, event.delta.stop_reason);
		}
		const usage = c.replyUsage.observe(message, servingModel(model), calculateCost);
		if (usage) {
			c.turnOutput.usage = usage;
			if (c.replyUsage.servedModel) c.turnOutput.upstreamModel = c.replyUsage.servedModel;
			logUsage(c.turnOutput, model);
		}
		return;
	}

	if (event?.type === "message_stop" && c.turnSawToolCall && c.streamedStop) {
		finishToolBatch(c);
		return;
	}

	if (event?.type !== "message_stop" && event?.type !== "ping") {
		debug("processStreamEvent: unhandled event type", event?.type);
	}
}

function processAssistantMessage(message: Extract<SDKMessage, { type: "assistant" }>, model: Model<any>, customToolNameToPi: Map<string, string>, c: QueryContext): void {
	if (message.parent_tool_use_id) return;
	const assistantMsg = message.message;
	if (!assistantMsg?.content) return;
	if (c.autoLearnCapture && assistantMsg.content.some((block) =>
		block.type === "tool_use" && !isCaptureTool(customToolNameToPi.get(block.name)))) {
		rejectCaptureTool(c);
		return;
	}
	if (message.error && assistantMsg.stop_reason === "tool_use" && c.streamedResponse && !c.streamedStop && finishBrokenToolBatch(c)) return;
	const stream = c.currentPiStream!;
	const output = c.turnOutput!;
	if (assistantMsg.id && assistantMsg.id !== c.streamResponseId) replaceRefusal(c);
	if (message.supersedes) retractBlocks(c, message.supersedes);
	// A streamed response already named its model. Its later messages can still name the one that handed off.
	if (!assistantMsg.id || assistantMsg.id !== c.streamResponseId) noteServedModel(output, assistantMsg.model);
	if (c.streamedStop && assistantMsg.id && assistantMsg.id !== c.streamResponseId) {
		// A non-streamed continuation follows a completed response, not a cut-off stream to replace.
		c.responseStart = c.turnBlocks.length;
		c.streamedResponse = false;
		c.streamedStop = false;
		c.replacementPrefix = undefined;
	}
	if (assistantMsg.stop_reason != null) setTurnStop(c, assistantMsg.stop_reason);
	if (c.streamedResponse) {
		// The SDK emits each complete block before that block's stop event.
		if (!assistantMsg.id || assistantMsg.id === c.streamResponseId) {
			const completed = assistantMsg.content[0];
			// Claude Code relays this block only as a complete message, without stream events.
			if (completed?.type === "fallback") return applyFallback(c, completed);
			let index = c.turnBlocks.length - 1;
			while (index >= c.responseStart && c.turnBlocks[index].index === undefined) index--;
			const open = index >= c.responseStart ? c.turnBlocks[index] : undefined;
			const current = open ?? c.turnBlocks.slice(c.responseStart).at(-1);
			if (current) c.blockUuids.set(current, message.uuid);
			if (assistantMsg.content.length === 1 && completed?.type === "text" && open?.type === "text") {
				if (!completed.text.startsWith(open.text)) throw new Error(REPLACEMENT_MISMATCH);
				const delta = completed.text.slice(open.text.length);
				if (delta) {
					open.text = completed.text;
					stream.push({ type: "text_delta", contentIndex: index, delta, partial: output });
				}
			}
			return;
		}
		c.replacementPrefix = responseText(c);
		c.streamedResponse = false;
		c.turnSawToolCall = false;
		clearOpenBlockIndices(c);
		withdrawBlocks(c, (block, index) =>
			block.type !== "toolCall" && (index < c.responseStart || !isProtectedThinking(block)));
	}
	c.streamResponseId = assistantMsg.id;
	if (c.deliveredToolIds === c.turnToolCallIds && assistantMsg.content.some((block) => block.type === "tool_use")) {
		// The preceding call was delivered, not withdrawn. Keep any queued
		// result available to its handler until the next response starts.
		for (const id of c.turnToolCallIds) {
			c.claimedToolCallIds.delete(id);
			if (!c.pendingResults.has(id)) c.toolCallKeys.delete(id);
		}
		c.turnToolCallIds = [];
	} else {
		withdrawToolCalls(c, c.turnToolCallIds);
		c.pendingResults.clear();
		c.toolCallKeys.clear();
	}
	const firstBlock = c.turnBlocks.length;
	for (const block of assistantMsg.content) {
		if (block.type === "fallback") {
			applyFallback(c, block);
		} else if (block.type === "text" && block.text) {
			let text = block.text;
			const prefix = c.replacementPrefix;
			if (prefix) {
				const shared = Math.min(prefix.length, text.length);
				if (prefix.slice(0, shared) !== text.slice(0, shared)) throw new Error(REPLACEMENT_MISMATCH);
				c.replacementPrefix = prefix.slice(shared);
				text = text.slice(shared);
			}
			ensureTurnStarted(c);
			emitTextBlock(stream, output, text);
		} else if (block.type === "thinking") {
			ensureTurnStarted(c);
			c.turnBlocks.push({
				type: "thinking", thinking: block.thinking ?? "",
				...(c.replacementPrefix === undefined ? { thinkingSignature: block.signature } : {}),
			});
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "thinking_start", contentIndex: idx, partial: c.turnOutput });
			if (block.thinking) c.currentPiStream?.push({ type: "thinking_delta", contentIndex: idx, delta: block.thinking, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "thinking_end", contentIndex: idx, content: block.thinking ?? "", partial: c.turnOutput });
		} else if (block.type === "redacted_thinking") {
			if (c.replacementPrefix !== undefined) continue;
			ensureTurnStarted(c);
			c.turnBlocks.push({ type: "redactedThinking", data: block.data });
		} else if (block.type === "tool_use") {
			// A fallback is delivered one block at a time with no documented
			// tool-batch boundary. It is unsafe to release just its first call.
			if (c.replacementPrefix !== undefined && output.stopReason !== "length") {
				throw new Error("Claude Code replaced a cut-off reply with an unframed tool batch; no tools were run.");
			}
			ensureTurnStarted(c);
			c.turnSawToolCall = true;
			c.turnToolCallIds.push(block.id);
			const name = mapToolName(block.name, customToolNameToPi);
			const args = toolArguments(block.input);
			c.turnBlocks.push({
				type: "toolCall", id: block.id, name,
				arguments: args ? mapToolArgs(block.name, args) : {},
				...(args ? {} : { index: -1 }), // invalid final input
			});
			const idx = c.turnBlocks.length - 1;
			const toolBlock = c.turnBlocks[idx];
			c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput });
			if (args) c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock, partial: c.turnOutput });
		} else {
			debug("processAssistantMessage: unhandled block type", block.type);
		}
	}
	for (const block of c.turnBlocks.slice(firstBlock)) c.blockUuids.set(block, message.uuid);
	const usage = c.replyUsage.observe(message, servingModel(model), calculateCost);
	if (usage) output.usage = usage;

	if (c.turnSawToolCall) finishToolBatch(c);
}

/** Background consumer: iterates the SDK generator, pushing events to currentPiStream.
 *  Runs until the query ends. Per turn, the SDK yields stream_events (deltas), then
 *  an assistant message (completed blocks). On tool_use, the stream is ended by
 *  whichever path handles it first (processStreamEvent or processAssistantMessage),
 *  and the MCP handler blocks the generator until pi delivers the tool result. */
async function consumeQuery(
	started: StartedQuery,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	wasAborted: () => boolean,
	queryCtx: QueryContext,
	onExtraUsage: () => void,
	meter: QueryMeter,
): Promise<{ capturedSessionId?: string }> {
	const { sdkQuery } = started;
	const { settings: providerSettings } = bridgeSession().provider;
	let capturedSessionId: string | undefined;
	let completed = false;
	let exhausted = false;
	const memory = queryCtx.memory;

	for await (const message of sdkQuery) {
		if (wasAborted() || queryCtx.extraUsageBlocked) break;
		const nextReply = (message.type === "stream_event" && !message.parent_tool_use_id && message.event.type === "message_start") ||
			(message.type === "assistant" && !message.parent_tool_use_id && !message.error) ||
			(message.type === "result" && !isErrorResult(message));
		if (nextReply && queryCtx.awaitingHook) {
			queryCtx.awaitingHook = false;
			withdrawBlocks(queryCtx, (block) => block.type !== "toolCall");
			withdrawToolCalls(queryCtx, queryCtx.turnToolCallIds);
			queryCtx.turnOutput!.stopReason = "stop";
			queryCtx.streamedResponse = false;
		}
		// A denied batch or a second unframed call can arrive without an MCP
		// handler blocking the iterator. Don't drop it between OMP streams.
		if (nextReply && !queryCtx.currentPiStream && queryCtx.turnToolCallIds.length && !memory?.interrupted && !memory?.idle) {
			await new Promise<void>((resolve) => { queryCtx.resumeAfterTools = resolve; });
			if (wasAborted() || !queryCtx.activeQuery) break;
		}
		// Every request's usage, whether or not an OMP stream is open to show it.
		if (message.type === "stream_event") {
			if (message.parent_tool_use_id) continue;
			reportFrame(queryCtx, message.event);
			meter.event(message.event);
			if (message.event.type === "message_start") completed = false;
		}

		// Handled whether or not an OMP stream is open: after a tool call the stream is
		// closed, and a failure or rate limit arriving then must still be recorded.
		if (message.type === "system") {
			if (message.subtype === "api_retry") reportRetry(queryCtx, message);
			else if (message.subtype === "thinking_tokens") reportFrame(queryCtx, message, message.subtype);
			else if (message.subtype === "model_refusal_fallback") {
				queryCtx.replyUsage.retrying(message);
				if (queryCtx.warnsRefusal) warnRefusal(message, bridgeSession().refusalWarned, queryCtx.sessionKey!);
				debug(`fallback: ${message.original_model} -> ${message.fallback_model} (${message.direction}, ${message.scope ?? "session"}, category=${message.api_refusal_category ?? "none"})`);
			} else if (message.subtype === "model_refusal_no_fallback") {
				debug(`fallback: ${message.original_model} refused without a retry (category=${message.api_refusal_category ?? "none"})`);
			}
			if ((message as any).subtype === "init" && (message as any).session_id) {
				capturedSessionId = (message as any).session_id;
			}
			continue;
		}
		if (message.type === "rate_limit_event") {
			const info = message.rate_limit_info;
			queryCtx.rateLimitStop = started.reportLimit(info, queryCtx.rateLimitStop);
			if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
				queryCtx.extraUsageBlocked = true;
				onExtraUsage();
				break;
			}
			continue;
		}
		// Claude Code emits a synthetic API-error message after exhausting automatic continuations.
		if (message.type === "assistant" && !message.parent_tool_use_id && message.error === "max_output_tokens") {
			exhausted = true;
			continue;
		}
		// Claude Code took in a steer: it no longer blocks closing the input.
		if (message.type === "user" && "isReplay" in message && message.isReplay && message.uuid) {
			if (queryCtx.pendingSteerUuids.delete(message.uuid)) completed = false;
			continue;
		}
		if (message.type === "result") {
			logServedContextWindow("result", message, model);
			const usage = meter.result(message.usage);
			if (usage) {
				const served = usage.kind === "turn-summary" ? queryCtx.turnOutput?.upstreamModel : undefined;
				recordCall({ ts: Date.now(), kind: usage.kind, model: served ?? model.id, ...usage.tokens });
				if (usage.kind === "turn-summary" && queryCtx.currentPiStream && queryCtx.turnOutput && !queryCtx.replyUsage.total) {
					updateUsage(queryCtx.turnOutput, message.usage as unknown as Record<string, unknown>, model);
				}
			}
			if (memory?.interrupted) {
				completed = true;
				exhausted = false;
				queryCtx.rateLimitStop = undefined;
				queryCtx.setSignal?.(undefined);
				memory.idle = true;
				memory.interrupted.resolve();
				memory.interrupted = undefined;
				continue;
			}
			if (exhausted && message.subtype === "success" && message.is_error && queryCtx.turnOutput) {
				queryCtx.turnOutput.stopReason = "length";
				queryCtx.turnOutput.content = queryCtx.turnOutput.content.filter(block => block.type !== "toolCall");
				if (memory && queryCtx.currentPiStream && !queryCtx.pendingSteerUuids.size && !message.queued_turn_count) {
					// Claude Code gave up on this reply, not on the conversation, which exists only in this child.
					completed = true;
					exhausted = false;
					queryCtx.rateLimitStop = undefined;
					clearOpenBlockIndices(queryCtx);
					memory.finalAssistant = messageFingerprint(queryCtx.turnOutput);
					memory.idle = true;
					queryCtx.setSignal?.(undefined);
					finalizeCurrentStream(queryCtx, "length");
					continue;
				}
				queryCtx.terminalTurn = true;
				break;
			}
			if (message.stop_reason != null && queryCtx.currentPiStream && queryCtx.turnOutput) setTurnStop(queryCtx, message.stop_reason);
			// A result ends a turn, not necessarily the query: a queued steer or a
			// later prompt in a nonpersistent conversation still needs open input.
			const moreInput = queryCtx.pendingSteerUuids.size > 0 ||
				(message.subtype === "success" && (message.queued_turn_count ?? 0) > 0);
			if (isErrorResult(message) || (!moreInput && !memory)) queryCtx.promptStream?.end();
			if (isErrorResult(message)) {
				if (queryCtx.failedResponse !== "schema_enforcement_failed") queryCtx.resultError = resultErrorText(message);
				debug(`consumeQuery: error result (${message.subtype})`);
				break;
			}
			completed = !moreInput;
			queryCtx.rateLimitStop = undefined;
		}
		if (message.type === "assistant" && !message.parent_tool_use_id) {
			queryCtx.lastAssistantUuid = message.message.content.some((block) =>
				block.type === "tool_use" || (block.type === "text" && block.text.trim())) ? message.uuid : undefined;
		}
		if (!queryCtx.currentPiStream || !queryCtx.turnOutput) continue;

		switch (message.type) {
			case "stream_event":
				processStreamEvent(message, customToolNameToPi, model, queryCtx);
				break;
			case "assistant":
				processAssistantMessage(message, model, customToolNameToPi, queryCtx);
				break;
			case "result":
				if (queryCtx.resultError) throw new Error(queryCtx.resultError);
				const reason = queryCtx.turnOutput.stopReason;
				if (reason === "length") {
					queryCtx.turnOutput.content = queryCtx.turnOutput.content.filter((block) => block.type !== "toolCall");
				} else if (reason === "toolUse" || queryCtx.turnSawToolCall) {
					throw new Error("Claude Code ended before returning a complete tool batch; no tools were run.");
				}
				if (message.subtype === "success" && message.result) {
					const emitted = responseText(queryCtx);
					const checkReplacement = (queryCtx.streamedResponse && !queryCtx.streamedStop) || queryCtx.replacementPrefix !== undefined;
					if (!emitted || checkReplacement) {
						if (!message.result.startsWith(emitted)) throw new Error(REPLACEMENT_MISMATCH);
						if (queryCtx.streamedResponse && !queryCtx.streamedStop) dropResponseProtectedThinking(queryCtx);
						ensureTurnStarted(queryCtx);
						emitTextBlock(queryCtx.currentPiStream, queryCtx.turnOutput, message.result.slice(emitted.length));
					}
				} else if (queryCtx.replacementPrefix) {
					throw new Error(REPLACEMENT_MISMATCH);
				} else if (queryCtx.streamedResponse && !queryCtx.streamedStop && !message.stop_reason) {
					throw new Error("Claude Code ended a cut-off reply without final text or a stop reason.");
				}
				if (!completed) {
					queryCtx.responseStart = queryCtx.turnBlocks.length;
					queryCtx.streamedResponse = false;
					queryCtx.streamedStop = false;
					queryCtx.replacementPrefix = undefined;
				}
				if (completed && memory && !queryCtx.resultError && !queryCtx.deferredUserMessages.length) {
					memory.finalAssistant = messageFingerprint(queryCtx.turnOutput);
					memory.idle = true;
					queryCtx.setSignal?.(undefined);
					finalizeCurrentStream(queryCtx, reason);
				} else if (completed && memory) {
					queryCtx.promptStream?.end();
				}
				break;
			case "user":
				break; // SDK echo of user prompt — not needed
			default:
				debug("consumeQuery: unhandled SDK message type", message.type);
				break;
		}
		if (queryCtx.terminalTurn) {
			sdkQuery.close();
			break;
		}
	}
	if ((!completed || (memory && !memory.idle && queryCtx.currentPiStream)) && !wasAborted() &&
		!queryCtx.extraUsageBlocked && !queryCtx.terminalTurn && !queryCtx.resultError) {
		queryCtx.resultError = INCOMPLETE_STREAM;
	}
	if (memory) memory.idle = false;

	// A request cut off by an abort or error still used the plan.
	meter.close();
	debug(`consumeQuery: loop exited, wasAborted=${wasAborted()}, extraUsageBlocked=${queryCtx.extraUsageBlocked}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? "none"}`);
	return { capturedSessionId };
}

const EXTRA_USAGE_STOP_MESSAGE =
	"Stopped: your Claude plan limit is reached and this request was billed to Extra Usage. " +
	"The bridge stops here so nothing more is charged. Wait for the limit to reset, or set " +
	'"provider.allowExtraUsage": true in claude-bridge.json to continue on Extra Usage.';

function newestHistoryRewrite(messages: Context["messages"]): number {
	let newest = 0;
	for (const message of messages) {
		if (message.role === "user" && message.historyRewriteAt !== undefined) {
			newest = Math.max(newest, message.historyRewriteAt, message.timestamp);
		}
	}
	return newest;
}

/** Messages OMP appended during/after this turn's tool results (steers), as content blocks. */
function toolRoundSteer(messages: Context["messages"], fromIndex: number) {
	const blocks: ContentBlockParam[] = [];
	for (let i = fromIndex; i < messages.length; i++) {
		const m = messages[i];
		if (m.role !== "user" && m.role !== "developer") continue;
		const content = (m as { content?: unknown }).content;
		if (typeof content === "string") {
			if (content.trim()) blocks.push({ type: "text", text: content });
			continue;
		}
		for (const block of Array.isArray(content) ? content : []) {
			if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
			else if (block.type === "image" && block.data && block.mimeType) {
				blocks.push({ type: "image", source: { type: "base64", media_type: block.mimeType as Base64ImageSource["media_type"], data: block.data } });
			}
		}
	}
	return blocks.length ? blocks : null;
}

/** OMP's answer to capped calls, then anything the user added, as Claude Code's next prompt. */
function cappedBatchPrompt(messages: Context["messages"], { results, stopIdx }: ReturnType<typeof toolResultTail>): ContentBlockParam[] {
	// Every call in the batch gets the same advice.
	const advice = new Set(results.flatMap(({ content }) => content.flatMap((block) => block.type === "text" && block.text ? [block.text] : [])));
	return [...[...advice].map((text) => ({ type: "text" as const, text })), ...(toolRoundSteer(messages, stopIdx + 1) ?? [])];
}

/** Apply session-only effort before the next prompt or tool result reaches Claude. */
function effortDispatch(c: QueryContext, thinking: ThinkingPlan, key: string, dispatch?: NotifyDispatch): NotifyDispatch | undefined {
	const plan = c.modelPlan!;
	if (plan.thinking.effort === thinking.effort) return dispatch;
	const child = c.activeQuery!;
	return async () => {
		if (dispatch) await dispatch();
		if (c.activeQuery !== child || c.aborted || c.extraUsageBlocked) return;
		await child.applyFlagSettings({ effortLevel: thinking.effort ?? null });
		plan.thinking = thinking;
		c.fingerprint = { ...c.fingerprint!, thinking: key };
	};
}

/**
 * Deliver OMP's tool results to the waiting MCP handlers, writing any steer into
 * Claude Code's input first. The order is mandatory: the steer and the tool
 * results reach Claude Code over the same stdin, so the steer must be written
 * before any handler resolves or it misses this tool boundary.
 */
async function deliverToolResults(c: QueryContext, results: McpResult[], steer: ContentBlockParam[] | null, dispatch?: NotifyDispatch): Promise<void> {
	// After a large cache write, the request these results trigger must not outrun it (cache-settle.ts).
	const hold = c.cacheReadableAt - Date.now();
	if (hold > 0) {
		const heldQuery = c.activeQuery;
		debug(`provider: holding ${results.length} tool result(s) ${hold}ms until the cache write is readable`);
		await new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				if (c.cancelCacheHold === finish) c.cancelCacheHold = undefined;
				resolve();
			};
			const timer = setTimeout(finish, hold);
			c.cancelCacheHold = finish;
			if (c.aborted || c.extraUsageBlocked) finish();
		});
		if (c.aborted || c.extraUsageBlocked || c.activeQuery !== heldQuery) {
			debug("provider: query ended while tool results were held; dropping them");
			return;
		}
		c.heldMs += hold;
	}
	if (dispatch) {
		const active = c.activeQuery;
		await dispatch();
		if (c.aborted || c.extraUsageBlocked || c.activeQuery !== active) return;
	}
	if (steer) {
		let delivered = false;
		if (c.promptStream) {
			const uuid = randomUUID();
			c.pendingSteerUuids.add(uuid);
			try {
				await c.promptStream.push({ ...userMessage(steer, "next"), uuid });
				delivered = true;
				debug(`provider: wrote ${steer.length} steer block(s) before tool result`);
			} catch (error) {
				c.pendingSteerUuids.delete(uuid);
				debug("provider: steer push rejected; replaying after the query instead");
			}
		}
		if (!delivered) {
			// No open input (e.g. a continuation query): fall back to replaying it as
			// a follow-up once the query ends.
			c.deferredUserMessages.push(steer);
		}
	}
	for (const result of results) {
		const id = result.toolCallId;
		if (id && c.pendingToolCalls.has(id)) {
			const pending = c.pendingToolCalls.get(id)!;
			c.pendingToolCalls.delete(id);
			debug(`provider: resolving ${pending.toolName} [${id}] blocks=${result.content.length} error=${!!result.isError}`);
			pending.resolve(result);
		} else if (id) {
			c.pendingResults.set(id, result);
			debug(`provider: queued result [${id}] (${c.pendingResults.size} pending)`);
		} else {
			debug(`WARNING: tool result without toolCallId, cannot match`);
		}
	}
	c.resumeAfterTools?.();
	c.resumeAfterTools = undefined;
	if (c.pendingToolCalls.size > 0) {
		debug(`WARNING: ${c.pendingToolCalls.size} MCP handlers still waiting after delivering ${results.length} results`);
		bridgeSession().ctx?.ui?.notify(`Claude bridge: ${c.pendingToolCalls.size} tool handler(s) still waiting — provider may be stuck`, "warning");
	}
}

/** Provider entry point. Pi calls this for each new prompt and each tool result.
 *  Two cases: tool result delivery (active query) or fresh query. */
function streamClaudeAgentSdk(registration: BridgeSession, model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = newAssistantMessageEventStream();
	const providerState = options?.providerSessionState;
	let owner = providerState && byProviderState.get(providerState);
	let dispatchEpoch = owner?.epoch;
	const fail = (error: unknown) => {
		const reason = options?.signal?.aborted || owner?.closed || owner?.epoch !== dispatchEpoch ? "aborted" : "error";
		stream.push({ type: "error", reason, error: newAssistantOutput(model, "", reason, reason === "aborted" ? "Operation aborted" : errorMessage(error)) });
		markStreamComplete(stream);
		stream.end();
	};
	const notify: NotifyDispatch | undefined = options?.onPayload && (async () => {
		options.signal?.throwIfAborted();
		// The SDK owns the wire payload. Until this hook identifies the owner,
		// report only the OMP request, not another binding's effective CLI model.
		const payload = owner ? { model: runtimeForModel(model, owner.provider).cliModelId } : { requestedModel: model.id };
		await options.onPayload!(payload, model, options.signal);
		options.signal?.throwIfAborted();
		if (owner?.epoch !== dispatchEpoch) throw new Error("Session ended before dispatch");
	});
	const run = (dispatch?: NotifyDispatch) => {
		options?.signal?.throwIfAborted();
		if (owner?.closed) throw new Error("Session ended");
		if (!owner && !registration.detached) {
			registration.detached = new BridgeSession(registration.provider, true);
			registration.detached.askClaudeToolName = registration.askClaudeToolName;
		}
		const session = owner ?? registration.detached!;
		if (!owner) lastDetachedSession = session;
		return bridgeScope.run(session, () => streamOwnedTurn(model, context, options, stream, dispatch));
	};
	if (notify && !owner && !options?.signal?.aborted) {
		const binding: { owner?: BridgeSession } = {};
		void bindingScope.run(binding, notify).then(() => {
			owner = binding.owner;
			dispatchEpoch = owner?.epoch;
			if (providerState && owner) byProviderState.set(providerState, owner);
			return run();
		}).catch(fail);
	} else {
		try { void run(notify).catch(fail); } catch (error) { fail(error); }
	}
	return stream;
}

async function streamOwnedTurn(model: Model<any>, context: Context, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream, dispatch?: NotifyDispatch): Promise<AssistantMessageEventStream> {
	const owner = bridgeSession();
	const { ctx, activeQueryContexts, pendingToolRecoveries } = owner;
	const { settings: providerSettings } = owner.provider;
	const sessionKey = (options as { sessionId?: string } | undefined)?.sessionId ?? DEFAULT_SESSION_KEY;
	const lastMsg = context.messages[context.messages.length - 1];
	const choice = options?.toolChoice;
	const unsupportedChoice = choice !== undefined && choice !== "auto" && choice !== "none";
	const parentSessionId = options?.parentSessionId;
	const sideRequest = !!parentSessionId && sessionKey.startsWith(`${parentSessionId}:side:`);
	const persistent = ctx?.sessionManager
		? Boolean(ctx.sessionManager.getSessionFile())
		: owner.isDetached && !options?.providerSessionState && !options?.onPayload;
	// Older OMP warmers signal replay with maxTokens: 1 alone. Never run a stale replay as a normal prompt.
	if (options?.cacheReplay || options?.maxTokens === 1 || options?.prewarm) {
		const recipe = persistent && !sideRequest && !options.prewarm && options.maxTokens === 1
			? readyWarmRecipe(owner, model) : undefined;
		if (recipe?.sessionKey === sessionKey && recipe.lastMessage === lastMsg && recipe.requestLength === context.messages.length &&
			(!options.cwd || options.cwd === recipe.mirror.cwd)) {
			if (!historyMatches(recipe.mirror.history, context.messages.map(messageFingerprint), context.messages.length) ||
				(owner.settings && cfgImagesBlockImages.get(owner.settings) &&
					replaceLlmImagesWithText(context.messages, "Image reading is disabled.") !== context.messages)) {
				throw new Error("claude-bridge: outbound history changed; no cache refresh was sent.");
			}
			if (dispatch) {
				await dispatch();
				if (readyWarmRecipe(owner, model) !== recipe) throw new Error("claude-bridge: cache refresh was invalidated before dispatch.");
			}
			void runCacheWarm(model, recipe, options.signal, stream);
			return stream;
		}
		throw new Error("claude-bridge: one-token requests are reserved for cache refresh. No matching saved conversation; no request was sent.");
	}
	const maxTokens = outputTokenLimit(options?.maxTokens);
	// Utility calls own their system prompt. In-memory side turns can supply their
	// snapshot as labelled input because they never need to execute tools.
	const requestPrompt = context.systemPrompt;
	const sessionPrompt = ctx?.getSystemPrompt?.();
	const hasAgentPrompt = isAgentPrompt(requestPrompt);
	const isAgent = sessionPrompt && (sessionPrompt.length > 0 || requestPrompt?.length === 0)
		? requestPrompt?.length === sessionPrompt.length && sessionPrompt.every((block, i) => block === requestPrompt[i])
		: hasAgentPrompt;
	// An advisor or other custom agent can have its own prompt and tool loop.
	const needsTools = choice !== "none" && !!context.tools?.length;
	if (sideRequest ? !persistent : !isAgent && !needsTools) {
		if (unsupportedChoice) throw new Error("claude-bridge: the Agent SDK cannot enforce a required or named tool choice.");
		if (dispatch) await dispatch();
		void runOneShot(model, context, options, stream, maxTokens);
		return stream;
	}
	// The aside starts with a question over a possibly partial parent batch.
	// Its own tool callbacks end in results and must validate the full batch.
	const delivery = sideRequest && lastMsg?.role !== "toolResult" ? undefined : toolResultTail(context.messages);
	const snapshot = sideRequest ? sideSnapshot(context.messages) : undefined;
	if (snapshot) context = { ...context, messages: snapshot.messages };
	const slot = sessionSlot(sessionKey);

	// OMP 18 starts some runs with a "developer" message (auto-continue); it is a prompt like a user message.
	const lastRole = lastMsg?.role;
	const lastMsgRole = lastRole === "developer" ? "user" : lastRole;
	debug(`provider: streamClaudeAgentSdk called, activeContexts=${activeQueryContexts.size}, lastMsgRole=${lastMsgRole}`);

	const pendingRecovery = pendingToolRecoveries.get(sessionKey);
	const resultIds = delivery?.ids;
	const resultCtx = contextForToolResults(sessionKey, resultIds);
	// A replacement query must keep the capture policy even if the incoming
	// history no longer contains the capture prompt.
	const autoLearnCapture = resultCtx?.autoLearnCapture || isCaptureTurn(context.messages);
	if (resultCtx && (unsupportedChoice || choice === "none")) {
		// An open SDK turn cannot change its tools. Don't release its results
		// or any steer under a different request policy.
		const previous = slot.s;
		if (previous) slot.s = { ...previous, needsRebuild: true, forceRotate: true, completed: false };
		resultCtx.retire?.();
		pendingToolRecoveries.delete(sessionKey);
		throw new Error("claude-bridge: cannot enforce this tool choice on an open tool round. Retry with automatic tool choice.");
	}
	if (unsupportedChoice) {
		throw new Error("claude-bridge: the Agent SDK cannot enforce a required or named tool choice.");
	}
	// Effort can change on the live child. Changes to the rest of the plan require a replacement.
	const runtime = runtimeForModel(model, owner.provider);
	const cliModel = runtime.cliModelId;
	const thinking = planThinking(model, options ?? {});
	const parentMirror = sideRequest ? owner.sessions.get(parentSessionId) : undefined;
	// Its mirror is marked only once the stopped child ends.
	const parentStopped = sideRequest && [...activeQueryContexts].some((active) =>
		active.sessionKey === parentSessionId && (active.aborted || active.extraUsageBlocked));
	// OMP sends no cwd with a side request; it belongs to the main conversation's directory.
	const cwd = options?.cwd ?? parentMirror?.cwd ?? process.cwd();
	const promptParts = hasAgentPrompt ? extractOmpPromptParts(requestPrompt) : customPromptParts(requestPrompt);
	// Logged here, not with the fresh query: a continuation can bring new blocks too.
	const droppedBlocks = DEBUG && hasAgentPrompt ? droppedPromptBlocks(requestPrompt) : [];
	if (droppedBlocks.length) debug(`provider: OMP prompt blocks not forwarded: ${droppedBlocks.join("; ")}`);
	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context, owner.askClaudeToolName);
	const forward = { ...forwardSettings(providerSettings.forward), tools: mcpTools.map((tool) => tool.name) };
	const usesOutputStyle = Boolean(promptParts.personality && forward.personality !== false &&
		!providerSettings.claudeOutputStyle && providerSettings.personaAs !== "append");
	const appendOptions = usesOutputStyle ? { ...forward, personality: false } : forward;
	const projectedAppend = composeAppend(promptParts, appendOptions);
	const planFingerprint = callFingerprint(
		[projectedAppend, usesOutputStyle ? promptParts.personality : undefined],
		mcpTools,
		thinkingOptions(thinking),
	);
	// OMP can rebuild these parts mid-session, as when an MCP server connects late or a peer appears.
	// The running query keeps the prompt it started with, so that is no reason to end it.
	const systemKey = callFingerprint(
		[composeAppend({ ...promptParts, capabilities: undefined, memories: undefined, subagentPrompt: undefined }, appendOptions),
			usesOutputStyle ? promptParts.personality : undefined], [], undefined).system;
	const runningPlan = resultCtx?.modelPlan;
	if (runningPlan && !persistent && runningPlan.maxTokens !== maxTokens) {
		throw new Error("claude-bridge: cannot change maxTokens in an unsaved tool round. Retry with the original limit.");
	}
	const steer = resultCtx ? toolRoundSteer(context.messages, delivery!.stopIdx + 1) : null;
	// OMP can rewrite the already-dispatched prefix, including a tool call,
	// without changing its length or emitting a compaction stamp.
	const history = context.messages.map(messageFingerprint);
	const historyRewriteAt = newestHistoryRewrite(context.messages);
	const replacement = resultCtx && (historyRewriteAt > resultCtx.historyRewriteAt ||
		!historyMatches(resultCtx.history, history, resultCtx.history.length) ||
		!replyMatches(resultCtx.toolAssistant, history[resultCtx.history.length]) ||
		runningPlan?.cliModel !== cliModel ||
		runningPlan.maxTokens !== maxTokens ||
		runningPlan.thinking.disabled !== thinking.disabled ||
		runningPlan.thinking.display !== thinking.display ||
		(runningPlan.cwd !== undefined && runningPlan.cwd !== cwd) ||
		(runningPlan.systemKey !== undefined && runningPlan.systemKey !== systemKey) ||
		(runningPlan.toolsKey !== undefined && runningPlan.toolsKey !== planFingerprint.tools)) ? resultCtx.retire : undefined;

	// --- Tool result delivery ---
	// Pi appends tool results to context and calls back. Extract this turn's results
	// (everything after the last assistant message) and match against waiting MCP
	// handlers. Results that arrive before their handler get queued in pendingResults.
	if (resultCtx && !replacement) {
		const { results: allResults, stopIdx: resultStopIdx } = delivery!;
		resultCtx.endToolWait?.();
		claimCurrentPiStream(stream, "tool-result", resultCtx);
		resultCtx.resetTurnState(model);
		resultCtx.deliveredToolIds = resultCtx.turnToolCallIds;
		resultCtx.setSignal?.(options?.signal);
		resultCtx.trace = traceHooks(options);
		debug(`provider: tool results, ${allResults.length} results, ${resultCtx.pendingToolCalls.size} waiting handlers, ctx.msgs=${context.messages.length}`);
		// A message the user sent while the tool ran (OMP appends it after or between tool
		// results). It is written into Claude Code's open input *before* the tool
		// results are released, so Claude Code takes it in at this tool boundary and
		// answers it mid-turn, as a native agent would. Without this, Claude only saw
		// e.g. "Wait interrupted by message." and went back to waiting.
		const dispatchEpoch = owner.epoch;
		const retire = resultCtx.retire;
		const beforeResults = effortDispatch(resultCtx, thinking, planFingerprint.thinking, dispatch);
		void deliverToolResults(resultCtx, allResults, steer, beforeResults).catch((error) => {
			if (!resultCtx.activeQuery) return;
			const sessionEnded = owner.closed || owner.epoch !== dispatchEpoch;
			const aborted = sessionEnded || resultCtx.aborted || Boolean(options?.signal?.aborted);
			const mirror = slot.s;
			if (!sessionEnded && mirror && mirror.sessionId === resultCtx.mirrorSessionId) {
				slot.s = { ...mirror, needsRebuild: true, forceRotate: true, completed: false };
			}
			retire?.();
			if (aborted && !resultCtx.extraUsageBlocked) {
				if (resultCtx.turnOutput) {
					resultCtx.turnOutput.stopReason = "aborted";
					resultCtx.turnOutput.errorMessage = "Operation aborted";
				}
				const activeStream = resultCtx.currentPiStream;
				activeStream?.push({ type: "error", reason: "aborted", error: resultCtx.turnOutput ?? newAssistantOutput(model, "", "aborted", "Operation aborted") });
				markStreamComplete(activeStream);
				activeStream?.end();
				resultCtx.currentPiStream = null;
				return;
			}
			failTurn(resultCtx, sessionKey, errorMessage(error));
		});
		if (slot.s && slot.s.sessionId === resultCtx.mirrorSessionId) slot.s = { ...slot.s, cursor: history.length, history };
		recordToolRound(slot, resultCtx, context.messages, allResults);
		resultCtx.history = history;
		resultCtx.lastRequestMessage = lastMsg;
		return stream;
	}

	// A failed SDK query may have exited before OMP returned the results. Match
	// those results even when OMP appends a steer after the batch.
	const failedRound = !replacement && pendingRecovery && resultIds &&
		pendingRecovery.toolIds.length === resultIds.size &&
		pendingRecovery.toolIds.every((id) => resultIds.has(id)) ? pendingRecovery : undefined;
	if (failedRound?.error !== undefined) {
		const error = failedRound.error;
		failedRound.error = undefined;
		queueMicrotask(() => {
			stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", error) });
			markStreamComplete(stream);
			stream.end();
			if (!isPlanLimitMessage(error)) ctx?.ui?.notify(error.split("\n")[0], "error");
		});
		return stream;
	}
	pendingToolRecoveries.delete(sessionKey);
	// A new prompt starts a turn. Tool results continue one, even in a new or replacement query.
	if (lastMsgRole === "user" && (!replacement || resultCtx?.aborted)) owner.refusalWarned.delete(sessionKey);

	const memoryKey = !persistent && ctx?.sessionManager && !sideRequest && !autoLearnCapture
		? createHash("sha256").update(JSON.stringify([
			model.id, cwd, choice === "none", thinking.disabled, thinking.display, systemKey, context.tools, providerSettings,
		])).digest("hex") : undefined;
	if (memoryKey) {
		const start = trailingPromptStart(context.messages);
		for (const active of activeQueryContexts) {
			const memory = active.memory;
			if (active.sessionKey !== sessionKey || !memory) continue;
			if (memory.interrupted) {
				active.setSignal?.(options?.signal);
				await memory.interrupted.promise;
				options?.signal?.throwIfAborted();
				if (active.extraUsageBlocked) throw new Error(EXTRA_USAGE_STOP_MESSAGE);
			}
			if (!memory.idle || active.aborted) continue;
			if (start > 0 && active.modelPlan?.maxTokens !== maxTokens) {
				throw new Error("claude-bridge: cannot change maxTokens in an unsaved conversation. Retry with the original limit.");
			}
			// Results here answer a call the output limit cut off. No handler is waiting for them.
			const capped = delivery?.ids && delivery.stopIdx === active.history.length ? delivery : undefined;
			if (memory.requestKey === memoryKey && (capped || lastMsgRole === "user") &&
				historyRewriteAt <= active.historyRewriteAt && history.length > active.history.length + 1 &&
				(capped || start === active.history.length + 1) &&
				historyMatches(active.history, history, active.history.length) &&
				replyMatches(memory.finalAssistant, history[active.history.length])) {
				const content = capped ? cappedBatchPrompt(context.messages, capped)
					: extractUserPromptBlocks(context.messages) ?? extractUserPrompt(context.messages);
				if (!content) throw new Error("claude-bridge: continuation has no user prompt.");
				const beforePrompt = effortDispatch(active, thinking, planFingerprint.thinking, dispatch);
				if (beforePrompt) {
					await beforePrompt();
					options?.signal?.throwIfAborted();
					if (!active.activeQuery || active.aborted || !memory.idle) throw new Error("Session ended before dispatch");
				}
				memory.idle = false;
				active.history = history;
				claimCurrentPiStream(stream, "memory-follow-up", active);
				active.resetTurnState(model);
				active.deliveredToolIds = undefined;
				withdrawToolCalls(active, active.turnToolCallIds);
				active.setSignal?.(options?.signal);
				active.trace = traceHooks(options);
				void active.promptStream!.push(userMessage(content)).catch(() => {});
				return stream;
			}
			active.retire?.();
		}
	}

	// --- Fresh query ---

	// Routing and teardown own this context by identity, even between back-to-back turns.
	const queryCtx = new QueryContext();
	queryCtx.sessionKey = sessionKey;
	queryCtx.autoLearnCapture = autoLearnCapture;
	queryCtx.warnsRefusal = !sideRequest && !autoLearnCapture;
	queryCtx.modelPlan = { cliModel, thinking, maxTokens, cwd, systemKey, toolsKey: planFingerprint.tools };
	if (replacement) {
		const mirror = slot.s;
		if (mirror) slot.s = { ...mirror, needsRebuild: true, forceRotate: true, completed: false };
		replacement();
	}
	// Retire any leftover parked query for this session key before syncing/rebuilding its mirror.
	for (const active of [...activeQueryContexts]) {
		if (active.sessionKey === sessionKey && !active.currentPiStream) {
			const mirror = slot.s;
			if (mirror && mirror.sessionId === active.mirrorSessionId) {
				slot.s = { ...mirror, needsRebuild: true, forceRotate: true, completed: false };
			}
			active.retire?.();
		}
	}
	claimCurrentPiStream(stream, "fresh-query", queryCtx);
	queryCtx.resetTurnState(model);
	queryCtx.deliveredToolIds = resultIds ? [...resultIds] : undefined;
	queryCtx.historyRewriteAt = historyRewriteAt;
	queryCtx.history = history;

	// OMP's Auto-Learn capture names the main conversation as its promptCacheKey.
	const cacheKey = (options as { promptCacheKey?: string } | undefined)?.promptCacheKey;
	const forkSource = persistent && !sideRequest && cacheKey && cacheKey !== sessionKey && !slot.s &&
		![...activeQueryContexts].some((active) => active.sessionKey === cacheKey && active.activeQuery)
		? owner.sessions.get(cacheKey) : undefined;
	// A fork must not cancel the owning conversation's idle cache refresh.
	if (!sideRequest && !autoLearnCapture && !forkSource) discardWarmRecipe(owner);
	let syncResult: SyncResult;
	let env: NodeJS.ProcessEnv;
	try {
		env = childEnv(runtime, maxTokens, mcpTools);
		if (persistent) {
			const prior = snapshot ? withoutSignedThinking(context.messages, snapshot.unsignedFrom) : context.messages;
			syncResult = syncSharedSession(prior, cwd, customToolNameToSdk, cliModel, sessionKey, replacement !== undefined, history, forkSource,
				undefined, parentMirror && parentStopped ? { ...parentMirror, needsRebuild: true } : parentMirror);
		} else {
			if (trailingPromptStart(context.messages) !== 0 || lastMsgRole !== "user") {
				throw new Error("claude-bridge: this continuation needs a transcript, but OMP session persistence is off or unavailable.");
			}
			syncResult = { sessionId: null, path: "clean-start" };
		}
	} catch (error) {
		if (forkSource && !autoLearnCapture) discardWarmRecipe(owner);
		failTurn(queryCtx, sessionKey, errorMessage(error));
		return stream;
	}
	const { sessionId: resumeSessionId, fork, forkAt } = syncResult;
	if (forkSource && !fork && !autoLearnCapture) discardWarmRecipe(owner);
	// Private captures and one-off side requests must not retain their mirrors.
	// A continued side conversation (/btw follow-ups) keeps its own.
	const sideConversation = isSideConversation(sessionKey);
	if (sideConversation) queryCtx.openedAt = history.length;
	const ephemeral = autoLearnCapture || (sideRequest && !sideConversation) || fork === true;
	const warmRevision = owner.warmRevision;
	// --session-id is allowed with --resume only for a fork, which needs its own ID.
	const freshSessionId = !persistent || (resumeSessionId && !fork) ? undefined : randomUUID();
	const promptBlocks = extractUserPromptBlocks(context.messages, persistent);
	let promptText = extractUserPrompt(context.messages, persistent) ?? (resultIds ? CONTINUE_AFTER_RESULTS : "");

	// Guard: empty prompt means the last context message isn't a user message.
	// This should never happen with per-query state — dump diagnostics if it does.
	if (!promptText && !promptBlocks) {
		diagDump("empty_prompt", {
			contextLength: context.messages.length,
			lastMsgRole: lastMsg?.role,
			activeQueryContexts: activeQueryContexts.size,
			activeQueryExists: queryCtx.activeQuery !== null,
			sessionKey,
			sharedSession: slot.s ? { sessionId: slot.s.sessionId.slice(0, 8), cursor: slot.s.cursor } : null,
			messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
		});
		// Recover: use a continuation prompt so the SDK doesn't send an empty text block
		promptText = "[continue]";
	}

	// Long-lived input carries mid-turn steers, and ordinary follow-ups when
	// there is no saved transcript to resume.
	const promptStream = makePromptStream();
	const openingPrompt = promptBlocks ?? [{ type: "text" as const, text: promptText }];
	queryCtx.promptStream = promptStream;
	const noTools = choice === "none";
	// OMP answers /btw calls through its own read-only slate, including refusals.
	// Other side requests may never send a result, so must not park a query.
	const btw = sideRequest && omp.runsBtwReads && sessionKey.startsWith(`${parentSessionId}:side:conversation:btw:`);
	queryCtx.toolsDisabled = noTools || (sideRequest && !btw);
	const mcpServers = noTools ? undefined : buildMcpServers(mcpTools, queryCtx);
	// OMP's persona, skills/rules, project context and append text, verbatim.
	const personaStyle = personaStyleFor(promptParts.personality, forward);
	// With the persona delivered as the output style, don't append it a second time.
	const systemPromptAppend = composeAppend(promptParts, personaStyle ? { ...forward, personality: false } : forward);

	// Unlike a running tool round, a new SDK query can apply the entire current
	// prompt. A fork inherits its source's snapshot, not the new session's.
	queryCtx.fingerprint = callFingerprint(
		[systemPromptAppend, personaStyle ? promptParts.personality : undefined],
		mcpTools,
		thinkingOptions(thinking),
	);
	const promptKey = `${cliModel}:${queryCtx.fingerprint.system}`;
	const recordedPrompt = fork ? forkSource?.recordedPrompt : resumeSessionId ? slot.s?.recordedPrompt : undefined;
	const promptChanged = resumeSessionId && recordedPrompt !== undefined && recordedPrompt !== promptKey;
	if (promptChanged) debug("provider: OMP's instructions changed since the recorded system prompt");

	const strictMcpConfigEnabled = noTools || sideRequest || autoLearnCapture || providerSettings.strictMcpConfig !== false;
	const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;

	const queryOptions: NonNullable<Parameters<typeof query>[0]["options"]> = {
		cwd,
		env,
		// Claude Code's built-in tools are off: OMP executes every tool, served over MCP.
		tools: [],
		// Least privilege: only OMP's MCP tools are allowed, everything else is denied
		// without a prompt. OMP applies its own approvals when it runs the tool.
		permissionMode: "dontAsk",
		// Keep capture schemas in the prompt for cache reuse, but do not authorize the refused copies.
		allowedTools: !mcpServers ? [] : autoLearnCapture
			? mcpTools.filter((tool) => isCaptureTool(tool.name)).map((tool) => `${MCP_TOOL_PREFIX}${tool.name}`)
			: [`mcp__${MCP_SERVER_NAME}`],
		...(queryCtx.toolsDisabled ? { hooks: denyToolHooks } : {}),
		includePartialMessages: true,
		// User settings only: a repository's .claude/settings*.json can carry hooks, env
		// and apiKeyHelper, and non-interactive Claude Code trusts the workspace, so they
		// would run with no prompt. ~/.claude/settings.json keeps env/apiKeyHelper.
		settingSources: ["user"] as SettingSource[],
		settings: claudeSettings({ outputStyle: personaStyle?.outputStyle, maxTokens }),
		...(personaStyle ? { plugins: [{ type: "local" as const, path: personaStyle.pluginPath, skipMcpDiscovery: true }] } : {}),
		systemPrompt: {
			type: "preset", preset: "claude_code",
			append: systemPromptAppend,
			...(promptChanged ? { snapshot: false } : {}),
		},
		model: cliModel,
		strictMcpConfig: strictMcpConfigEnabled,
		// Acknowledgements distinguish consumed steers from input still waiting to be delivered.
		extraArgs: { "replay-user-messages": null },
		...thinkingOptions(thinking),
		...(mcpServers ? { mcpServers } : {}),
		...(resumeSessionId ? { resume: resumeSessionId, ...(fork ? { forkSession: true, resumeSessionAt: forkAt } : {}) } : {}),
		...(freshSessionId ? { sessionId: freshSessionId } : {}),
		...(!persistent ? { persistSession: false } : {}),
		...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
		...makeCliDebugOptions("provider"),
	};
	if (freshSessionId) {
		const previous = slot.s;
		slot.s = { sessionId: freshSessionId, cursor: 0, cwd, history, cleanBytes: 0, cleanCursor: 0 };
		if (!replacement && previous && previous.sessionId !== freshSessionId) removeMirror(previous.sessionId, previous.cwd, previous.outputIds);
	}
	if (persistent && slot.s) slot.s.recordedPrompt ??= recordedPrompt ?? promptKey;
	const epoch = owner.epoch;
	// Each request Claude Code makes for this turn goes to the usage ledger.
	const newTurnMeter = (sync: SyncPath) => new QueryMeter((index, startedAt, tokens, aborted, { model: served, declined }) => {
		const call = { ts: startedAt, kind: "turn" as const, session: sessionKey.slice(-8), sync: index === 0 ? sync : "in-query" as const };
		// A refused attempt left nothing for the next request to read, so it is only counted.
		for (const attempt of declined) recordCall({ ...call, model: attempt.model ?? model.id, ...attempt.tokens, declined: true });
		const heldMs = queryCtx.heldMs;
		queryCtx.heldMs = 0;
		recordCall(
			{ ...call, model: served ?? model.id, ...tokens, ...(aborted ? { aborted } : {}), ...(heldMs ? { heldMs } : {}) },
			epoch === owner.epoch && !ephemeral ? sessionKey : undefined,
			queryCtx.fingerprint,
			queryCtx.turnOutput?.usage.cttl?.ephemeral1h ? 3600 : 300,
		);
	}, (startedAt, tokens) => {
		queryCtx.cacheTouchedAt = startedAt;
		queryCtx.cacheReadableAt = Math.max(queryCtx.cacheReadableAt, cacheReadableAt(startedAt, tokens.cacheWrite));
	}, model.id);
	const turnMeter = newTurnMeter(syncResult.path);

	debug("provider: fresh query",
		`model=${cliModel} msgs=${context.messages.length} tools=${mcpTools.length}`,
		`resume=${resumeSessionId?.slice(0, 8) ?? "none"}${fork ? " (fork)" : ""} effort=${thinking.effort ?? (thinking.disabled ? "off" : "default")}`,
		`append=${systemPromptAppend?.length ?? 0}ch persona=${personaStyle ? "output-style" : promptParts.personality ? "appended" : "none"} strictMcp=${strictMcpConfigEnabled} session=${sessionKey}${sideRequest ? " (side)" : ""}`,
		`promptLen=${promptText.length} promptBlocks=${promptBlocks?.length ?? 0}`);

	// 3. Start SDK query and claim it for this context
	let wasAborted = false;
	let retired = false;
	let mirrorId = freshSessionId ?? resumeSessionId;
	queryCtx.mirrorSessionId = mirrorId;
	let started: ReturnType<typeof startQuery>;
	try {
		if (dispatch) await dispatch();
		// With explicit billing, no prompt may leave before the account is checked. An executable of the user's
		// own can be too old to continue the turn.
		const inline = resumeSessionId && !fork && (providerSettings.billing ?? "inherit") === "inherit" && !claudeExecutable &&
			appendOpenPrompt(resumeSessionId, cwd, openingPrompt, slot.s ? context.messages[slot.s.cursor - 1] : undefined);
		if (!inline) void promptStream.push(userMessage(openingPrompt)).catch(() => {});
		started = startQuery({ prompt: promptStream.stream, options: inline ? continueOpenTurn(queryOptions, env) : queryOptions });
	} catch (error) {
		// No query took ownership of a temporary mirror, so teardown never runs for it.
		if (persistent && ephemeral && mirrorId) {
			const dropped = slot.s?.sessionId === mirrorId ? slot.s : undefined;
			if (dropped) slot.s = null;
			removeMirror(mirrorId, cwd, dropped?.outputIds);
		} else if (mirrorId && slot.s?.sessionId === mirrorId) {
			// The prompt may already be in the file even if the SDK never started.
			slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
		}
		throw error;
	}
	const { sdkQuery, ready } = started;
	let turnSignal: AbortSignal | undefined;
	queryCtx.activeQuery = sdkQuery;
	activeQueryContexts.add(queryCtx);
	const canWarm = persistent && !sideRequest && !ephemeral && !owner.warmBlocked;
	let onSubscription = providerSettings.billing === "subscription";
	if (canWarm && providerSettings.cacheWarming !== "omp" && (providerSettings.billing ?? "inherit") === "inherit") {
		void started.accountInfo().then(info => {
			if (!info) return;
			try {
				checkBillingRoute("subscription", env, info);
				onSubscription = true;
				// A fast turn can build its warm recipe before accountInfo() resolves.
				if (owner.warmRecipe?.sessionKey === sessionKey && warmRevision === owner.warmRevision) {
					owner.warmRecipe.onSubscription = true;
				}
			} catch { /* unknown or non-subscription route: use OMP's rule */ }
		});
	}

	/** Keep this query's cache alive until the next request, which comes from a new turn or, in a tool wait, the tool's result. */
	const armWarming = (toolWait: boolean): WarmRecipe | undefined => {
		const mirror = slot.s;
		const lastRequestMessage = queryCtx.lastRequestMessage ?? lastMsg;
		// Another model answered last: refreshing the requested one's cache would keep the wrong entry alive.
		if (!canWarm || queryCtx.turnOutput?.upstreamModel || !mirror || mirror.needsRebuild || !lastRequestMessage || warmRevision !== owner.warmRevision) return undefined;
		// Do not retain the child environment or live MCP handlers in a recipe.
		const { env: _env, resume: _resume, sessionId: _id, mcpServers: _mcp, stderr: _stderr,
			debug: _debug, debugFile: _file, extraArgs: _args, ...base } = queryOptions;
		const recipe: WarmRecipe = { sessionKey, model: model.id, maxTokens, mirror, lastMessage: lastRequestMessage,
			requestLength: queryCtx.history.length, mcpTools: noTools ? [] : mcpTools,
			personality: personaStyle ? promptParts.personality : undefined,
			options: { ...base, ...thinkingOptions(queryCtx.modelPlan!.thinking) }, onSubscription,
			toolWait, touchedAt: queryCtx.cacheTouchedAt || Date.now(), spent: 0,
			// promptCacheTtl "default" declares no lifetime; the reply's cache write shows a one-hour one.
			ttlMs: (model.promptCache?.short ?? (queryCtx.turnOutput?.usage.cttl?.ephemeral1h ? 3600 : 300)) * 1000 };
		owner.warmRecipe = recipe;
		scheduleBridgeWarm(owner, model, recipe);
		return recipe;
	};
	// On older OMP its own warmer drives the bridge, and tool waits stay uncovered.
	if (canWarm && bridgeOwnsWarming(model)) {
		let recipe: WarmRecipe | undefined;
		queryCtx.onToolWait = () => {
			if (slot.s?.sessionId === queryCtx.mirrorSessionId) recipe = armWarming(true);
		};
		queryCtx.endToolWait = () => {
			if (recipe && owner.warmRecipe === recipe) stopWarming(owner);
			recipe = undefined;
		};
	}

	// 4. Capture context for abort handling
	const abortCtx = queryCtx;

	const requestAbort = () => {
		// interrupt() asks the CLI to stop gracefully; close() kills it immediately.
		// Both are needed — interrupt alone lets the current API call finish.
		const active = queryCtx.activeQuery;
		void active?.interrupt().catch(() => {});
		try { active?.close(); } catch {}
	};
	let tornDown = false;
	const teardown = () => {
		if (tornDown) return;
		tornDown = true;
		queryCtx.endToolWait?.();
		queryCtx.onToolWait = undefined;
		queryCtx.cancelCacheHold?.();
		owner.stopQueries.delete(onAbort);
		activeQueryContexts.delete(queryCtx);
		setSignal(undefined);
		queryCtx.trace = undefined;
		turnMeter.close();
		try { queryCtx.activeQuery?.close(); } catch {}
		for (const pending of queryCtx.pendingToolCalls.values()) {
			pending.resolve({ content: [{ type: "text", text: "Query ended" }], isError: true });
		}
		queryCtx.pendingToolCalls.clear();
		queryCtx.pendingResults.clear();
		queryCtx.activeQuery = null;
		queryCtx.resumeAfterTools?.();
		queryCtx.memory?.interrupted?.resolve();
		promptStream.end();
		queryCtx.retire = undefined;
		queryCtx.setSignal = undefined;
		queryCtx.promptStream = null;
		queryCtx.pendingSteerUuids.clear();
		if (persistent && mirrorId && !retired && ephemeral) {
			const dropped = slot.s?.sessionId === mirrorId ? slot.s : undefined;
			if (dropped) slot.s = null;
			removeMirror(mirrorId, cwd, dropped?.outputIds);
		}
	};
	queryCtx.retire = () => {
		retired = true;
		teardown();
	};
	const onAbort = () => {
		wasAborted = true;
		abortCtx.aborted = true;
		if (turnSignal?.reason === TERMINAL_RESULT_ABORT) recordFinalRound(slot, abortCtx);
		abortCtx.endToolWait?.();
		abortCtx.cancelCacheHold?.();
		promptStream.fail(new Error("Operation aborted"));
		abortCtx.pendingSteerUuids.clear();
		// Do not replay steers after cancellation.
		abortCtx.deferredUserMessages = [];
		for (const pending of abortCtx.pendingToolCalls.values()) { pending.resolve({ content: [{ type: "text", text: "Operation aborted" }] }); }
		abortCtx.pendingToolCalls.clear();
		abortCtx.resumeAfterTools?.();
		abortCtx.pendingResults.clear();
		requestAbort();
	};
	const setSignal = (signal: AbortSignal | undefined) => {
		turnSignal?.removeEventListener("abort", onAbort);
		turnSignal = signal;
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
	};
	queryCtx.setSignal = setSignal;
	if (memoryKey) {
		queryCtx.memory = { requestKey: memoryKey, idle: false };
	}
	owner.stopQueries.add(onAbort);
	setSignal(options?.signal);
	queryCtx.trace = traceHooks(options);

	const stopForExtraUsage = () => {
		debug("provider: request billed to Extra Usage; stopping query (allowExtraUsage=false)");
		for (const pending of queryCtx.pendingToolCalls.values()) { pending.resolve({ content: [{ type: "text", text: "Stopped: Extra Usage" }], isError: true }); }
		queryCtx.pendingToolCalls.clear();
		queryCtx.pendingResults.clear();
		requestAbort();
	};

	// Background consumer — runs until query ends
	(ready ?? Promise.resolve()).then(() =>
		consumeQuery(started, customToolNameToPi, model, () => retired || wasAborted || epoch !== owner.epoch, queryCtx, stopForExtraUsage, turnMeter))
		.then(async ({ capturedSessionId }) => {
			// Never adopt another ID when cleaning up a private capture or fork.
			if (!fork && !autoLearnCapture) mirrorId = capturedSessionId ?? mirrorId;
			if (retired) return;
			debug(`provider: consumeQuery completed, stopReason=${queryCtx.turnOutput?.stopReason}, aborted=${wasAborted}`);

			// --- Abort detection in normal completion path ---
			if (wasAborted || epoch !== owner.epoch) {
				if (epoch === owner.epoch && slot.s?.sessionId === queryCtx.mirrorSessionId) {
					slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
				}
				queryCtx.deferredUserMessages = [];
				debug(`provider: abort detected, marked slot.s needsRebuild + forceRotate`);
				if (queryCtx.turnOutput) {
					queryCtx.turnOutput.stopReason = "aborted";
					queryCtx.turnOutput.errorMessage = "Operation aborted";
				}
				teardown();
				const stream = queryCtx.currentPiStream;
				stream?.push({ type: "error", reason: "aborted", error: queryCtx.turnOutput! });
				markStreamComplete(stream);
				stream?.end();
				queryCtx.currentPiStream = null;
				return;
			}

			// --- Failed result or Extra Usage stop: end the turn as an error ---
			if (queryCtx.extraUsageBlocked || queryCtx.resultError) {
				const msg = explainRateLimitFailure(queryCtx.extraUsageBlocked ? EXTRA_USAGE_STOP_MESSAGE : queryCtx.resultError!, queryCtx.rateLimitStop);
				// The CC process was cut off mid-turn (or errored): its JSONL is not a
				// trustworthy continuation, so the next turn rebuilds from OMP's history.
				if (slot.s?.sessionId === queryCtx.mirrorSessionId) slot.s = {
					...slot.s, completed: false, needsRebuild: true,
					forceRotate: queryCtx.extraUsageBlocked || queryCtx.resultError === INCOMPLETE_STREAM || queryCtx.terminalTurn,
				};
				queryCtx.deferredUserMessages = [];
				teardown();
				failTurn(queryCtx, sessionKey, msg);
				return;
			}

			if (queryCtx.terminalTurn) {
				if (slot.s?.sessionId === queryCtx.mirrorSessionId) slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
				teardown();
				finalizeCurrentStream(queryCtx, "length");
				return;
			}

			// --- Capture session ID ---
			if (persistent && mirrorId && !ephemeral) {
				const sessionId = mirrorId;
				const cursor = queryCtx.history.length;
				debug(`provider: query done, sessionId=${sessionId}, cursor=${cursor}`);
				slot.s = { ...slot.s, sessionId, cursor, cwd, history: queryCtx.history, completed: true };
			}

			// --- Replay deferred user messages as continuation queries ---
			try {
				while (queryCtx.deferredUserMessages.length > 0 && !wasAborted) {
					const steerPrompt = queryCtx.deferredUserMessages.shift()!;
					queryCtx.lastAssistantUuid = undefined;
					debug(`provider: replaying deferred user message (${steerPrompt.length} blocks)`);
					if (queryCtx.turnStarted && queryCtx.turnOutput) {
						clearOpenBlockIndices(queryCtx);
						queryCtx.responseStart = queryCtx.turnBlocks.length;
						queryCtx.streamResponseId = undefined;
						queryCtx.streamedResponse = false;
						queryCtx.streamedStop = false;
						queryCtx.replacementPrefix = undefined;
						queryCtx.turnSawToolCall = false;
						withdrawToolCalls(queryCtx, queryCtx.turnToolCallIds);
						queryCtx.terminalTurn = false;
						queryCtx.turnOutput.stopReason = "stop";
					} else {
						queryCtx.resetTurnState(model);
					}

					const resumeId = slot.s?.sessionId;
					if (!resumeId) throw new Error("claude-bridge: cannot replay an undelivered steer without a saved transcript.");

					// --session-id can't accompany --resume; a continuation resumes the fork itself.
					const { sessionId: _freshId, forkSession: _fork, resumeSessionAt: _at, ...baseOptions } = queryOptions;
					const contOptions = { ...baseOptions, effort: queryCtx.modelPlan!.thinking.effort, resume: resumeId, ...makeCliDebugOptions("continuation") };
					sdkQuery.close();
					const continuation = startQuery({
						prompt: (async function* () { yield userMessage(steerPrompt); })(),
						options: contOptions,
					});
					const { sdkQuery: contQuery, ready: continuationReady } = continuation;
					queryCtx.activeQuery = contQuery;

					debug(`provider: continuation query, model=${cliModel}, resume=${resumeId.slice(0, 8)}, promptBlocks=${steerPrompt.length}`);

					const contMeter = newTurnMeter("continuation");
					const stopContExtraUsage = () => {
						for (const pending of queryCtx.pendingToolCalls.values()) { pending.resolve({ content: [{ type: "text", text: "Stopped: Extra Usage" }], isError: true }); }
						queryCtx.pendingToolCalls.clear();
						queryCtx.pendingResults.clear();
						try { contQuery.close(); } catch {}
					};
					try {
						await continuationReady;
						const { capturedSessionId: contSid } = await consumeQuery(continuation, customToolNameToPi, model, () => retired || wasAborted || epoch !== owner.epoch, queryCtx, stopContExtraUsage, contMeter);
						if (retired) return;
						if (wasAborted || epoch !== owner.epoch) throw new Error("Operation aborted");
						if (queryCtx.extraUsageBlocked || queryCtx.resultError) {
							throw new Error(queryCtx.resultError ?? EXTRA_USAGE_STOP_MESSAGE);
						}
						if (queryCtx.terminalTurn) {
							if (slot.s?.sessionId === queryCtx.mirrorSessionId) slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
							teardown();
							finalizeCurrentStream(queryCtx, "length");
							return;
						}
						const sid = contSid ?? resumeId;
						slot.s = { ...slot.s, sessionId: sid, cursor: queryCtx.history.length, cwd, history: queryCtx.history, completed: true };
					} finally {
						contMeter.close();
						contQuery.close();
					}
				}
			} finally {
				if (!tornDown) queryCtx.activeQuery = sdkQuery;
			}
			if (slot.s?.completed && slot.s.sessionId === queryCtx.mirrorSessionId && queryCtx.turnOutput) {
				if (isInvisibleReply(queryCtx.turnOutput)) {
					// Claude Code drops this reply on resume, so it is not a checkpoint or fork target.
					slot.s = { sessionId: slot.s.sessionId, cursor: queryCtx.history.length, cwd, history: queryCtx.history, needsRebuild: true, outputIds: slot.s.outputIds };
				} else {
					slot.s.finalAssistant = messageFingerprint(queryCtx.turnOutput);
					slot.s.finalUuid = queryCtx.lastAssistantUuid;
				}
				slot.s.textReplay = undefined;
				if (sideConversation && !isInvisibleReply(queryCtx.turnOutput)) {
					// OMP joins the rounds of a /btw turn into one text (runEphemeralTurn), and may save it trimmed.
					const { turnOutput, openedAt } = queryCtx;
					const text = queryCtx.roundText + visibleText(turnOutput);
					slot.s.textReplay = { at: openedAt, replies: [...new Set([text, text.trim()])].filter(Boolean)
						.map((replay) => messageFingerprint({ ...turnOutput, content: [{ type: "text", text: replay }] })) };
				}
			}
			if (retired) return;
			if (queryCtx.memory && queryCtx.currentPiStream) {
				teardown();
				failTurn(queryCtx, sessionKey, INCOMPLETE_STREAM);
				return;
			}

			teardown();
			if (slot.s?.completed) armWarming(false);
			finalizeCurrentStream(queryCtx, queryCtx.turnOutput?.stopReason);
		})
		.catch((error) => {
			if (retired) return;
			debug(`provider: query error, model=${cliModel}, aborted=${wasAborted}`);
			const sessionEnded = epoch !== owner.epoch;
			const aborted = sessionEnded || wasAborted;
			if (!sessionEnded && slot.s?.sessionId === queryCtx.mirrorSessionId) {
				slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
			}
			queryCtx.deferredUserMessages = [];
			teardown();
			if (sessionEnded || (aborted && !queryCtx.extraUsageBlocked)) {
				if (queryCtx.turnOutput) {
					queryCtx.turnOutput.stopReason = "aborted";
					queryCtx.turnOutput.errorMessage = error instanceof Error ? error.message : String(error);
				}
				const stream = queryCtx.currentPiStream;
				stream?.push({ type: "error", reason: "aborted", error: queryCtx.turnOutput! });
				markStreamComplete(stream);
				stream?.end();
				queryCtx.currentPiStream = null;
				return;
			}
			const msg = explainRateLimitFailure(queryCtx.extraUsageBlocked
				? EXTRA_USAGE_STOP_MESSAGE
				: queryCtx.resultError ?? errorMessage(error), queryCtx.rateLimitStop);
			failTurn(queryCtx, sessionKey, msg);
		})
		.finally(() => {
			teardown();
			if (persistent && retired && mirrorId) removeMirror(mirrorId, cwd);
		});

	return stream;
}

function failTurn(queryCtx: QueryContext, sessionKey: string, msg: string): void {
	const planLimit = isPlanLimitMessage(msg);
	const captureDenied = queryCtx.autoLearnCapture && queryCtx.resultError === CAPTURE_TOOL_ERROR;
	const schemaRetry = omp.capsSchemaRetries && msg === SCHEMA_ERROR;
	const stream = queryCtx.currentPiStream;
	if (stream && queryCtx.turnOutput) {
		// A plan-limit refusal is not assistant output, but Claude Code streams its
		// text, and OMP refuses to replay a failed turn that committed text — the
		// limit would end the turn instead of waiting for the reset. Drop the
		// refusal's own text so the failed turn has no content, like Codex's; real
		// partial work that is not part of the message stays in the transcript.
		if (queryCtx.failedResponse === "schema_enforcement_failed") {
			// Only the failed response is invalid. A queued steer may follow a complete reply.
			withdrawBlocks(queryCtx, (_block, index) => index < queryCtx.responseStart);
			if (schemaRetry) markSchemaFailure(queryCtx.turnOutput);
		} else if (planLimit || queryCtx.turnSawToolCall) {
			withdrawBlocks(queryCtx, (block) =>
				block.type !== "toolCall" && !(planLimit && block.type === "text" && isPlanLimitRefusal(block.text, msg)));
		}
		queryCtx.turnOutput.stopReason = "error";
		queryCtx.turnOutput.errorMessage = msg;
	}
	const toolIds = stream ? queryCtx.deliveredToolIds : queryCtx.turnToolCallIds;
	if (toolIds?.length && !captureDenied) bridgeSession().pendingToolRecoveries.set(sessionKey, { toolIds, error: stream ? undefined : msg });
	if (!stream) {
		// No tool result will come back to carry this error, e.g. after a capped call.
		if (queryCtx.extraUsageBlocked && !toolIds?.length) bridgeSession().ctx?.ui?.notify(msg.split("\n")[0], "error");
		return;
	}
	if (!queryCtx.turnStarted) ensureTurnStarted(queryCtx);
	stream.push({ type: "error", reason: "error", error: queryCtx.turnOutput! });
	markStreamComplete(stream);
	stream.end();
	queryCtx.currentPiStream = null;
	// OMP already receives the plan-limit error on the stream for display and retry.
	if (!planLimit && !captureDenied && !schemaRetry) bridgeSession().ctx?.ui?.notify(msg.split("\n")[0], "error");
}

const INCOMPLETE_STREAM = "Claude Code ended the stream before returning a terminal result";

// --- AskClaude: prompt and wait ---

async function promptAndWait(
	prompt: string,
	mode: AskClaudeMode,
	toolCalls: Map<string, ToolCallState>,
	signal: AbortSignal | undefined,
	options: {
		cwd: string;
		systemPrompt?: string[];
		forward?: ForwardSettings;
		model?: string;
		thinking?: string;
		isolated?: boolean;
		context?: Context["messages"];
		sessionId?: string;
		persistent?: boolean;
	},
): Promise<string> {
	const owner = bridgeSession();
	const { settings: providerSettings } = owner.provider;
	const epoch = owner.epoch;
	if (signal?.aborted || owner.closed) throw new Error("AskClaude cancelled");
	const cwd = options.cwd;
	const requestedModel = options.model ?? "opus";
	const model = resolveModel(owner.provider.models, requestedModel);
	const modelId = model?.id ?? requestedModel;
	const runtime = model ? runtimeForModel(model, owner.provider) : undefined;
	const cliModel = runtime?.cliModelId ?? modelId;

	// Shared mode: give Claude OMP's current history. Synced into a mirror of its own
	// (never the provider's: AskClaude only runs when another provider is active, so
	// a provider mirror would be stale), then forked so the run doesn't alter it.
	let resumeSessionId: string | null = null;
	if (!options.isolated && options.context?.length) {
		if (!options.persistent) throw new Error("AskClaude shared history requires a persistent OMP session. Use isolated delegation instead.");
		if (!options.sessionId) throw new Error("AskClaude shared context requires an OMP session identity");
		const contextWithPrompt = [...options.context, { role: "user" as const, content: prompt, timestamp: Date.now() }];
		const sessionKey = `askclaude:${options.sessionId}`;
		// Only the delegated prompt is new: OMP's history stays history even if it ends with user input.
		resumeSessionId = syncSharedSession(contextWithPrompt, cwd, undefined, cliModel, sessionKey,
			false, undefined, undefined, contextWithPrompt.length - 1).sessionId;
	}

	const policy = askClaudeToolPolicy(mode);
	// OMP does not expose the calling session's instruction catalog to extensions.
	// Do not resolve its instruction URLs via the process-global catalog.
	// A calling subagent's own role and completion rules are not the delegated Claude's.
	const append = composeAppend({ ...extractOmpPromptParts(options.systemPrompt), subagentPrompt: undefined, toolCatalog: undefined }, {
		personality: false, ...options.forward, skills: false,
		// Its Claude works with Claude Code's own tools, not OMP's, and gets no recalled memories it was not given.
		capabilities: false, memories: false,
	});
	const thinking = planThinking(model ?? {}, { reasoning: options.thinking });
	const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;

	debug("askClaude:",
		`mode=${mode} model=${modelId} cliModel=${cliModel} effort=${thinking.effort ?? (thinking.disabled ? "off" : "default")}`,
		`isolated=${options.isolated ?? false} resume=${resumeSessionId?.slice(0, 8) ?? "none"}`,
		`append=${append?.length ?? 0}ch promptLen=${prompt.length}`);

	const { sdkQuery, ready, reportLimit } = startQuery({
		prompt,
		options: {
			cwd,
			env: childEnv(runtime),
			tools: policy.tools,
			permissionMode: policy.permissionMode,
			...(policy.permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
			...(policy.allowedTools ? { allowedTools: policy.allowedTools } : {}),
			...(policy.disallowedTools ? { disallowedTools: policy.disallowedTools } : {}),
			includePartialMessages: true,
			// Claude Code's own tools run here, so its git guidance stays on.
			settingSources: ["user"] as SettingSource[],
			settings: claudeSettings({ gitInstructions: true }),
			systemPrompt: { type: "preset", preset: "claude_code", append },
			model: cliModel,
			strictMcpConfig: true,
			...thinkingOptions(thinking),
			...(resumeSessionId ? { resume: resumeSessionId, forkSession: true } : {}),
			persistSession: false,
			...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
			...makeCliDebugOptions("askclaude"),
		},
	});

	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		try { sdkQuery.close(); } catch {}
	};

	let responseText = "";
	let assistantText = "";
	let finalReason: string | undefined;
	let continued = false;
	let exhausted = false;
	let sdkMessageCount = 0;
	let textDeltaCount = 0;
	let resultSubtype: string | undefined;
	let limit: SDKRateLimitInfo | undefined;
	let failure: string | undefined;
	let forkedSessionId: string | undefined;
	const usage = new ReplyUsage(modelId);
	const unpriced = () => ({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
	const refusalWarned = new Set<string>();

	try {
		bridgeSession().stopQueries.add(close);
		signal?.addEventListener("abort", close, { once: true });
		if (signal?.aborted) throw new Error("AskClaude cancelled");
		await ready;
		for await (const message of sdkQuery) {
			if (signal?.aborted) break;
			sdkMessageCount++;
			if ((message.type === "stream_event" || message.type === "assistant") && !message.parent_tool_use_id) {
				usage.observe(message, unpriced, () => {});
			}

			switch (message.type) {
				case "system":
					if (message.subtype === "init") forkedSessionId = message.session_id;
					else if (message.subtype === "model_refusal_fallback") warnRefusal(message, refusalWarned, "askclaude");
					break;
				case "stream_event": {
					const event = (message as SDKMessage & { event: any }).event;
					if (!message.parent_tool_use_id) {
						if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
							responseText += event.delta.text;
							textDeltaCount++;
						} else if (event?.type === "message_delta" && event.delta?.stop_reason) {
							finalReason = event.delta.stop_reason;
							if (finalReason === "max_tokens") continued = true;
							if (finalReason === "tool_use") {
								continued = false;
								assistantText = responseText = "";
							}
						}
					}
					if (event?.type === "content_block_start" && event.content_block?.type === "tool_use") {
						toolCalls.set(event.content_block.id, { name: mapToolName(event.content_block.name), status: "running" });
					}
					break;
				}
				case "assistant": {
					if (!message.parent_tool_use_id && message.error === "max_output_tokens") {
						exhausted = true;
						break;
					}
					if (!message.parent_tool_use_id && message.message?.stop_reason != null) {
						finalReason = message.message.stop_reason;
					}
					for (const block of message.message?.content ?? []) {
						if (block.type === "text" && !message.parent_tool_use_id) assistantText += block.text;
						else if (block.type === "tool_use") {
							toolCalls.set(block.id, { name: mapToolName(block.name), status: "complete", rawInput: block.input });
						}
					}
					break;
				}
				case "rate_limit_event": {
					const info = message.rate_limit_info;
					limit = reportLimit(info, limit);
					if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
						close();
						throw new Error(EXTRA_USAGE_STOP_MESSAGE);
					}
					break;
				}
				case "result": {
					resultSubtype = message.subtype;
					const r = message as any;
					if (r.usage) {
						debug(`askClaude: result usage: in=${r.usage.input_tokens} out=${r.usage.output_tokens} cacheRead=${r.usage.cache_read_input_tokens ?? 0} cacheWrite=${r.usage.cache_creation_input_tokens ?? 0} turns=${r.num_turns ?? "?"}`);
						const served = usage.byModel();
						const [only] = served.keys();
						// The SDK's total can't be split, so a run that switched models uses what its responses reported.
						if (served.size < 2) recordCall({ ts: Date.now(), kind: "askclaude", model: only ?? cliModel, ...tokensFromReport(r.usage) });
						else for (const [id, tokens] of served) recordCall({ ts: Date.now(), kind: "askclaude", model: id ?? cliModel, ...tokens });
					}
					if (exhausted && message.subtype === "success" && message.is_error) throw new Error("AskClaude reply was truncated");
					if (isErrorResult(message)) failure ??= resultErrorText(message);
					else if (message.subtype === "success") {
						if (message.stop_reason != null) finalReason = message.stop_reason;
						responseText = (!continued && message.result) || assistantText || responseText;
					}
					break;
				}
			}
		}

		debug(`askClaude: done resultSubtype=${resultSubtype ?? "none"} sdkMessages=${sdkMessageCount} textDeltas=${textDeltaCount} responseLen=${responseText.length} toolCalls=${toolCalls.size}`);
		if (signal?.aborted || epoch !== owner.epoch) throw new Error("AskClaude cancelled");
		if (failure) throw new Error(failure);
		if (resultSubtype !== "success") throw new Error(INCOMPLETE_STREAM);
		const outcome = mapStopReason(finalReason);
		if (outcome.stop === "length") throw new Error("AskClaude reply was truncated");
		if (outcome.stop === "error") throw new Error(outcome.error);
		return responseText;
	} catch (error) {
		if (signal?.aborted || epoch !== owner.epoch) throw new Error("AskClaude cancelled");
		throw new Error(explainRateLimitFailure(errorMessage(error), limit));
	} finally {
		bridgeSession().stopQueries.delete(close);
		signal?.removeEventListener("abort", close);
		close();
		// The fork is a throwaway copy of the mirror; don't leave it on disk.
		if (resumeSessionId && forkedSessionId && forkedSessionId !== resumeSessionId) {
			removeMirror(forkedSessionId, cwd);
		}
	}
}


function forwardSettings(forward: ForwardSettings | undefined): ForwardSettings {
	return { personality: true, skills: true, capabilities: true, projectContext: true, appendText: true, memories: true, ...forward };
}

// --- Extension registration ---

const DEFAULT_TOOL_DESCRIPTION_FULL = "Delegate to Claude (running in Claude Code) for a second opinion or analysis (code review, architecture questions, debugging theories), or to autonomously handle a task. Defaults to read-only mode — use full mode when the user wants to delegate a task that requires changes. Prefer to handle straightforward tasks yourself.";
const DEFAULT_TOOL_DESCRIPTION = "Delegate to Claude (running in Claude Code) for a second opinion or analysis (code review, architecture questions, debugging theories). Read-only — Claude can explore the codebase but not make changes. Prefer to handle straightforward tasks yourself.";

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;


// OMP refreshes its Anthropic catalog daily; the catalog bundled with OMP only changes with
// an OMP release. Read the refreshed one from OMP's cache through OMP's own catalog manager:
// offline (no network, no credentials) and before any user override, since models.yml
// overrides on `anthropic` describe that provider, not Claude Code. Registering it at load,
// before OMP restores a session's model, lets a session on a newer model resume normally.
async function liveAnthropicCatalog() {
	try {
		const { models } = await createModelManager(anthropicModelManagerOptions()).refresh("offline");
		if (models.length) return models;
	} catch (err) {
		debug("catalog: OMP's cached Anthropic catalog unavailable, using the bundled one");
	}
	return getModels("anthropic");
}

export default async function (pi: ExtensionAPI) {
	// OMP's prepared-extension loader passes the binding cwd to the concrete API.
	// Without it we can't enforce a workspace policy when registering a tool.
	const bindingCwd = "cwd" in pi && typeof pi.cwd === "string" ? pi.cwd : undefined;
	const config = loadConfig(bindingCwd);
	debug(`load: ${CLIENT_APP} module=${moduleInstanceId}`);
	const providerSettings: ProviderSettings = config.provider ?? {};
	const longContext = longContextFor(providerSettings);
	const catalog = withSupplementalModels(await liveAnthropicCatalog());
	const models = buildModels(catalog, providerSettings.excludeModels);
	const prices = new Map(buildModels(catalog, []).map((m) => [m.id, m.cost as Model<any>["cost"]]));
	// Display the actual cache lifetime Claude Code is told to use on either tier.
	const cacheSeconds = promptCacheSeconds(providerSettings.promptCacheTtl);
	const registeredModels = buildVariantModels(models, longContext)
		.map((m) => cacheSeconds ? { ...m, promptCache: { short: cacheSeconds, long: cacheSeconds } } : m);

	const owner = new BridgeSession({ settings: providerSettings, longContext, models, prices });
	const clearSessions = (event: string) => bridgeScope.run(owner, () => {
		owner.epoch++;
		discardWarmRecipe(owner);
		// The user is leaving the conversation its subagents worked for.
		if (owner.ctx?.agent?.kind !== "sub") {
			mainDepartures++;
			for (const parked of parkedSessions.values()) discardWarmRecipe(parked);
		}
		owner.warmBlocked = false;
		owner.revived = false;
		for (const stop of owner.stopQueries) stop();
		owner.stopQueries.clear();
		owner.activeQueryContexts.clear();
		debug(`${event}: clearing ${owner.sessions.size} session mirror(s)`);
		for (const [key, state] of owner.sessions) {
			if (!isSideConversation(key)) continue;
			// Out of the map first, so its own list doesn't keep its directories.
			owner.sessions.delete(key);
			removeMirror(state.sessionId, state.cwd, state.outputIds);
		}
		owner.sessions.clear();
		owner.pendingToolRecoveries.clear();
		owner.refusalWarned.clear();
		owner.lastCalls.clear();
		owner.rewrittenSessions.clear();
		owner.rolledBackSessions.clear();
	});
	let authNoticeShown = false;
	const askPrivacy = new WeakMap<object, ompSettings.Settings>();
	// Older OMP releases may not export this policy module; only delegation fails closed.
	const secretPolicy = await import("@oh-my-pi/pi-coding-agent/secrets/settings").catch(() => undefined);
	// OMP 19.4.2 replaced the boolean with "auto" | "on" | "off" (false migrates to "off").
	// Anything but an explicit off, including an unknown value, counts as hidden.
	const secretsOff = (settings: ompSettings.Settings) => {
		const mode: unknown = secretPolicy?.cfgSecretsEnabled.get(settings);
		return mode === "off" || mode === false;
	};
	pi.on("session_start", (_event, ctx) => {
		// The runner scopes settings to this binding during lifecycle events.
		// Resolve here, not from the tool: another session can share its cwd.
		const settings = ompSettings.findScopedSettings?.();
		owner.settings = settings;
		if (settings && ctx.sessionManager) askPrivacy.set(ctx.sessionManager, settings);
		owner.ctx = ctx;
		owner.closed = false;
		owner.startedAtDeparture = mainDepartures;
		if (ctx.agent?.kind !== "sub") mainSession = owner;
		takeParkedSession(owner, ctx.sessionManager?.getSessionId?.());
		// Default billing leaves Claude Code's auth untouched; say so when the environment
		// would route it somewhere other than the user's Claude login.
		const billing = providerSettings.billing ?? "inherit";
		const notice = billing === "inherit" ? authRouteNotice() : undefined;
		if (notice && !authNoticeShown) {
			authNoticeShown = true;
			ctx.ui?.notify?.(notice, "warning");
		}
	});
	pi.on("before_provider_request", (_event, ctx) => {
		const binding = bindingScope.getStore();
		if (!binding) return;
		owner.ctx ??= ctx;
		binding.owner = owner;
	});
	pi.on("session_switch", (event) => clearSessions(`session_switch:${event.reason}`));
	pi.on("session_branch", () => clearSessions("session_branch"));
	pi.on("session_shutdown", (_event, ctx) => {
		if (mainSession === owner) mainSession = undefined;
		owner.closed = true;
		parkSession(owner, ctx.sessionManager?.getSessionId?.(), () => clearSessions("session_shutdown"));
		owner.ctx = undefined;
	});

	// /compact and session-tree navigation rewrite OMP's history under the bridge;
	// force the next call down the REBUILD path so Claude Code sees the new history.
	// (Compaction itself needs no takeover: OMP's summary call is tool-less and runs
	// through the isolated one-shot path.)
	const markRebuild = (event: string) => {
		discardWarmRecipe(owner);
		const rotatedMirrors = new Set<string>();
		for (const active of [...owner.activeQueryContexts]) {
			if (active.mirrorSessionId) rotatedMirrors.add(active.mirrorSessionId);
			if (active.memory?.idle || !active.currentPiStream) active.retire?.();
		}
		const { sessions, lastCalls, rewrittenSessions } = owner;
		for (const [key, state] of sessions) {
			debug(`${event}: marking needsRebuild on ${key} (${state.sessionId.slice(0, 8)})`);
			sessions.set(key, {
				...state,
				needsRebuild: true,
				forceRotate: state.forceRotate || rotatedMirrors.has(state.sessionId),
				cleanBytes: undefined,
				cleanCursor: undefined,
				toolRounds: undefined,
				completed: false,
			});
		}
		// The next request's cache miss follows from the rewrite; the ledger says so.
		for (const key of lastCalls.keys()) rewrittenSessions.set(key, "OMP rewrote the history (compaction or /tree)");
	};
	pi.on("cache_warming_decision", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID || event.action === "compact") return undefined;
		const recipe = ctx.sessionManager?.getSessionFile() ? readyWarmRecipe(owner, ctx.model) : undefined;
		if (!recipe || event.method === "prewarm") return event.action === "warm" ? { action: "stop" } : undefined;
		const action = subscriptionWarmingAction(event,
			ctx.isIdle() && providerSettings.cacheWarming !== "omp" && recipe.onSubscription);
		debug(`cache-warm decision: omp=${event.action} bridge=${action ?? "-"} p=${event.continuationProbability} miss=$${event.missCost.toFixed(4)} warm=$${event.warmCost.toFixed(4)}`);
		return action ? { action } : undefined;
	});
	pi.on("session_compact", (event) => markRebuild(`session_compact:fromExtension=${event.fromExtension}`));
	pi.on("session_tree", () => markRebuild("session_tree"));

	// /claude-usage [hours]: what the bridge spent from the ledger, with any cache misses
	// or usage Claude Code reported that the bridge never saw.
	pi.registerCommand("claude-usage", {
		description: "Claude bridge usage and cache misses: /claude-usage [hours] | off",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "off") {
				ctx.ui.setWidget("claude-bridge-usage", undefined);
				return;
			}
			const hours = Number(arg) > 0 ? Number(arg) : 24;
			try {
				const summary = summarizeLedger(readLedger(LEDGER_PATH, Date.now() - hours * 3_600_000));
				ctx.ui.setWidget("claude-bridge-usage", [...formatReport(summary, hours, LEDGER_PATH), "  (/claude-usage off to close)"]);
			} catch (error) {
				ctx.ui.notify(`Claude bridge: could not read usage ledger (${errorMessage(error)})`, "warning");
			}
		},
	});

	// --- Provider ---
	//
	// OMP clears registrations for this extension path and replays each load's
	// registrations, even when a subagent shares the parent's registry.
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: "claude-bridge",
		apiKey: "not-used",
		api: "claude-bridge",
		rules: { "preserves-max-output-tokens": false, "stops-output-at-context-window": true },
		models: registeredModels,
		streamSimple: (model, context, options) => streamClaudeAgentSdk(owner, model, context, options),
		// OMP's Usage panel. Read from disk on each fetch so every OMP process shows
		// the latest figures Claude Code reported, whichever process ran the turn.
		usage: {
			id: PROVIDER_ID,
			fetchUsage: async () => {
				try { return buildUsageReport(PROVIDER_ID, await readUsageState(usageStatePath(process.env, owner.ctx?.cwd))); }
				catch { return null; }
			},
		},
	});

	// --- AskClaude tool ---

	const askConf = config.askClaude;
	const registeredAllowsFull = askConf?.allowFullMode !== false;
	const defaultMode = askConf?.defaultMode ?? "read";

	const modeValues = registeredAllowsFull ? ["read", "full", "none"] as const : ["read", "none"] as const;
	type AskClaudeToolParams = {
		prompt: string;
		mode?: "full" | "read" | "none";
		model?: string;
		thinking?: string;
		isolated?: boolean;
	};

	const readAskClaudeParams = (value: unknown, requirePrompt: boolean): AskClaudeToolParams => {
		if (!value || typeof value !== "object") {
			if (requirePrompt) throw new Error("AskClaude prompt must be a string");
			return { prompt: "" };
		}
		if (!("prompt" in value) || typeof value.prompt !== "string") {
			if (requirePrompt) throw new Error("AskClaude prompt must be a string");
			return { prompt: "" };
		}
		const parsed: AskClaudeToolParams = { prompt: value.prompt };
		if ("mode" in value && (value.mode === "full" || value.mode === "read" || value.mode === "none")) parsed.mode = value.mode;
		if ("model" in value && typeof value.model === "string") parsed.model = value.model;
		if ("thinking" in value && typeof value.thinking === "string") parsed.thinking = value.thinking;
		if ("isolated" in value && typeof value.isolated === "boolean") parsed.isolated = value.isolated;
		return parsed;
	};

	let modeDesc = `"read" (default): questions about the codebase — review, analysis, explain. "none": general knowledge only (no file access).`;
	if (registeredAllowsFull) modeDesc += ` "full": allows writing and bash execution (careful: runs without feedback to OMP).`;
	const defaultModel = askConf?.defaultModel ?? "opus";

	if (bindingCwd && askConf?.enabled !== false) {
		owner.askClaudeToolName = askConf?.name ?? "AskClaude";
		const askClaudeParams = Type.Object({
			prompt: Type.String({ description: "The question or task for Claude. By default Claude sees the full conversation history. Don't research up front, let Claude explore." }),
			mode: Type.Optional(StringEnum(modeValues, { description: modeDesc })),
			model: Type.Optional(Type.String({ description: `Claude model ("opus", "sonnet", "haiku", "fable" pick the newest of that family, or a full id). Defaults to "${defaultModel}".` })),
			thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, { description: "Thinking effort level. Omit to use Claude Code's default." })),
			isolated: Type.Optional(Type.Boolean({ description: "When true, Claude sees only this prompt (clean session). When false (default), Claude sees the full conversation history." })),
		});
		pi.registerTool<typeof askClaudeParams>({
			name: owner.askClaudeToolName,
			label: askConf?.label ?? "Ask Claude",
			description: askConf?.description ?? (registeredAllowsFull ? DEFAULT_TOOL_DESCRIPTION_FULL : DEFAULT_TOOL_DESCRIPTION),
			parameters: askClaudeParams,
			// Without full mode it can only read, so OMP's approval tier can say so.
			approval: registeredAllowsFull ? "exec" : "read",
			renderCall(args, _options, theme) {
				const params = readAskClaudeParams(args, false);
				let text = theme.fg("mdLink", theme.bold("AskClaude "));
				const mode = params.mode ?? defaultMode;
				const tags: string[] = [];
				if (mode !== defaultMode) tags.push(`mode=${mode}`);
				if (params.model) tags.push(`model=${params.model}`);
				if (params.thinking) tags.push(`thinking=${params.thinking}`);
				if (params.isolated) tags.push("isolated");
				if (tags.length) text += `${theme.fg("accent", `[${tags.join(", ")}]`)} `;
				const truncated = params.prompt.length > PREVIEW_MAX_CHARS ? params.prompt.substring(0, PREVIEW_MAX_CHARS) : params.prompt;
				const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
				text += theme.fg("muted", `"${lines.join("\n")}"`);
				if (params.prompt.length > PREVIEW_MAX_CHARS || params.prompt.split("\n").length > PREVIEW_MAX_LINES) text += theme.fg("dim", " …");
				return textBlock(text);
			},
			renderResult(result, { expanded, isPartial }, theme) {
				if (isPartial) {
					const status = result.content[0]?.type === "text" ? result.content[0].text : "working...";
					return textBlock(theme.fg("mdLink", "◉ Claude ") + theme.fg("muted", status));
				}

				const details = result.details as { prompt?: string; executionTime?: number; actions?: string; error?: boolean } | undefined;
				const body = result.content[0]?.type === "text" ? result.content[0].text : "";

				let text = details?.error
					? theme.fg("error", "✗ Claude error")
					: theme.fg("mdLink", "✓ Claude");

				if (details?.executionTime) text += ` ${theme.fg("dim", `${(details.executionTime / 1000).toFixed(1)}s`)}`;
				if (details?.actions) text += ` ${theme.fg("muted", details.actions)}`;

				if (expanded) {
					if (details?.prompt) text += `\n${theme.fg("dim", `Prompt: ${details.prompt}`)}`;
					if (details?.prompt && body) text += `\n${theme.fg("dim", "─".repeat(40))}`;
					if (body) text += `\n${theme.fg("toolOutput", body)}`;
				} else {
					const truncated = body.length > PREVIEW_MAX_CHARS ? body.substring(0, PREVIEW_MAX_CHARS) : body;
					const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
					if (lines.length) text += `\n${theme.fg("toolOutput", lines.join("\n"))}`;
					if (body.length > PREVIEW_MAX_CHARS || body.split("\n").length > PREVIEW_MAX_LINES) text += `\n${theme.fg("dim", "… (expand to see all)")}`;

				}

				return textBlock(text);
			},
			async execute(_id, params, signal, onUpdate, ctx) {
				const privacy = ctx.sessionManager && askPrivacy.get(ctx.sessionManager);
				if (!privacy || !secretsOff(privacy)) {
					return {
						content: [{ type: "text" as const, text: "AskClaude only runs when OMP’s Hide Secrets (`secrets.enabled`) is off, because it does not go through OMP’s secret filter. Here it is on or auto, or its setting could not be read. To ask Claude anyway, the user can type `^` in the prompt, pick a claude-bridge model and send the request: OMP then runs Claude as a subagent, which does use the filter. Tell the user this; do not change the setting or delegate another way yourself." }],
						details: { error: true },
						isError: true,
					};
				}
				// Guard: circular delegation
				if (ctx.model?.baseUrl === "claude-bridge") {
					debug("askClaude: blocked circular delegation (active provider is claude-bridge)");
					return {
						content: [{ type: "text" as const, text: "Error: AskClaude cannot be used when the active provider is claude-bridge — you're already running through Claude Code." }],
						details: { error: true },
						isError: true,
					};
				}

				// /move keeps the tool registered but changes the session cwd.
				const cwd = ctx.cwd;
				const liveAskConf = loadConfig(cwd).askClaude;
				if (liveAskConf?.enabled === false) {
					return {
						content: [{ type: "text" as const, text: "AskClaude is disabled in the current workspace." }],
						details: { error: true },
						isError: true,
					};
				}

				const askParams = readAskClaudeParams(params, true);
				let mode: AskClaudeMode;
				try {
					const allowFullMode = registeredAllowsFull && liveAskConf?.allowFullMode !== false;
					const liveDefaultMode = liveAskConf?.defaultMode;
					mode = resolveAskClaudeMode(askParams.mode, {
						defaultMode: !allowFullMode && liveDefaultMode === "full" ? "read" : liveDefaultMode,
						allowFullMode,
					});
				} catch (error) {
					return {
						content: [{ type: "text" as const, text: errorMessage(error) }],
						details: { error: true },
						isError: true,
					};
				}
				const isolated = askParams.isolated ?? liveAskConf?.defaultIsolated ?? false;
				const branch = isolated ? undefined
					: filterProviderReplayMessages(convertToLlm(buildSessionContext(ctx.sessionManager.getBranch()).messages));
				const history = branch && cfgImagesBlockImages.get(privacy)
					? replaceLlmImagesWithText(branch, "Image reading is disabled.")
					: branch;
				const toolCalls = new Map<string, ToolCallState>();
				const start = Date.now();

				const progressInterval = setInterval(() => {
					const elapsed = ((Date.now() - start) / 1000).toFixed(0);
					const summary = buildActionSummary(toolCalls, cwd);
					const status = summary ? `${elapsed}s — ${summary}` : `${elapsed}s — working...`;
					onUpdate?.({
						content: [{ type: "text", text: status }],
						details: { prompt: askParams.prompt, executionTime: Date.now() - start },
					});
				}, 1000);

				try {
					const responseText = await bridgeScope.run(owner, () => promptAndWait(askParams.prompt, mode, toolCalls, signal, {
						cwd,
						systemPrompt: ctx.getSystemPrompt(),
						forward: liveAskConf?.forward,
						model: askParams.model ?? liveAskConf?.defaultModel,
						thinking: askParams.thinking,
						isolated,
						persistent: Boolean(ctx.sessionManager.getSessionFile()),
						sessionId: isolated ? undefined : ctx.sessionManager.getSessionId(),
						context: history,
					}));
					if (signal?.aborted) throw new Error("AskClaude cancelled");
					onUpdate?.({ content: [{ type: "text", text: "" }], details: {} });
					const executionTime = Date.now() - start;
					const actions = buildActionSummary(toolCalls, cwd);

					const text = actions
						? `${responseText}\n\n[Claude actions: ${actions}]`
						: responseText;
					return {
						content: [{ type: "text" as const, text }],
						details: { prompt: askParams.prompt, executionTime, actions },
					};
				} catch (err) {
					debug(`askClaude error: mode=${mode}, isolated=${isolated}, elapsed=${((Date.now() - start) / 1000).toFixed(1)}s`);
					const msg = errorMessage(err);
					return {
						content: [{ type: "text" as const, text: `Error: ${msg}` }],
						details: { prompt: askParams.prompt, executionTime: Date.now() - start, error: true },
						isError: true,
					};
				} finally {
					clearInterval(progressInterval);
				}
			},
		});
	}
}
