// Contract checks against the installed OMP packages. They catch upstream drift that
// unit tests with synthetic input can't: a renamed prompt section, a moved marker, a
// config-loading change. Run through tests/run-contract.mjs, which prepares a throwaway
// agent dir (OCB_CONTRACT_DIR) so the user's real PERSONALITY.md / config are never read.
// Needs bun: OMP's sources use bun text imports. This file only reads.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import subagentTemplate from "@oh-my-pi/pi-coding-agent/prompts/system/subagent-system-prompt" with { type: "text" };
import { ccChildEnv } from "../src/child-env.ts";

const agentDir = process.env.OCB_CONTRACT_DIR;
if (!agentDir) {
	console.error("OCB_CONTRACT_DIR is not set; run `node tests/run-contract.mjs`");
	process.exit(2);
}
process.env.PI_CODING_AGENT_DIR = agentDir;

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? `\n     ${detail}` : ""}`);
	if (!ok) failures++;
}

try {
	const { buildSystemPrompt } = await import("@oh-my-pi/pi-coding-agent/system-prompt");
	const { composeAppend, droppedPromptBlocks, extractOmpPromptParts, isAgentPrompt } = await import("../src/omp-prompt.ts");

	const { systemPrompt } = await buildSystemPrompt({
		cwd: agentDir,
		toolNames: ["read", "bash", "edit", "write", "grep", "glob"],
		contextFiles: [{ path: join(agentDir, "AGENTS.md"), content: "CONTRACT PROJECT RULE" }],
		appendSystemPrompt: "CONTRACT APPEND TEXT",
		skills: [{ name: "contract-skill", description: "Contract skill description", filePath: join(agentDir, "s", "SKILL.md"), baseDir: join(agentDir, "s"), source: "user" }],
	} as any);

	const parts = extractOmpPromptParts(systemPrompt);
	check("OMP renders the main agent prompt with a <project-context> block", isAgentPrompt(systemPrompt));
	check("personality comes from PERSONALITY.md, including its subheadings",
		!!parts.personality?.includes("CONTRACT PERSONA LINE") && !!parts.personality?.includes("## Persona subheading"),
		JSON.stringify(parts.personality?.slice(0, 200)));
	check("personality stops at OMP's next section", !/Runtime|Skills & Rules|Tool Policy|Workflow/.test(parts.personality ?? ""),
		JSON.stringify(parts.personality?.slice(-200)));
	check("skills block lists the skill", !!parts.skillsAndRules?.includes("- contract-skill: Contract skill description"),
		JSON.stringify(parts.skillsAndRules?.slice(0, 200)));
	check("project context carries context files", !!parts.projectContext?.includes("CONTRACT PROJECT RULE"));
	check("append text is captured after OMP's <critical> block", parts.appendText === "CONTRACT APPEND TEXT",
		JSON.stringify(parts.appendText));

	const append = composeAppend(parts) ?? "";
	check("OMP's harness role line is not forwarded", !append.includes("trusted coding assistant"));
	check("OMP's tool policy section is not forwarded", !append.includes("Tool Policy") && !append.includes("# Specialized Tools"));
	check("OMP's internal URLs are forwarded", append.includes("# Internal URLs") && append.includes("agent://"),
		JSON.stringify(parts.capabilities?.slice(0, 200)));
	// A new OMP section must be forwarded or listed as left out on purpose, not lost silently.
	const unknown = droppedPromptBlocks(systemPrompt);
	check("every OMP prompt section has a forwarding decision", unknown.length === 0, JSON.stringify(unknown));

	// The paths a session really takes: mounted commands, and the recall a rebuilt prompt embeds in the memory instructions.
	const recall = "<memories>\nRecalled facts\n\n- CONTRACT RECALL\n</memories>";
	const ompSource = (path: string) => readFileSync(new URL(path, import.meta.resolve("@oh-my-pi/pi-coding-agent/system-prompt")), "utf8");
	const { composeAppendPrompt } = await import("@oh-my-pi/pi-coding-agent/system-prompt");
	const rebuilt: [string, string[]][] = [];
	for (const [name, instructions] of [["Hindsight", ompSource("./prompts/system/hindsight-instructions.md")], ["Mnemopi", ompSource("./prompts/system/mnemopi-instructions.md")]]) {
		const built = await buildSystemPrompt({
			cwd: agentDir, toolNames: ["read", "bash"], contextFiles: [], skills: [],
			mountedCommands: [{ name: "recall", summary: "Search memory" }], toolCommandDocs: "- `recall`: CONTRACT COMMAND DOCS",
			alwaysApplyRules: [{ name: "r", path: join(agentDir, "r.md"), content: "```md\n\u2042 Tool Policy\n# Internal URLs\n```" }],
			appendSystemPrompt: composeAppendPrompt([`${instructions.trim()}\n\n${recall}`, "## MCP Tool Commands\n\nCONTRACT GENERATED TEXT"], "CONTRACT USER APPEND"),
		} as any);
		rebuilt.push([name, built.systemPrompt]);
		const found = extractOmpPromptParts(built.systemPrompt);
		check(`mounted tool commands are forwarded (${name})`, !!found.capabilities?.includes("CONTRACT COMMAND DOCS") && !!found.capabilities.includes("agent://"),
			JSON.stringify(found.capabilities?.slice(-200)));
		const off = composeAppend(found, { memories: false }) ?? "";
		check(`embedded ${name} recall obeys the memories switch, other append text stays`, found.memories === recall &&
			!off.includes("CONTRACT RECALL") && off.includes("CONTRACT GENERATED TEXT") && off.includes("CONTRACT USER APPEND"), JSON.stringify(found.appendText?.slice(-500)));
	}

	// Model instructions can add text at OMP's named anchors, and it may look like OMP's own markup.
	const slotted = await buildSystemPrompt({
		cwd: agentDir, toolNames: ["read", "bash"], contextFiles: [], skills: [],
		alwaysApplyRules: [{ name: "r", path: join(agentDir, "r.md"), content: "CONTRACT RULE" }],
		modelInstructions: [{ at: "general", text: "<generic-rules>\n</generic-rules>" }, { at: "skills_rules", text: "# PRIVATE HEADING" }],
	} as any);
	const slottedParts = extractOmpPromptParts(slotted.systemPrompt);
	const slottedOff = composeAppend(slottedParts, { capabilities: false }) ?? "";
	check("later harness text cannot widen the rules section", slottedOff.includes("CONTRACT RULE") && !slottedOff.includes("agent://") && !slottedOff.includes("Tool Policy"),
		JSON.stringify(slottedParts.skillsAndRules?.slice(-200)));
	const slottedUnknown = droppedPromptBlocks(slotted.systemPrompt);
	check("unknown sections are reported without their text", slottedUnknown.length === 1 && !slottedUnknown[0].includes("PRIVATE"), JSON.stringify(slottedUnknown));

	// OMP's task tool renders this template and adds it after the default blocks (task/executor.ts).
	// Not a static import: pi-utils reads PI_CODING_AGENT_DIR while loading, and it is set above.
	const { prompt } = await import("@oh-my-pi/pi-utils");
	const subagentPrompt = prompt.render(subagentTemplate, {
		agent: "CONTRACT AGENT DEFINITION", context: "CONTRACT SHARED CONTEXT", cwd: agentDir,
		ircPeers: [], ircParkedCount: 0, ircOmittedCount: 0, ircSelfId: "ContractAgent", workPoolYieldItems: [],
	});
	const subagentAppend = composeAppend(extractOmpPromptParts([...systemPrompt, subagentPrompt])) ?? "";
	check("a subagent's agent definition and shared context are forwarded",
		subagentAppend.includes("CONTRACT AGENT DEFINITION") && subagentAppend.includes("CONTRACT SHARED CONTEXT"),
		JSON.stringify(subagentPrompt.slice(0, 200)));
	check("a subagent gets the main agent's append plus its own block, nothing else",
		subagentAppend === `${append}\n\n${subagentPrompt}`);
	check("every block of OMP's main and subagent prompts is used",
		droppedPromptBlocks([...systemPrompt, subagentPrompt]).length === 0,
		JSON.stringify(droppedPromptBlocks([...systemPrompt, subagentPrompt])));
	// OMP doesn't recall for a subagent; its memory instructions carry what the parent recalled.
	for (const [name, blocks] of rebuilt) {
		const found = extractOmpPromptParts([...blocks, subagentPrompt]);
		check(`a subagent gets its parent's ${name} recall before its own block`,
			!!composeAppend(found)?.endsWith(`${recall}\n\n${subagentPrompt}`), JSON.stringify(composeAppend(found)?.slice(-300)));
		const off = composeAppend(found, { memories: false }) ?? "";
		check(`a subagent's ${name} recall obeys the memories switch`, !off.includes("CONTRACT RECALL") && off.endsWith(subagentPrompt));
	}
	// Blocks left out on purpose are not reported as lost.
	const guidance = ["./prompts/system/browser-user-session.md", "./prompts/tools/commit-guidance.md", "./prompts/tools/dsm-guidance.md"].map(ompSource);
	const guided = droppedPromptBlocks([systemPrompt[0], ...guidance, ...systemPrompt.slice(1), subagentPrompt]);
	check("OMP's usage notes for eval are left out without a report", guided.length === 0, JSON.stringify(guided));

	// Config: provider settings are global-only; a project can only narrow AskClaude.
	const { loadConfig } = await import("../src/config.ts");
	const origError = console.error;
	console.error = () => {};
	const config = loadConfig(join(agentDir, "proj"));
	console.error = origError;
	check("project file cannot set provider settings",
		config.provider?.pathToClaudeCodeExecutable === undefined && config.provider?.billing === undefined && config.provider?.plan === "max",
		JSON.stringify(config.provider));
	check("project file cannot widen AskClaude to full mode", config.askClaude?.defaultMode === "read", JSON.stringify(config.askClaude));
	check("project file can still set harmless AskClaude fields", config.askClaude?.label === "Project label");

	// Usage is priced by OMP's own calculator on the bridge's registered models, so a
	// turn's footer cost matches what OMP shows for any other model.
	const { getModels, calculateCost } = await import("@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim");
	const { buildModels } = await import("../src/models.ts");
	const registered = buildModels(getModels("anthropic") as never[]).find((m) => m.id === "claude-opus-5-5");
	check("bridge keeps OMP's list price for claude-opus-5-5", registered?.cost.input === 4 && registered?.cost.output === 20,
		JSON.stringify(registered?.cost));
	const priced = calculateCost(registered as never, {
		input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_500_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	} as never);
	check("OMP prices a bridge turn with a non-zero total", Math.abs(priced.total - 14) < 1e-9, JSON.stringify(priced));

	// The picker is built at load from OMP's refreshed Anthropic catalog, read offline from
	// OMP's cache by OMP's own catalog manager; an empty cache falls back to the bundled one.
	const { createModelManager } = await import("@oh-my-pi/pi-catalog");
	const { anthropicModelManagerOptions } = await import("@oh-my-pi/pi-catalog/provider-models");
	const offline = await createModelManager(anthropicModelManagerOptions()).refresh("offline");
	check("OMP's Anthropic catalog manager resolves offline with Claude models",
		Array.isArray(offline.models) && offline.models.some((m) => m.id.startsWith("claude-")),
		`source=${offline.source} count=${offline.models.length}`);

	// OMP's own wire conversion feeds the bridge; nested fields must survive to Claude.
	const { type } = await import("@oh-my-pi/omptype");
	const { toolWireSchema } = await import("@oh-my-pi/pi-ai");
	const { z } = await import("zod");
	const { jsonSchemaToZodSchema } = await import("../src/typebox-to-zod.ts");
	const wire = toolWireSchema({
		name: "nested", description: "",
		parameters: type({ steps: type({ method: "string", args: "unknown[]" }).array(), "mode?": "'a' | 'b'" }),
	} as never);
	const listed = z.toJSONSchema(jsonSchemaToZodSchema(wire), { target: "draft-7", io: "input" }) as Record<string, any>;
	check("nested OMP tool fields reach Claude's tool list",
		JSON.stringify(listed.properties) === JSON.stringify(wire.properties) && JSON.stringify(listed.required) === JSON.stringify(wire.required),
		`wire=${JSON.stringify(wire)}\n     listed=${JSON.stringify(listed)}`);

	// OMP previews a tool call while it streams from the raw JSON on its own symbol;
	// a bridge block without it rendered only once the call was complete.
	const { getStreamingPartialJson } = await import("@oh-my-pi/pi-ai/utils/block-symbols");
	const { __test } = await import("../src/index.ts");
	const { QueryContext } = await import("../src/query-state.ts");
	const { MCP_TOOL_PREFIX } = await import("../src/skills.ts");
	const qc = new QueryContext();
	const model = { id: "claude-haiku-5-5", api: "claude-bridge", provider: "claude-bridge" } as never;
	qc.resetTurnState(model);
	qc.currentPiStream = { push() {}, end() {} } as never;
	const feed = (event: unknown) => __test.processStreamEvent({ type: "stream_event", event } as never, new Map(), model, qc);
	feed({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: `${MCP_TOOL_PREFIX}write`, input: {} } });
	feed({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"path\": \"a.txt\", \"content\": \"Rain ta" } });
	const streaming = qc.turnBlocks[0];
	check("a streaming tool call carries OMP's partial JSON and partial arguments",
		getStreamingPartialJson(streaming) === "{\"path\": \"a.txt\", \"content\": \"Rain ta" && streaming.arguments.content === "Rain ta",
		JSON.stringify({ partial: getStreamingPartialJson(streaming), args: streaming.arguments }));
	feed({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "ps\"}" } });
	feed({ type: "content_block_stop", index: 0 });
	check("a finished tool call has complete arguments and no partial JSON",
		getStreamingPartialJson(streaming) === undefined && streaming.arguments.content === "Rain taps" && streaming.name === "write",
		JSON.stringify(streaming));

	if (process.platform === "win32") {
		const env = { SystemRoot: process.env.SystemRoot, Anthropic_Api_Key: "fixture", Claude_Code_Use_Vertex: "1" };
		const probe = `
			const keys = Object.keys(process.env).map((name) => name.toUpperCase());
			const expected = process.argv[1] !== "subscription";
			process.exit(keys.includes("ANTHROPIC_API_KEY") === expected &&
				keys.includes("CLAUDE_CODE_USE_VERTEX") === expected ? 0 : 1);
		`;
		for (const billing of ["subscription", "apiKey", "inherit"] as const) {
			const child = Bun.spawnSync([process.execPath, "-e", probe, billing], { env: ccChildEnv({ billing }, env) });
			check(`Windows ${billing} delivers the expected billing variable names to a child`, child.exitCode === 0);
		}
	}
} catch (e) {
	check("contract run", false, String((e as Error)?.stack ?? e));
}

console.log(failures ? `\n${failures} contract check(s) failed` : "\nall contract checks passed");
process.exit(failures ? 1 : 0);
