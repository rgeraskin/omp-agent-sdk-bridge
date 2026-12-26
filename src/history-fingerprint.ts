import { createHash } from "node:crypto";
import type { Context } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { isProtectedThinking, protectedThinkingModel, thinkingRewriteAt } from "./convert.js";

type Message = Context["messages"][number];
type ContentBlock = Exclude<Message["content"], string>[number];

/** Keep only fields that change what the bridge sends to Claude, ignoring OMP UI/timing annotations. */
function outboundBlock(block: ContentBlock): unknown {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };
		case "thinking":
			return { type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.thinkingSignature || "" };
		case "toolCall":
			return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
		case "image":
			return { type: "image", data: block.data, mimeType: block.mimeType };
		default:
			return block;
	}
}

// Tool inputs are JSON objects: key order does not change the call, but array order does.
function canonicalObjectKeys(_key: string, value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	const keys = Object.keys(value);
	if (keys.every((key, i) => i === 0 || keys[i - 1] <= key)) return value;
	const ordered: Record<string, unknown> = Object.create(null);
	for (const key of keys.sort()) ordered[key] = (value as Record<string, unknown>)[key];
	return ordered;
}

/** Hash outbound content, tool pairing, and metadata that affects replay. */
export function messageFingerprint(message: Message): string {
	if (message.role === "assistant" && message.content.some((block) => block.type === "redactedThinking")) {
		// Kept apart from the rest, so replyMatches can tell a dropped block from a change to the others.
		const rest = messageFingerprint({ ...message, content: message.content.filter((block) => block.type !== "redactedThinking") });
		const redacted = message.content.map((block) => block.type === "redactedThinking" ? block.data : null);
		const source = [redacted, protectedThinkingModel(message), message.timestamp];
		return `${rest}.${createHash("sha256").update(JSON.stringify(source)).digest("base64url")}`;
	}
	const hash = createHash("sha256");
	// OMP annotates retained blocks with display/timing metadata (e.g. tool-call
	// intent/index, thinking duration stamped separately by stream wrappers).
	// Hash only the fields that affect the next Claude request.
	// OMP also drops `fallback` markers from the replies it keeps; Claude never gets them back.
	if (message.role === "assistant") message = { ...message, content: message.content.filter((block) => block.type !== "fallback") };
	const content = Array.isArray(message.content) ? message.content.map(outboundBlock) : message.content;
	hash.update(JSON.stringify([message.role, content], canonicalObjectKeys));
	if (message.role === "toolResult") hash.update(JSON.stringify([message.toolCallId, message.isError]));
	const rewriteAt = thinkingRewriteAt(message);
	if (rewriteAt !== undefined) hash.update(JSON.stringify(["thinking-rewrite", rewriteAt]));
	if (message.role === "assistant" && message.content.some(isProtectedThinking)) {
		hash.update(JSON.stringify([protectedThinkingModel(message), message.timestamp]));
	}
	return hash.digest("base64url");
}

/** Compare a reply the bridge sent with OMP's copy. OMP's stream wrapper drops redacted thinking for
 * providers outside its official endpoints, so a copy without any of those blocks still matches if the
 * others are unchanged. Its model and timestamp then count only if signed thinking remains. */
export function replyMatches(sent: string | undefined, current: string | undefined): boolean {
	return sent === current || (sent !== undefined && sent.split(".")[0] === current);
}

export function historyMatches(previous: readonly string[], current: readonly string[], length: number): boolean {
	if (previous.length < length || current.length < length) return false;
	for (let i = 0; i < length; i++) if (previous[i] !== current[i]) return false;
	return true;
}
