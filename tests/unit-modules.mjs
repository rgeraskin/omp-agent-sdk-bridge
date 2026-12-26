import test from "node:test";
import assert from "node:assert/strict";

import { authRouteNotice, ccChildEnv, outputTokenLimit } from "../src/child-env.ts";
import { effortFor, planThinking } from "../src/effort.ts";
import { askClaudeToolPolicy, resolveAskClaudeMode, READ_ONLY_TOOLS } from "../src/askclaude-tools.ts";
import { composeAppend, droppedPromptBlocks, extractOmpPromptParts, isAgentPrompt } from "../src/omp-prompt.ts";
import { convertPiMessages } from "../src/convert.ts";
import { ompFeatures } from "../src/omp-version.ts";
import { buildActionSummary, formatToolAction, shortPath } from "../src/askclaude-ui.ts";

// --- child env ---

test("subscription billing strips API keys / gateways so the claude.ai login is used", () => {
	const env = ccChildEnv({ billing: "subscription" }, {
		PATH: "/bin", ANTHROPIC_API_KEY: "sk-x", ANTHROPIC_BASE_URL: "http://gw", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_OAUTH_TOKEN: "tok",
	});
	assert.equal(env.ANTHROPIC_API_KEY, undefined);
	assert.equal(env.ANTHROPIC_BASE_URL, undefined);
	assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
	assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "tok", "setup-token subscription auth is kept");
	assert.equal(env.PATH, "/bin");
});

test("default billing is inherit: Claude Code's auth methods are never removed unasked", () => {
	const env = ccChildEnv({}, { ANTHROPIC_API_KEY: "sk-x", CLAUDE_CODE_USE_BEDROCK: "1" });
	assert.equal(env.ANTHROPIC_API_KEY, "sk-x");
	assert.equal(env.CLAUDE_CODE_USE_BEDROCK, "1");
});

test("authRouteNotice names variables that would bypass the Claude login, ignoring Anthropic's own URL", () => {
	assert.equal(authRouteNotice({}), undefined);
	assert.equal(authRouteNotice({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" }), undefined);
	assert.match(authRouteNotice({ ANTHROPIC_API_KEY: "sk" }), /ANTHROPIC_API_KEY may route/);
	assert.match(authRouteNotice({ ANTHROPIC_BASE_URL: "http://localhost:8080", CLAUDE_CODE_USE_VERTEX: "1" }), /ANTHROPIC_BASE_URL, CLAUDE_CODE_USE_VERTEX may route/);
	assert.doesNotMatch(authRouteNotice({ ANTHROPIC_API_KEY: "sk-secret" }), /sk-secret/, "never echoes values");
});

test("apiKey billing requires a key; inherit leaves auth alone", () => {
	assert.throws(() => ccChildEnv({ billing: "apiKey" }, {}), /ANTHROPIC_API_KEY is not set/);
	assert.equal(ccChildEnv({ billing: "apiKey" }, { ANTHROPIC_API_KEY: "sk" }).ANTHROPIC_API_KEY, "sk");
	assert.equal(ccChildEnv({ billing: "inherit" }, { ANTHROPIC_BASE_URL: "http://gw" }).ANTHROPIC_BASE_URL, "http://gw");
});

test("mixed-case billing variables follow Windows semantics without changing inherit", () => {
	const parent = { Anthropic_Api_Key: "fixture", anthropic_auth_token: "fixture", Claude_Code_Use_Vertex: "1" };
	const subscription = ccChildEnv({ billing: "subscription" }, parent);
	const inherited = ccChildEnv({ billing: "inherit" }, parent);
	const names = Object.keys(parent);
	assert.deepEqual(names.filter((name) => Object.hasOwn(inherited, name)), names);
	if (process.platform === "win32") {
		assert.deepEqual(names.filter((name) => Object.hasOwn(subscription, name)), []);
		const apiKey = ccChildEnv({ billing: "apiKey" }, parent);
		assert.ok(Object.hasOwn(apiKey, "Anthropic_Api_Key"));
	} else {
		assert.deepEqual(names.filter((name) => Object.hasOwn(subscription, name)), names);
		assert.throws(() => ccChildEnv({ billing: "apiKey" }, parent), /ANTHROPIC_API_KEY is not set/);
	}
});

test("guards always win, the client app is named, parent CC session markers are dropped", () => {
	const env = ccChildEnv({ clientApp: "omp-agent-sdk-bridge/1.0.0" }, {
		DISABLE_AUTO_COMPACT: "0", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: "abc",
	});
	assert.equal(env.DISABLE_AUTO_COMPACT, "1");
	assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
	assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
	assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, "omp-agent-sdk-bridge/1.0.0");
	assert.equal(env.CLAUDECODE, undefined);
	assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined, "the SDK stamps its own entrypoint");
	assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
});

test("tool input streams as Claude writes it unless the user opted out", () => {
	assert.equal(ccChildEnv({}, {}).CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING, "1");
	assert.equal(ccChildEnv({}, { CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "0" }).CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING, "0");
});

// Compliance rule (see AGENTS.md): the bridge configures Claude Code only through
// interfaces Anthropic documents. Every variable it sets must be on this list, each
// checked against code.claude.com/docs/en/env-vars or the Agent SDK's own docs.
const DOCUMENTED_CHILD_ENV = new Set([
	"ENABLE_CLAUDEAI_MCP_SERVERS", "DISABLE_AUTO_COMPACT", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
	"CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS", "CLAUDE_AGENT_SDK_CLIENT_APP", "CLAUDE_CODE_DISABLE_1M_CONTEXT",
	"CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK", "CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK",
	"CLAUDE_CODE_PROMPT_CACHE_TTL", "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL", "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING",
]);

test("the bridge sets only Claude Code variables that Anthropic documents", () => {
	for (const billing of ["inherit", "subscription", "apiKey"]) {
		const env = ccChildEnv({ billing, clientApp: "omp-agent-sdk-bridge/1.0.0", disableOneMContext: true, maxOutputTokens: 256, disableRefusalFallback: true, disableModelAccessFallback: true }, billing === "apiKey" ? { ANTHROPIC_API_KEY: "sk" } : {});
		const added = Object.keys(env).filter((k) => k !== "ANTHROPIC_API_KEY");
		assert.deepEqual(added.filter((k) => !DOCUMENTED_CHILD_ENV.has(k)), [], billing);
	}
});

test("an OMP response limit never raises a smaller inherited output limit", () => {
	const parent = { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128" };
	assert.equal(outputTokenLimit(1024, parent), 128);
	assert.equal(outputTokenLimit(64, parent), 64);
	assert.equal(outputTokenLimit(64, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "invalid" }), 64);
	assert.equal(ccChildEnv({ maxOutputTokens: outputTokenLimit(64, parent) }, parent).CLAUDE_CODE_MAX_OUTPUT_TOKENS, "64");
	assert.equal(ccChildEnv({}, parent).CLAUDE_CODE_MAX_OUTPUT_TOKENS, "128");
	for (const limit of [0, -2, 1.5, NaN, Infinity]) assert.throws(() => outputTokenLimit(limit, parent), /positive integer/);
});

test("fallback switches set their own variable, and leaving one off keeps an inherited choice", () => {
	const refusal = "CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK";
	const access = "CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK";
	const parent = {};
	const one = ccChildEnv({ disableRefusalFallback: true }, parent);
	assert.deepEqual([one[refusal], one[access]], ["1", undefined]);
	const both = ccChildEnv({ disableRefusalFallback: true, disableModelAccessFallback: true }, parent);
	assert.deepEqual([both[refusal], both[access]], ["1", "1"]);
	assert.deepEqual(parent, {});
	for (const off of [undefined, false]) {
		const env = ccChildEnv({ disableRefusalFallback: off, disableModelAccessFallback: off }, { [refusal]: "1" });
		assert.deepEqual([env[refusal], access in env], ["1", false]);
	}
});

test("building the child env never mutates the parent env", () => {
	const parent = { ANTHROPIC_API_KEY: "sk" };
	ccChildEnv({}, parent);
	assert.deepEqual(parent, { ANTHROPIC_API_KEY: "sk" });
	assert.equal(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined);
});

// --- thinking / effort ---

const adaptive = { thinking: { mode: "anthropic-adaptive", efforts: ["low", "medium", "high", "xhigh", "max"] } };
const sonnet46 = { thinking: { mode: "anthropic-adaptive", efforts: ["low", "medium", "high"] } };
const haiku45 = { thinking: { mode: "budget", efforts: ["minimal", "low", "medium", "high", "xhigh"] } };

test("effort maps OMP levels and clamps to what the model supports", () => {
	assert.equal(effortFor(adaptive, "minimal"), "low");
	assert.equal(effortFor(adaptive, "xhigh"), "xhigh");
	assert.equal(effortFor(adaptive, "max"), "max");
	assert.equal(effortFor(sonnet46, "xhigh"), "high");
	assert.equal(effortFor(sonnet46, "max"), "high");
	assert.equal(effortFor(haiku45, "high"), undefined, "budget-mode models keep Claude Code's default");
	assert.equal(effortFor(adaptive, undefined), undefined);
});

test("thinking off is an explicit disable, not just 'no effort'", () => {
	assert.deepEqual(planThinking(adaptive, { disableReasoning: true, reasoning: "high" }), { disabled: true });
	assert.deepEqual(planThinking(adaptive, { forceReasoningOff: true }), { disabled: true });
	assert.deepEqual(planThinking(adaptive, { reasoning: "high" }), { effort: "high", display: "summarized" });
	assert.deepEqual(planThinking(adaptive, { reasoning: "high", hideThinkingSummary: true }), { effort: "high", display: "omitted" });
});

// --- AskClaude tool policy ---

test("AskClaude read mode is an allowlist with no command execution and no bypass", () => {
	const p = askClaudeToolPolicy("read");
	assert.deepEqual(p.tools, READ_ONLY_TOOLS);
	for (const t of ["Bash", "PowerShell", "Monitor", "Write", "Edit", "NotebookEdit", "Agent"]) assert.ok(!p.tools.includes(t), t);
	assert.equal(p.permissionMode, "dontAsk");
	assert.deepEqual(askClaudeToolPolicy("none").tools, []);
	const full = askClaudeToolPolicy("full");
	assert.equal(full.permissionMode, "bypassPermissions");
	assert.ok(full.disallowedTools.includes("AskUserQuestion"));
});

test("AskClaude execution resolves defaults and rejects forbidden full access", () => {
	assert.equal(resolveAskClaudeMode(undefined), "read");
	assert.equal(resolveAskClaudeMode(undefined, { defaultMode: "none" }), "none");
	assert.equal(resolveAskClaudeMode("read", { defaultMode: "full", allowFullMode: false }), "read");
	assert.equal(resolveAskClaudeMode("none", { allowFullMode: false }), "none");
	assert.equal(resolveAskClaudeMode("full", { allowFullMode: true }), "full");
	assert.equal(resolveAskClaudeMode(undefined, { defaultMode: "full" }), "full");
	for (const mode of [undefined, "full"]) {
		assert.throws(
			() => resolveAskClaudeMode(mode, { defaultMode: "full", allowFullMode: false }),
			/AskClaude full mode is disabled by allowFullMode/,
		);
	}
});

// --- OMP prompt projection (synthetic; the real renderer is covered by tests/contract-omp.ts) ---

// OMP marks its sections with "⁂" since 18.18.2 and "§" before that.
const promptBlock = (marker) => [
	"RFC 2119 keywords...", "", `${marker} Role`, "You are omp's trusted coding assistant.", "",
	"# Personality", "You are Daisy.", "## Examples", "“Oh… hi, love.”", "",
	`${marker} Runtime`, "# Skills & Rules", "Matching skill → MUST read `skill://<name>` first.", "<skills>", "- demo: Demo", "</skills>", "",
	"# Internal URLs", "- `skill://<name>`: instructions", "", `${marker} Tool Policy`, "harness stuff",
].join("\n");
const block0 = promptBlock("⁂");
const block1 = [
	"<project-context>", "<workstation>", "- OS: win32", "</workstation>",
	"<repo-rules>", '<file path="C:/Users/me/.omp/agent/AGENTS.md">', "Use ~/.omp/agent/PERSONALITY.md and run omp plugin list.", "</file>", "</repo-rules>",
	"</project-context>", "", "<critical>", "- harness critical", "</critical>", "", "APPEND TEXT",
].join("\n");

for (const marker of ["⁂", "§"]) test(`extracts persona, skills, project context and append text; leaves harness sections out (${marker})`, () => {
	const parts = extractOmpPromptParts([promptBlock(marker), block1]);
	assert.equal(parts.personality, "# Personality\nYou are Daisy.\n## Examples\n“Oh… hi, love.”");
	assert.match(parts.skillsAndRules, /<skills>\n- demo: Demo\n<\/skills>/);
	assert.doesNotMatch(parts.skillsAndRules, /Internal URLs/);
	assert.match(parts.projectContext, /^<project-context>[\s\S]*<\/project-context>$/);
	assert.equal(parts.appendText, "APPEND TEXT");

	const append = composeAppend(parts);
	assert.doesNotMatch(append, /trusted coding assistant|Runtime|Tool Policy|harness stuff|harness critical/);
	assert.match(append, /mcp__custom-tools__read/, "skill:// reading is pointed at the bridged read tool");
});

test("user content is forwarded verbatim: no renaming of omp paths or words", () => {
	const append = composeAppend(extractOmpPromptParts([block0, block1]));
	assert.match(append, /~\/\.omp\/agent\/PERSONALITY\.md/);
	assert.match(append, /run omp plugin list/);
	assert.doesNotMatch(append, /environment plugin list|~\/\.claude\/agent/);
});

test("projection switches and agent-prompt detection", () => {
	const parts = extractOmpPromptParts([block0, block1]);
	assert.doesNotMatch(composeAppend(parts, { personality: false }), /Daisy/);
	assert.equal(composeAppend({}), undefined);
	assert.ok(isAgentPrompt([block0, block1]));
	assert.ok(!isAgentPrompt(["You are a summarizer."]));
});

const subagentBlock = (marker) => [
	`${marker} Role`, "You are the contract reviewer.", "", `${marker} Context`, "SHARED CONTEXT: stay read-only.", "",
	`${marker} Coop`, "You are operating on a piece of work assigned to you by the main agent.", "",
	`${marker} Completion`, "Execute; your final message is your result.",
].join("\n");

for (const marker of ["⁂", "§"]) test(`a subagent's own prompt block is forwarded verbatim and last, at any index (${marker})`, () => {
	const head = promptBlock(marker);
	const sub = subagentBlock(marker);
	for (const blocks of [
		[head, block1, sub],
		[head, "# Browser user sessions\nnotes", "commit hint", block1, sub],
		[head, block1, sub, "<memories>\nrecalled\n</memories>"],
		[head, sub, block1],
		[head, block1, sub, `${marker} Role\nA user-authored example`],
		[head, block1, sub, `${marker} Role\n${marker} Coop\n${marker} Completion\nSee the guide`],
		[head, block1, sub, `${marker} Role\n\n${marker} Coop\n\n${marker} Completion\nSee the guide`],
		[head, block1, sub, `${marker} Role\n\n${marker} Coop\nnotes\n\n${marker} Completion\n`],
		[head, block1, sub.replaceAll("\n", "\r\n")],
	]) {
		const sub = blocks.find((block) => block.includes("contract reviewer"));
		const parts = extractOmpPromptParts(blocks);
		assert.equal(parts.subagentPrompt, sub);
		const append = composeAppend(parts, { personality: false, skills: false, projectContext: false, appendText: false });
		assert.equal(append, sub, "no forward switch turns the subagent's instructions off");
		assert.ok(composeAppend(parts).endsWith(`APPEND TEXT\n\n${sub}`));
		assert.doesNotMatch(composeAppend(parts), /trusted coding assistant|Tool Policy|harness stuff|harness critical/);
	}
});

for (const marker of ["⁂", "§"]) test(`a subagent prompt without a project block is still projected (${marker})`, () => {
	const sub = subagentBlock(marker);
	const blocks = [promptBlock(marker), sub, "EXTENSION NOTE"];
	assert.ok(isAgentPrompt(blocks));
	const append = composeAppend(extractOmpPromptParts(blocks));
	assert.match(append, /- demo: Demo/);
	assert.ok(append.endsWith(`\n\n${sub}`));
	assert.doesNotMatch(append, /trusted coding assistant|Tool Policy|harness stuff|EXTENSION NOTE/);
	assert.deepEqual(droppedPromptBlocks(blocks), ["#2 other (14 chars)"]);
});

test("without a project block, only OMP's harness followed by a complete subagent block is an agent prompt", () => {
	const sub = subagentBlock("⁂");
	for (const prompt of [
		undefined, [], "You are a summarizer.", sub, [sub], [block0], [block0, "EXTENSION NOTE"],
		[block0, "⁂ Role\nquoted by the user"],
		["custom system prompt", sub, "Do not edit files"],
	]) assert.ok(!isAgentPrompt(prompt));
});

test("a subagent whose agent definition is empty still gets the rest of its block", () => {
	const sub = subagentBlock("⁂").replace("You are the contract reviewer.\n\n⁂ Context\nSHARED CONTEXT: stay read-only.\n", "");
	assert.match(sub, /^⁂ Role\n\n⁂ Coop\n/);
	assert.equal(extractOmpPromptParts([block0, block1, sub]).subagentPrompt, sub);
});

test("section headings quoted inside a subagent's block do not hide it", () => {
	for (const eol of ["\n", "\r\n"]) for (const quote of [
		"⁂ Coop\n\n⁂ Completion\n", "⁂ Coop\n⁂ Completion\n", "⁂ Coop\n", "⁂ Completion\n", "⁂ Completion\n\n⁂ Coop\n",
		"```\n⁂ Role\n\n⁂ Coop\n\n⁂ Completion\n```", "⁂ Coop\nquoted\n\n⁂ Completion\nquoted",
	]) for (const sub of [
		subagentBlock("⁂").replace("stay read-only.", `stay read-only.\n\n${quote}`),
		`${subagentBlock("⁂")}\n\n${quote}`,
	].map((text) => text.replaceAll("\n", eol))) {
		assert.equal(extractOmpPromptParts([block0, block1, sub]).subagentPrompt, sub, JSON.stringify(quote));
		assert.ok(isAgentPrompt([block0, sub]));
	}
});

test("text that only mentions a Role section is not a subagent prompt", () => {
	const quoted = "⁂ Role\nquoted by the user";
	const project = block1.replace("Use ~/.omp", `${quoted}\nUse ~/.omp`).replace("APPEND TEXT", `APPEND TEXT\n${quoted}`);
	const head = block0.replace("- demo: Demo", `- demo: Demo\n${quoted}`);
	for (const blocks of [
		[head, project],
		[quoted, block1], // a custom system prompt
		[block0, block1, `notes\n${quoted}`],
		[block0, block1, "⁂ Roles\nnot the section"],
		[block0, block1, quoted],
		[block0, block1, subagentBlock("⁂").replace("⁂ Coop", "§ Coop")],
	]) assert.equal(extractOmpPromptParts(blocks).subagentPrompt, undefined);
	assert.equal(composeAppend(extractOmpPromptParts([quoted, block1])).split(quoted).length, 2, "the custom prompt is sent once");
	const repeated = `⁂ Role\n${"⁂ Coop\n".repeat(50_000)}`;
	const started = performance.now();
	assert.equal(extractOmpPromptParts([block0, block1, repeated]).subagentPrompt, undefined);
	assert.ok(performance.now() - started < 1000, "an incomplete block is rejected in linear time");
});

test("prompt blocks that are not forwarded are listed by index, label and length, without their text", () => {
	const sub = subagentBlock("⁂");
	assert.deepEqual(droppedPromptBlocks([block0, block1, sub]), []);
	assert.deepEqual(droppedPromptBlocks([block0, block1, sub, sub]), [`#2 role (${sub.length} chars)`]);
	assert.deepEqual(droppedPromptBlocks(["custom prompt", block1]), []);
	assert.deepEqual(droppedPromptBlocks(undefined), []);
	const memories = "\n<memories>\nPRIVATE FACT\n</memories>";
	assert.deepEqual(droppedPromptBlocks([block0, memories, block1, "PRIVATE LINE", "⁂ Role\nPRIVATE ROLE"]), [
		`#1 memories (${memories.length} chars)`, "#3 other (12 chars)", "#4 role (19 chars)",
	]);
});

// --- message conversion ---

test("OMP developer messages reach Claude as user text", () => {
	const { anthropicMessages } = convertPiMessages([
		{ role: "user", content: "hi", timestamp: 1 },
		{ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
		{ role: "developer", content: "Continue.", timestamp: 3 },
	]);
	assert.deepEqual(anthropicMessages.at(-1), { role: "user", content: "Continue." });
});

// --- UI helpers ---

test("shortPath shortens Windows and POSIX paths", () => {
	assert.equal(shortPath("C:\\proj\\src\\a.ts", "C:\\proj"), "src/a.ts");
	assert.equal(shortPath("/home/me/proj/src/a.ts", "/home/me/proj"), "src/a.ts");
	assert.equal(shortPath("D:\\x\\y\\z\\w.ts", "C:\\proj"), "z/w.ts");
});

test("action labels shorten paths against the given working directory", () => {
	const call = (name) => ({ name, status: "complete", rawInput: { file_path: "/home/me/proj/src/deep/a.ts" } });
	assert.equal(formatToolAction(call("Read"), "/home/me/proj"), "Read(src/deep/a.ts)");
	assert.equal(buildActionSummary(new Map([["1", call("Read")], ["2", call("Edit")]]), "/home/me/proj"),
		"Read(src/deep/a.ts); Edit(src/deep/a.ts)");
});

// --- OMP persona as Claude Code output style ---

import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { ensurePersonaStyle, personaBody } from "../src/persona-style.ts";

test("persona style: plugin + style file written, selected as plugin:name, coding instructions kept", () => {
	const root = mkdtempSync(joinPath(tmpdir(), "ocb-persona-"));
	try {
		const style = ensurePersonaStyle("# Personality\nYou are Daisy.\n## Examples\n“Oh… hi, love.”", root);
		assert.match(style.outputStyle, /^omp-bridge:OMP Persona [0-9a-f]{10}$/);
		assert.equal(JSON.parse(readFileSync(joinPath(root, ".claude-plugin", "plugin.json"), "utf-8")).name, "omp-bridge");
		const files = readdirSync(joinPath(root, "output-styles"));
		assert.equal(files.length, 1);
		const content = readFileSync(joinPath(root, "output-styles", files[0]), "utf-8");
		assert.match(content, /keep-coding-instructions: true/);
		assert.match(content, /\nYou are Daisy\.\n## Examples\n/);
		assert.doesNotMatch(content, /# Personality/, "OMP's heading is dropped");
		// Same persona -> same style, no new file; different persona -> its own file.
		assert.equal(ensurePersonaStyle("# Personality\nYou are Daisy.\n## Examples\n“Oh… hi, love.”", root).outputStyle, style.outputStyle);
		assert.notEqual(ensurePersonaStyle("# Personality\nSomeone else.", root).outputStyle, style.outputStyle);
		assert.equal(readdirSync(joinPath(root, "output-styles")).length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("persona style: empty personality yields nothing", () => {
	assert.equal(personaBody("# Personality\n   \n"), "");
	assert.equal(ensurePersonaStyle("# Personality\n", "unused"), undefined);
});

test("prompt cache TTL defaults to 5m for both buckets, can be 1h, or left to Claude Code", () => {
	const def = ccChildEnv({}, {});
	assert.equal(def.CLAUDE_CODE_PROMPT_CACHE_TTL, "5m");
	assert.equal(def.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, "5m");
	assert.equal(ccChildEnv({ promptCacheTtl: "1h" }, {}).CLAUDE_CODE_PROMPT_CACHE_TTL, "1h");
	const left = ccChildEnv({ promptCacheTtl: "default" }, { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" });
	assert.equal(left.CLAUDE_CODE_PROMPT_CACHE_TTL, "1h", "the user's own setting is left alone");
	assert.equal(ccChildEnv({ promptCacheTtl: "default" }, {}).CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, undefined);
});

test("omp-prompt scopes # Personality before Runtime, preserves H1 headings inside <generic-rules>, and ignores literal </project-context> inside repo files", () => {
	// Rule with H1 heading + "# Personality" when user has no personality must not truncate rules or leak harness into personality.
	const headNoPersona = [
		"You are omp's trusted coding assistant.",
		"",
		"⁂ Runtime",
		"# Skills & Rules",
		"<generic-rules>",
		"# My Rule Title",
		"Always verify.",
		"# Personality",
		"Not a personality section.",
		"</generic-rules>",
		"<domain-rules>",
		"- domain-a",
		"</domain-rules>",
		"",
		"# Internal URLs",
		"- skill://foo",
		"",
		"⁂ Tool Policy",
		"harness stuff",
	].join("\n");
	const projectWithTags = [
		"<project-context>",
		"<repo-rules>",
		'<file path="AGENTS.md">',
		"Docs mention </project-context> and </critical> literally.",
		"</file>",
		"</repo-rules>",
		"<workspace-roots>- /repo</workspace-roots>",
		"</project-context>",
		"",
		"<critical>",
		"- real critical harness block",
		"</critical>",
		"",
		"USER APPEND",
	].join("\n");
	const parts = extractOmpPromptParts([headNoPersona, projectWithTags]);
	assert.equal(parts.personality, undefined, "rule heading inside Runtime must not become personality");
	assert.match(parts.skillsAndRules, /# My Rule Title/);
	assert.match(parts.skillsAndRules, /<domain-rules>\n- domain-a\n<\/domain-rules>/);
	assert.doesNotMatch(parts.skillsAndRules, /Internal URLs|Tool Policy/);
	assert.match(parts.projectContext, /<workspace-roots>- \/repo<\/workspace-roots>\n<\/project-context>$/);
	assert.equal(parts.appendText, "USER APPEND");
	assert.doesNotMatch(composeAppend(parts), /real critical harness block/);

	// "# Skills & Rules" inside PERSONALITY.md must not hijack Runtime's real # Skills & Rules.
	const headWithShadow = [
		"You are omp's trusted coding assistant.",
		"",
		"# Personality",
		"Be warm.",
		"# Skills & Rules",
		"Fake section in persona.",
		"",
		"⁂ Runtime",
		"# Skills & Rules",
		"<skills>- real-skill</skills>",
		"",
		"# Internal URLs",
	].join("\n");
	const shadowParts = extractOmpPromptParts([headWithShadow, block1]);
	assert.match(shadowParts.personality, /Fake section in persona/);
	assert.match(shadowParts.skillsAndRules, /- real-skill/);
	assert.doesNotMatch(shadowParts.skillsAndRules, /Fake section in persona/);
});

test("Windows child env handles mixed-case parent session vars, guards, and opt-outs", { skip: process.platform !== "win32" }, () => {
	const env = ccChildEnv({ clientApp: "omp-agent-sdk-bridge/0.11.7", promptCacheTtl: "5m" }, {
		ClaudeCode: "1",
		traceparent: "00-abc",
		claude_code_entrypoint: "cli",
		disable_auto_compact: "0",
		enable_claudeai_mcp_servers: "true",
		claude_agent_sdk_client_app: "other/1.0",
		claude_code_prompt_cache_ttl: "1h",
		claude_code_enable_fine_grained_tool_streaming: "0",
	});
	const keys = Object.keys(env);
	const byUpper = (name) => keys.filter((k) => k.toUpperCase() === name);
	assert.deepEqual(byUpper("CLAUDECODE"), []);
	assert.deepEqual(byUpper("TRACEPARENT"), []);
	assert.deepEqual(byUpper("CLAUDE_CODE_ENTRYPOINT"), []);
	assert.deepEqual(byUpper("DISABLE_AUTO_COMPACT"), ["DISABLE_AUTO_COMPACT"]);
	assert.equal(env.DISABLE_AUTO_COMPACT, "1");
	assert.deepEqual(byUpper("ENABLE_CLAUDEAI_MCP_SERVERS"), ["ENABLE_CLAUDEAI_MCP_SERVERS"]);
	assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
	assert.deepEqual(byUpper("CLAUDE_AGENT_SDK_CLIENT_APP"), ["CLAUDE_AGENT_SDK_CLIENT_APP"]);
	assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, "omp-agent-sdk-bridge/0.11.7");
	assert.deepEqual(byUpper("CLAUDE_CODE_PROMPT_CACHE_TTL"), ["CLAUDE_CODE_PROMPT_CACHE_TTL"]);
	assert.equal(env.CLAUDE_CODE_PROMPT_CACHE_TTL, "5m");
	assert.deepEqual(byUpper("CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING"), ["claude_code_enable_fine_grained_tool_streaming"]);
	assert.equal(env.claude_code_enable_fine_grained_tool_streaming, "0");
});

test("formatToolAction handles Agent without description and non-primitive description safely", () => {
	assert.equal(formatToolAction({ name: "Agent", status: "running" }), "Agent");
	assert.equal(formatToolAction({ name: "Agent", status: "complete", rawInput: { description: "Audit code" } }), "Agent(Audit code)");
	const hostile = Object.create(null);
	assert.equal(formatToolAction({ name: "Agent", status: "complete", rawInput: { description: hostile } }), "Agent");
});

test("persona style: cache hit refreshes mtime so active persona survives LRU pruning", () => {
	const root = mkdtempSync(joinPath(tmpdir(), "ocb-persona-lru-"));
	try {
		const active = ensurePersonaStyle("# Personality\nActive persona.", root);
		const stylesDir = joinPath(root, "output-styles");
		const [activeFile] = readdirSync(stylesDir);
		const activePath = joinPath(stylesDir, activeFile);
		// Make active look old, then re-ensure it so its mtime refreshes before 8 other personas are written.
		utimesSync(activePath, new Date(1000), new Date(1000));
		assert.equal(ensurePersonaStyle("# Personality\nActive persona.", root).outputStyle, active.outputStyle);
		for (let i = 0; i < 8; i++) {
			const other = ensurePersonaStyle(`# Personality\nOther persona ${i}.`, root);
			const otherFile = readdirSync(stylesDir).find((f) => f.includes(other.outputStyle.slice(-10)));
			utimesSync(joinPath(stylesDir, otherFile), new Date(2000 + i * 1000), new Date(2000 + i * 1000));
		}
		assert.ok(readdirSync(stylesDir).includes(activeFile), "recently used active persona stays in cache");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("OMP feature gates compare versions numerically and reject unknown ones", () => {
	for (const version of ["18.15.0", "19.3.0", "19.7.12", "19.8.1", "unknown"]) assert.equal(ompFeatures(version).runsBtwReads, false, version);
	for (const version of ["19.8.2", "19.8.14", "19.9.0", "19.10.0-beta.1", "20.0.0"]) assert.equal(ompFeatures(version).runsBtwReads, true, version);
});
