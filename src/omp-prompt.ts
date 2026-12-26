// Projection of OMP's system prompt onto Claude Code's.
//
// Claude Code keeps its own `claude_code` preset as the agent framework; the
// bridge appends only the parts of OMP's prompt that belong to the user:
//
//   - the personality block (PERSONALITY.md or the configured preset)
//   - skills, always-apply rules and domain rules
//   - the <project-context> block (workstation, AGENTS.md / context files,
//     workspace tree) and the user's append text (APPEND_SYSTEM.md, --append)
//
// A subagent also gets the block OMP renders for it (prompts/system/
// subagent-system-prompt.md) whole: the agent definition, the shared context,
// and how to work with peers and return a result. Only OMP's task tool knows
// these, so no forward switch drops them.
//
// OMP's own harness instructions (role, tool policy, workflow) are left out:
// they describe OMP's agent loop, and two competing frameworks in one prompt
// make the model worse. User content is forwarded verbatim — no rewriting of
// names or paths — so requests stay an honest description of what is running.
//
// Other blocks OMP or an extension adds are not forwarded; droppedPromptBlocks()
// lists them for the debug log, without their text.
//
// Markers come from OMP's prompts/system/{system,project,subagent-system}-prompt.md;
// tests/contract-omp.ts renders OMP's real builder and checks them.

import { MCP_TOOL_PREFIX } from "./skills.js";

export interface OmpPromptParts {
	customText?: string;
	personality?: string;
	skillsAndRules?: string;
	projectContext?: string;
	appendText?: string;
	subagentPrompt?: string;
}

export interface ProjectionOptions {
	personality?: boolean;
	skills?: boolean;
	projectContext?: boolean;
	appendText?: boolean;
}

// OMP's top-level section lines: "§ Runtime" until 18.18.1, "⁂ Runtime" since 18.18.2.
const SECTION_ENDS = ["\n§ ", "\n⁂ "];
const RUNTIME_MARKERS = ["\n§ Runtime", "\n⁂ Runtime"];
const SKILLS_CLOSING_TAGS = ["</skills>", "</generic-rules>", "</domain-rules>"];
const HARNESS_ROLE = "You are omp's trusted coding assistant.";
const PROJECT_START = "<project-context>";
const PROJECT_END = "</project-context>";
const CRITICAL_START = "<critical>";
const CRITICAL_END = "</critical>";

function projectBlockIndex(blocks: readonly string[]): number {
	for (let i = blocks.length - 1; i >= 0; i--) {
		if (blocks[i].startsWith(PROJECT_START) && blocks[i].includes(PROJECT_END)) return i;
	}
	return -1;
}

/**
 * Role, then Coop directly followed by Completion, as OMP always renders them. Role alone
 * could be an extension's own text, and so could a bare list of the headings, so Coop and
 * Completion need text. Role may be empty, as for an agent file without a body. Any such
 * pair will do: the agent definition or shared context can quote the headings.
 */
function isSubagentBlock(block: string): boolean {
	const role = /^([§⁂]) Role\r?\n/.exec(block);
	if (!role) return false;
	// Text before the first heading, then heading name and text in turn.
	const parts = block.slice(role[0].length).split(new RegExp(`\\n${role[1]} (Coop|Completion)\\r?\\n`));
	for (let i = 1; i + 3 < parts.length; i += 2) {
		if (parts[i] === "Coop" && parts[i + 1].trim() && parts[i + 2] === "Completion" && parts[i + 3].trim()) return true;
	}
	return false;
}

/**
 * The block OMP's task tool adds for a subagent. Its index varies with the blocks
 * extensions add, but never is 0: that is the harness or a custom system prompt.
 */
function subagentBlockIndex(blocks: readonly string[]): number {
	for (let i = blocks.length - 1; i > 0; i--) {
		if (isSubagentBlock(blocks[i])) return i;
	}
	return -1;
}

function findRuntimeStart(head: string): number {
	let best = -1;
	for (const marker of RUNTIME_MARKERS) {
		let idx = head.indexOf(marker);
		while (idx !== -1) {
			const after = head[idx + marker.length];
			if (after === undefined || after === "\n" || after === "\r" || after === " ") {
				if (best === -1 || idx < best) best = idx;
				break;
			}
			idx = head.indexOf(marker, idx + marker.length);
		}
	}
	return best;
}

function isHarnessBlock(head: string): boolean {
	return findRuntimeStart(head) !== -1 &&
		(head.startsWith(`${HARNESS_ROLE}\n`) || SECTION_ENDS.some((section) => head.includes(`${section}Role\n${HARNESS_ROLE}`)));
}

/** Find a heading anchored at the start of `text` or at a line start. */
function findHeading(text: string, heading: string): number {
	if (text.startsWith(heading)) return 0;
	const idx = text.indexOf(`\n${heading}`);
	return idx === -1 ? -1 : idx + 1;
}

/** Text from line-anchored `start` up to (not including) the first of `ends` found after `searchFrom`. */
function sliceSection(text: string, start: string, ends: string[], skipTags?: readonly string[]): string | undefined {
	const from = findHeading(text, start);
	if (from === -1) return undefined;
	let searchFrom = from + start.length;
	if (skipTags) {
		for (const tag of skipTags) {
			const closed = text.lastIndexOf(tag);
			if (closed !== -1 && closed + tag.length > searchFrom) searchFrom = closed + tag.length;
		}
	}
	let to = text.length;
	for (const end of ends) {
		const at = text.indexOf(end, searchFrom);
		if (at !== -1 && at < to) to = at;
	}
	const section = text.slice(from, to).trim();
	return section.length > start.length ? section : undefined;
}

function splitProjectBlock(project: string): { projectContext: string; appendText?: string } {
	// Real OMP prompts close <project-context> immediately before <critical>...</critical>
	// and user append text. Repo files inside <project-context> can mention either tag, so
	// anchor on the last </project-context> directly followed by <critical>.
	const boundary = /<\/project-context>(?=\s*<critical>(?:\r?\n|$))/g;
	let matchedEnd = -1;
	for (const match of project.matchAll(boundary)) {
		if (match.index !== undefined) matchedEnd = match.index + PROJECT_END.length;
	}
	if (matchedEnd !== -1) {
		const tail = project.slice(matchedEnd);
		const criticalStart = tail.indexOf(CRITICAL_START);
		const criticalEnd = criticalStart === -1 ? -1 : tail.indexOf(CRITICAL_END, criticalStart + CRITICAL_START.length);
		const append = (criticalEnd === -1 ? tail : tail.slice(criticalEnd + CRITICAL_END.length)).trim();
		return { projectContext: project.slice(0, matchedEnd), appendText: append || undefined };
	}
	const end = project.lastIndexOf(PROJECT_END) + PROJECT_END.length;
	const tail = project.slice(end);
	const criticalEnd = tail.indexOf(CRITICAL_END);
	const append = (criticalEnd === -1 ? tail : tail.slice(criticalEnd + CRITICAL_END.length)).trim();
	return { projectContext: project.slice(0, end), appendText: append || undefined };
}

export function extractOmpPromptParts(systemPrompt: string[] | string | undefined): OmpPromptParts {
	const blocks = Array.isArray(systemPrompt) ? systemPrompt : systemPrompt ? [systemPrompt] : [];
	const parts: OmpPromptParts = {};
	// OMP renders the harness (or the explicit custom prompt) first and the
	// project/append block later. Headings in user text do not define sections.
	const head = blocks[0];
	const project = blocks[projectBlockIndex(blocks)];
	if (head && head !== project) {
		if (isHarnessBlock(head)) {
			const runtimeAt = findRuntimeStart(head);
			const beforeRuntime = runtimeAt === -1 ? head : head.slice(0, runtimeAt);
			let runtimeEnd = head.length;
			if (runtimeAt !== -1) {
				for (const end of SECTION_ENDS) {
					const at = head.indexOf(end, runtimeAt + 1);
					if (at !== -1 && at < runtimeEnd) runtimeEnd = at;
				}
			}
			const runtimeSlice = runtimeAt === -1 ? "" : head.slice(runtimeAt, runtimeEnd);
			// PERSONALITY.md appears only before Runtime and may have its own Markdown headings.
			parts.personality = sliceSection(beforeRuntime, "# Personality\n", SECTION_ENDS);
			// Always-apply rules inside <generic-rules> may contain H1 headings; skip past XML blocks before scanning for the next Runtime heading.
			parts.skillsAndRules = sliceSection(runtimeSlice, "# Skills & Rules\n", [...SECTION_ENDS, "\n# "], SKILLS_CLOSING_TAGS);
		} else if (project) {
			parts.customText = head;
		}
	}
	if (project) {
		const { projectContext, appendText } = splitProjectBlock(project);
		parts.projectContext = projectContext;
		if (appendText) parts.appendText = appendText;
	}
	const subagent = blocks[subagentBlockIndex(blocks)];
	if (subagent) parts.subagentPrompt = subagent;
	return parts;
}

/** Whole blocks extractOmpPromptParts() ignores: index, length and a fixed label, never text from the block. */
export function droppedPromptBlocks(systemPrompt: string[] | string | undefined): string[] {
	const blocks = Array.isArray(systemPrompt) ? systemPrompt : [];
	const used = [0, projectBlockIndex(blocks), subagentBlockIndex(blocks)];
	return blocks.flatMap((block, i) => {
		const text = block.trim();
		if (!text || used.includes(i)) return [];
		const label = text.startsWith("<memories>") ? "memories" : /^[§⁂] Role\s/.test(text) ? "role" : "other";
		return [`#${i} ${label} (${block.length} chars)`];
	});
}

const READ_TOOL = `${MCP_TOOL_PREFIX}read`;

/** Compose the text appended to Claude Code's preset. Undefined when nothing applies. */
export function composeAppend(parts: OmpPromptParts, opts: ProjectionOptions = {}): string | undefined {
	const sections: string[] = [];
	if (parts.customText) sections.push(parts.customText);
	if (opts.personality !== false && parts.personality) sections.push(parts.personality);
	if (opts.skills !== false && parts.skillsAndRules) {
		sections.push(
			`${parts.skillsAndRules}\n\n` +
			`Read \`skill://<name>\` and \`rule://<name>\` URIs with the \`${READ_TOOL}\` tool; it resolves them.`,
		);
	}
	if (opts.projectContext !== false && parts.projectContext) sections.push(parts.projectContext);
	if (opts.appendText !== false && parts.appendText) sections.push(parts.appendText);
	// Last, so the agent's role and limits are what Claude reads right before the task.
	if (parts.subagentPrompt) sections.push(parts.subagentPrompt);
	return sections.length ? sections.join("\n\n") : undefined;
}

/**
 * True when the prompt is OMP's main agent or subagent prompt rather than a one-off
 * (summary, title…). A hook can remove a subagent's project block, so OMP's harness with the
 * subagent block counts too. A custom prompt does not: projecting it would drop its other blocks.
 */
export function isAgentPrompt(systemPrompt: string[] | string | undefined): boolean {
	const blocks = Array.isArray(systemPrompt) ? systemPrompt : systemPrompt ? [systemPrompt] : [];
	return projectBlockIndex(blocks) !== -1 || (subagentBlockIndex(blocks) !== -1 && isHarnessBlock(blocks[0]));
}
