---
name: ask-claude
description: Ask Claude (Opus, Sonnet or Haiku via claude-bridge) a question, a review or a second opinion about the current conversation; Claude reads the whole conversation itself and works read-only. Use when the user says "ask Claude", "спроси у Claude/Клода", "пусть Claude/Opus/Sonnet посмотрит", "second opinion from Claude", or tags a claude-bridge model (an `<MDL id="N" agent="mN" name="…"/>` marker for a claude-bridge/... model) and asks it something.
---

# Ask Claude

Delegate the user's request to Claude as one read-only subagent. Do not answer it yourself and do not summarize the conversation for Claude: it reads the transcript on its own.

## 1. Pick the agent and the level fields

Always use one of the read-only agents below, never an `mN` agent, even when the user tagged one.

| Family | Agent | Model |
|---|---|---|
| opus (default) | `claude-opus` | `claude-bridge/claude-opus-5-6` |
| sonnet | `claude-sonnet` | `claude-bridge/claude-sonnet-5-6` |
| haiku | `claude-haiku` | `claude-bridge/claude-haiku-5-5` |

- **Family:** from the tag (`^claude-bridge/claude-sonnet-5-6…` → sonnet) or from the user's words (opus, sonnet, haiku).
- **Level:** from the tag's suffix (`…:medium`) or from the user's words (low, medium, high, xhigh, max). Default: `high`, which is also the agent's own level.
- **Level fields:** the `task` tool sets the level only through the parameters it has. Look at its parameters, not at what you remember:
  - **It has `model`:** `model` = the model from the table with `:<level>` (`claude-bridge/claude-opus-5-6:medium`), and no `effort`.
  - **It has no `model` but has `effort`:** `low` → `effort: "lo"`, `max` → `effort: "hi"`, `high` → no `effort`. `medium` and `xhigh` → no `effort`: Claude runs at `high`.
  - **It has neither:** no level field. Claude runs at `high`.

Write down the agent and the level fields before going on: the call in step 3 must carry them on the first try.

## 2. Get this session's id

Run `echo "$PI_SESSION_ID"` with bash. If it prints nothing, tell the user that this session has no id Claude could read and stop: `session://` without an id lists other sessions instead.

## 3. Delegate

Only after step 2 (the task text needs the id), call the `task` tool once:

- `context`: one line, "Answer the user's request about the current conversation".
- one task with the `agent` and the level fields from step 1. The task text is the user's request verbatim without the "ask Claude" wrapper and without the tag, followed by this paragraph with the id filled in:

  > First read the current conversation with the read tool at `session://<id>?detail=result:normal`. That view cuts each tool output in the middle (`[… N chars omitted …]`). If the answer may be in a cut part, read that turn in full with `session://<id>?detail=full&turns=N` instead of guessing.

If the refusal says `model` is "not approved" (for example by `task.perCallModelAllow`), or itself says to omit `model`, call once more with the same agent and task, without `model`, setting the level by the `effort` rule in step 1. If it says the model is not available or matches no available model, do not call again, not even with another level: tell the user that Claude's model is not available in this session (excluded with the bridge's `provider.excludeModels`, its provider disabled in OMP, or missing from OMP's catalog). Do not switch to another agent or model, and do not call again for any other reason.

The agents are blocking, so the result comes back in the `task` call. If it comes back as a background job instead, wait for it.

## 4. Reply

Take the model and level from the result's `<task-result … model="…">` attribute, not from your request. When the attribute names no level (`claude-bridge/claude-haiku-5-5`), the agent ran at its own `high`. If that model is not a `claude-bridge/…` one, or the result says `fallback="true"`, Claude did not answer: OMP ran the agent on another model because Claude's was unusable. Tell the user that instead of giving the answer as Claude's.

Otherwise give Claude's answer as it is, under a line naming the model and the level it ran at. When that level differs from the one the user asked for, say so in that line and why: an exact level needs `task.perCallModel: on`, `low` or `max` without it need `task.enableEffort: true`, and `task.maxEffortByModel` can cap the level. Add your own remarks only if you disagree, marked as yours.
