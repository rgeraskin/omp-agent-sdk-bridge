import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const READ_ONLY = new Set(["read", "find", "grep", "glob", "ast_grep", "web_search"]);

// Windows CI checkout writes CRLF, which the patterns below don't expect.
const readText = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

function frontmatter(file) {
	const text = readText(file);
	const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
	assert.ok(match, `${file} has frontmatter`);
	const fields = {};
	for (const line of match[1].split("\n")) {
		const at = line.indexOf(":");
		if (at > 0) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
	}
	return { fields, body: text.slice(match[0].length) };
}

const family = (agent) => agent.name.replace(/^claude-/, "");

const agentFiles = readdirSync(`${root}/agents`).filter((name) => name.endsWith(".md")).sort();
const agents = agentFiles.map((name) => {
	const { fields, body } = frontmatter(`${root}/agents/${name}`);
	return { file: name, ...fields, body };
});
const skill = frontmatter(`${root}/skills/ask-claude/SKILL.md`);

test("ask-claude agents are read-only bridge agents without skills", () => {
	assert.deepEqual(agentFiles, ["claude-haiku.md", "claude-opus.md", "claude-sonnet.md"]);
	for (const agent of agents) {
		assert.equal(`${agent.name}.md`, agent.file, "name matches the file");
		assert.match(agent.model, /^claude-bridge\/claude-[a-z]+-\d+(-\d+)?$/, `${agent.name}: exact bridge model, no level`);
		assert.equal(agent["thinking-level"], "high", `${agent.name}: the skill's default level`);
		assert.equal(agent.skills, "[]", `${agent.name}: no skills, so the request can't re-trigger ask-claude`);
		assert.equal(agent.mcp, "none", `${agent.name}: no MCP servers, whose tools tools: doesn't cover`);
		assert.equal(agent.blocking, "true", `${agent.name}: the answer comes back in the task call`);
		const tools = agent.tools.split(",").map((tool) => tool.trim());
		for (const tool of tools) assert.ok(READ_ONLY.has(tool), `${agent.name}: ${tool} is read-only`);
	}
});

test("the skill's table names every agent with its model", () => {
	assert.equal(skill.fields.name, "ask-claude");
	for (const agent of agents) {
		const row = new RegExp(`\\| \`${agent.name}\` \\| \`${agent.model.replace("/", "\\/")}\` \\|`);
		assert.match(skill.body, row, `${agent.name} row`);
	}
});

test("the three agents differ only in their family and its version", () => {
	const [first, ...rest] = agents;
	for (const agent of agents) {
		const version = agent.model.match(/\d+(-\d+)?$/)[0].replace("-", ".");
		assert.match(agent.description, new RegExp(`^Claude ${family(agent)} ${version.replace(".", "\\.")} via `, "i"), `${agent.name}: the description names the model's version`);
	}
	const strip = (agent) => ({
		description: agent.description.replace(new RegExp(family(agent), "gi"), "FAMILY").replace(/\d+(\.\d+)?/, "VERSION"),
		model: agent.model.replace(family(agent), "FAMILY").replace(/\d+(-\d+)?$/, "VERSION"),
		rest: [agent["thinking-level"], agent.tools, agent.skills, agent.mcp, agent.blocking],
		body: agent.body,
	});
	for (const agent of rest) assert.deepEqual(strip(agent), strip(first), `${agent.name} matches ${first.name}`);
});

test("the README's perCallModelAllow example lists exactly the agents' models", () => {
	const readme = readText(`${root}/README.md`);
	const block = /perCallModelAllow:[^\n]*\n((?:\s+- .+\n)+)/.exec(readme);
	assert.ok(block, "README has a perCallModelAllow example");
	const listed = block[1].trim().split("\n").map((line) => line.trim().replace(/^- /, ""));
	assert.deepEqual(listed.toSorted(), agents.map((agent) => agent.model).toSorted());
});
