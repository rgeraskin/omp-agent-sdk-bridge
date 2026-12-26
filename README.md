# omp-agent-sdk-bridge

> **Actively maintained fork** of [DevVig/omp-claude-bridge](https://github.com/DevVig/omp-claude-bridge). Made for OMP 19.8.14 (works with 19.3.0+) and the current Claude Agent SDK, with prompt-caching, security, billing, and compliance fixes — see the [CHANGELOG](CHANGELOG.md).
>
> **Recommended setup:** before installing a third-party extension, have your coding agent (e.g. Claude Code or OMP) review this repo and wire it up for your machine — checking your OMP and Claude Code versions, configuring `claude-bridge.json` for your plan and billing route, and running a quick test turn:
>
> *"Review https://github.com/poog26/omp-agent-sdk-bridge, check that my Oh My Pi and Claude Code versions are compatible, install and configure `~/.omp/agent/claude-bridge.json` for my Claude plan and billing setup, and verify it with a short test turn."*

An [Oh My Pi](https://omp.sh) extension that uses the official [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) to run Claude as an OMP model provider. OMP keeps its TUI, tools, approvals, sessions and memory. Claude Code's unmodified binary handles each model turn under your own Claude login.

- **Claude in `/model`**: every Claude model in OMP's Anthropic catalog appears automatically (Fable, Opus, Sonnet, Haiku), including new ones from OMP's daily catalog refresh, at 1M wherever your plan includes it.
- **Your OMP setup reaches Claude**: your `PERSONALITY.md`, skills, rules, AGENTS.md/context files and `APPEND_SYSTEM.md` are forwarded verbatim.
- **Billing guardrails**: explicit billing modes check the SDK's reported route before sending your prompt, and the bridge stops on an Extra Usage event unless you opt in.
- **AskClaude tool**: when another provider is active, delegate a review or question to Claude (read-only by default).
- **`ask-claude` skill**: the same question asked through a read-only task agent, which also works with OMP's Hide Secrets on.

Requires OMP 19.3.0 or newer and a working Claude Code login. The offline contract suite runs against OMP 19.8.14; the previously advertised 18.15 release lacks required extension APIs. A custom `provider.pathToClaudeCodeExecutable` needs at least Claude Code 2.1.327 (2.1.354+ for Opus and Sonnet 5.6).

## Terms of Service: what this does and doesn't do

This fork stays inside Anthropic's published terms, and the design choices below follow from that:

| | |
| --- | --- |
| **Uses the official Agent SDK and the unmodified Claude Code binary** | Anthropic's [legal & compliance page](https://code.claude.com/docs/en/legal-and-compliance) explicitly allows *"an end user signing in to the unmodified Claude Code binary with their own Claude subscription"*. Its [plan article](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) (updated October 7, 2026) says Agent SDK usage signed in with your plan draws from your subscription limits. |
| **Never touches credentials** | Login happens in Claude Code (`claude` → `/login`) through Anthropic's own flow. The bridge never reads, stores or forwards tokens, and sends nothing through a proxy: Claude Code talks to Anthropic directly. |
| **Leaves Claude Code's login options alone** | Products that run Claude Code may not *"remove, disable, or restrict any authentication method built into it"*. By default the bridge passes your environment through unchanged and only *warns* if it would route Claude somewhere other than your Claude login. Restricting to the Claude login (`billing: "subscription"`) is your own opt-in. |
| **Honest attribution** | Requests carry the SDK's genuine `cc_entrypoint=sdk-ts` attribution, and the bridge names itself via `CLAUDE_AGENT_SDK_CLIENT_APP=omp-agent-sdk-bridge/<version>`, the mechanism the SDK documents for apps built on it. Nothing is spoofed. |
| **Forwards your words as written** | Earlier versions rewrote "omp" → "environment" and `~/.omp` → `~/.claude` in your AGENTS.md. This fork forwards your content verbatim. |
| **Respects billing classification** | If Anthropic classifies a request as Extra Usage, the bridge reports it and (by default) stops. To be transparent: OMP's own harness instructions are left out of the prompt because Claude Code's preset already provides the agent framework (see [What reaches Claude](#what-reaches-claude)), not to influence billing, and nothing is renamed or disguised. |
| **Documented interfaces only** | Claude Code is configured only through options, CLI flags, settings and environment variables that Anthropic documents. Undocumented internal flags are never set, and a unit test enforces that for the environment. |
| **For personal use** | The terms forbid *developers* offering claude.ai login to *their users*, or routing requests through other people's plans. Use this with your own login on your own machine. Don't host it for others or share a login. |

Usage limits on Pro/Max/Ultra *"assume ordinary, individual usage of Claude Code and the Agent SDK"*, and Anthropic reserves the right to enforce without notice. For direct API billing, use `"billing": "apiKey"` with a Claude Console key.

**Using it within the terms in OMP**

- **Don't log in to OMP's built-in `anthropic` provider with your Claude Pro/Max account** (OMP's `/login` → Anthropic). That gives a third-party app your claude.ai token, which is exactly what the terms prohibit. Use the `claude-bridge/…` models; they go through Claude Code's own login.
- Use your own Claude login, on your own machine, for your own work. Don't share the login or run the bridge for other people.
- Keep unattended automation off your subscription. Scheduled or always-on agents, and large subagent fleets running while you're away, are where *"ordinary, individual usage"* ends; use an API key (`billing: "apiKey"`) for that.
- OMP's background roles (`modelRoles` such as `smol`) are fine on `claude-bridge/…` models as far as the terms go: they serve your own interactive work, the way Claude Code uses a small model for titles and summaries. They do count against your plan limits and add a few seconds per call while Claude Code starts, so a cheap, fast model is usually the better pick for them.
- Your prompts remain subject to Anthropic's [Usage Policy](https://www.anthropic.com/legal/aup), as they would be in Claude Code.
- Don't use Claude's outputs to train or fine-tune a model (the Usage Policy effective November 12, 2026 forbids it without Anthropic's authorization, and the Consumer Terms already did). Keeping them in a memory or notes system is fine; turning them into a training set is not.
- You're responsible for what the agent does through its tools, including OMP's computer use and browser tools. Supervise input actions, and don't use them to get around another site's terms or bot checks (CAPTCHAs, rate limits, sign-up automation).

## Install

Install from `main` (recommended), so normal plugin upgrades receive the latest updates:

```bash
omp plugin install git:github.com/poog26/omp-agent-sdk-bridge
```

To update, run:

```bash
omp plugin upgrade omp-agent-sdk-bridge
```

Restart OMP after upgrading to load the updated bridge. Updates are pulled when you run the upgrade command, not automatically in the background. See the [CHANGELOG](CHANGELOG.md) for changes.

### Local checkout

From a local checkout:

```bash
git clone https://github.com/poog26/omp-agent-sdk-bridge.git
omp plugin install ./omp-agent-sdk-bridge
```

Then:

1. Log in to Claude Code once: run `claude` in a terminal and type `/login`. The bridge uses Claude Code's login, not OMP's `/login`.
2. In OMP, pick a `claude-bridge/…` model with `/model`, e.g. `claude-bridge/claude-opus-5-6`.

To try it without installing: `omp -e /path/to/omp-agent-sdk-bridge/src/index.ts --model claude-bridge/claude-sonnet-5-6`.

## Models and context windows

The picker follows OMP's Anthropic catalog (with supplemental entries for newly released models the pinned SDK already serves before OMP's catalog adds them). OMP refreshes that catalog daily, and the bridge builds the picker from the refreshed list when OMP loads it, so a new Claude model appears the next time OMP starts after the refresh that found it, without waiting for an OMP or bridge release. Dated snapshot ids are hidden, and so is Mythos (not served to claude.ai plans; set `provider.excludeModels: []` to show it).

Newer models have 1M included on every plan, so they get **one entry**, at 1M and under the model's plain name. A separate 200K entry would only compact earlier, and OMP's own compaction threshold (`compaction.thresholdTokens`) already does that for any model. A second entry appears only where the window is a real plan difference; there the plain id is the default, the other gets a `-1m` / `-200k` suffix, and both are labelled with their window, e.g. *Claude Opus 4.6 (200K)* and *Claude Opus 4.6 (1M)*:

| Model | Picker entries |
| --- | --- |
| Fable 5 / 5.1 / 5.2, Opus 5.6 / 5.5 / 5 / 4.8 / 4.7, Sonnet 5.6 / 5.5 / 5, Haiku 5.5 | one, 1M (included on every plan) |
| Opus 4.6 | 200K + `-1m`; 1M is the default on Max (`plan: "max"`) or with `longContextExtraUsage` |
| Sonnet 4.6 | 200K + `-1m`; 1M is the default with `longContextExtraUsage` |
| Haiku 4.5 and other 200K-only models | one, 200K |
| new models the catalog lists at 1M | one, 1M: every model since Opus 4.7 has had it on every plan. If one is rejected at 1M, pin it with `forceTwoHundredK` |

`provider.contextWindow: "200k"` makes 200K the default everywhere; `provider.forceTwoHundredK` pins individual models to 200K. If you export `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`, the picker offers only 200K windows. If you set that limit only in Claude Code's settings file, also set the bridge's `contextWindow` to `"200k"` so OMP knows when to compact.

**Usable window.** Claude Code refuses requests locally at `window − 23K` (977K on 1M, 177K on 200K). The bridge registers that usable size, so OMP's auto-compaction fires before Claude Code would refuse. Where a model has both windows, the picker label still names the served one.

Thinking levels map to Claude Code's effort, clamped to what each model supports (e.g. `xhigh` on Sonnet 4.6 sends `high`). Opus and Sonnet 5.6 support `low`, `medium`, `high`, `xhigh` and `max`; their adaptive thinking cannot be disabled, so `off` requests low effort with the summary hidden (thinking tokens still count). On models that allow disabling thinking, `off` turns thinking off.
Changing just the effort level takes effect on the running Claude query before the next tool results or prompt, even in unsaved sessions. It doesn't rebuild the transcript or change your Claude Code defaults. Switching thinking on or off or changing its display mode still requires a new query.

## What reaches Claude

Claude Code's own `claude_code` system prompt stays the agent framework. Appended to it, verbatim, are the parts of OMP's prompt that are *yours*, the ones that say what OMP offers, and for a subagent the instructions it was started with:

| From OMP | Forwarded | Setting |
| --- | --- | --- |
| Personality (`PERSONALITY.md` or preset) | yes, as Claude Code's **output style** (see below) | `provider.forward.personality`, `provider.personaAs` |
| Skills, always-apply rules, domain rules | yes; `skill://` / `rule://` read through OMP's tool | `provider.forward.skills` |
| Internal URLs (`agent://`, `history://`, …) and tools OMP runs as `bash` commands (`recall`, `lsp`, …) | yes | `provider.forward.capabilities` |
| `<project-context>`: workstation, AGENTS.md / context files, workspace tree | yes | `provider.forward.projectContext` |
| `APPEND_SYSTEM.md` / `--append-system-prompt` | yes | `provider.forward.appendText` |
| `<memories>`: what OMP's memory backend recalled for the session. Its mental models and instructions are append text; model instructions right after a recall can count as part of it | yes | `provider.forward.memories` |
| A subagent's own prompt: agent definition, shared `context`, how to work with peers and return the result | yes, last | always on |
| OMP's harness instructions (role, tool policy, workflow) | no: Claude Code's preset covers this, and two frameworks in one prompt compete | — |

**Your OMP persona is the voice, not Claude Code's CLI tone.** Claude Code's prompt contains a tone section written for a terminal ("be concise", CLI formatting). Output styles are Claude Code's own feature for replacing exactly that section. The bridge writes OMP's personality block into a small plugin it owns (`~/.omp/agent/claude-bridge/persona-plugin/`) and selects it as the output style, with `keep-coding-instructions: true` so Claude keeps its coding guidance. `PERSONALITY.md` stays the single source: edit it and the next session picks it up. Nothing is written into your `~/.claude`.

Kept **out** of bridge turns by default, because OMP owns these:

- your `~/.claude/settings.json` **hooks** (notifications, memory capture…) → `provider.claudeHooks: true` to allow
- your Claude Code **output style** (OMP's persona takes its place) → `provider.claudeOutputStyle: true` to use yours instead
- Claude Code's own `CLAUDE.md` / `AGENTS.md` loading (OMP already forwards context files)
- Claude Code auto-memory → `provider.autoMemoryEnabled: true`
- MCP servers from `~/.claude.json` / `.mcp.json` and claude.ai connectors
- a repository's `.claude/settings*.json` (could carry hooks that run without a prompt)

## Billing and limits

- `provider.billing: "inherit"` (default) leaves Claude Code's authentication environment alone. If known API key, custom endpoint or cloud-provider variables are set, the bridge warns that they may affect billing.
- `provider.billing: "subscription"` removes known competing route variables from the child environment. The bridge sends the prompt only if the SDK reports its first-party backend, a subscription, and no API key. `provider.billing: "apiKey"` requires a Claude Console key in `ANTHROPIC_API_KEY` and checks that the SDK reports that source on its first-party backend. Conflicting or missing metadata stops the request. This check is based on what the SDK reports, not an invoice or a guarantee about endpoint changes the SDK doesn't report.
- Rate-limit toasts at 80%+ of a window (5-hour / weekly), with the real reset time.
- **OMP's Usage panel** (`/usage`, `omp usage`) shows the limits Claude Code reported for the current `CLAUDE_CONFIG_DIR`. Each window comes from a query whose own account metadata matches the label; if the SDK cannot identify a subscription, the panel marks the account unknown. No credential reads or usage polling.
- **Cost shown in the footer and stats** is an *API-equivalent estimate*: each turn's tokens priced at OMP's list prices for the Claude model, the same way OMP prices every other model. Your Claude plan doesn't bill per token, so this is what the usage would cost on the API, not a charge. Cache writes are priced at the 5-minute or 1-hour rate Claude Code reports.
- **Extra Usage guard**: when a request is billed to Extra Usage, the bridge says so and stops the turn. Set `provider.allowExtraUsage: true` to continue on Extra Usage. For a plan-limit stop, OMP gets the reset time reported for that query, when available; it does not use saved `/usage` figures to decide when to retry. A credit requirement needs a billing action, not a timed retry.

### Prompt caching

- **5-minute cache by default.** On a subscription Claude Code would otherwise write 1-hour cache entries, which cost 2× input against 1.25× for 5-minute ones (reads cost the same). Replayed over 21 real bridge sessions, 5 minutes came out about 10% cheaper, the extra misses from longer pauses included. Set `provider.promptCacheTtl` to `"1h"` for long idle gaps, or `"default"` to leave Claude Code's own choice. It uses Claude Code's documented `CLAUDE_CODE_PROMPT_CACHE_TTL` / `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`.
- **Refreshes for saved conversations.** The bridge keeps the cache alive while a conversation is idle and while it waits for a long tool call. The cache is refreshed with an unsaved fork of the Claude session. The bridge keeps the model, prompt settings, thinking and tools unchanged, and closes the query at the first generated block or delta (including thinking). This is an early cutoff, not a hard one-token cap; other capped requests are still rejected. The ledger reports only the usage received before the cutoff.
- **Who schedules the refresh.** Up to OMP 19.4, OMP's cache warmer asks the bridge for each refresh. OMP 19.5 limited its warmer to providers its built-in catalog lists, so on 19.5+ the bridge schedules the same refreshes itself, with OMP's rules: 90% into the cache lifetime, counted from the last request, for at most 30 minutes, and only when the refresh is worth it (the break-even rule below on a Claude plan, OMP's dollar floor otherwise). OMP's **Cache Warming** setting applies: `idle` (the default) covers both cases below, `streaming` only tool calls, `off` neither. These refreshes appear in `/claude-usage` and the ledger, but not in OMP's session cost. Tracked upstream in [can1357/oh-my-pi#22788](https://github.com/can1357/oh-my-pi/issues/22788).
- **Long tool calls (OMP 19.5+).** A tool call that outlasts the cache lifetime, such as a subagent blocked in `wait`, would make the next request write the whole history again. The bridge refreshes the cache while the tool runs. The next request is certain to come, so the refreshes go on until they have cost as much as the miss would, or for 30 minutes. The tool's result, an abort, a history rewrite, a switch to another model or a refresh that misses the cache ends them. The running query is not touched. One-hour cache entries outlast the 30-minute limit and get no refresh.
- **Finished subagents (OMP 19.5+).** OMP closes a finished subagent's session after `task.agentIdleTtlMs` (7 minutes by default) and reopens it when the subagent is messaged again. The bridge then resumes the same Claude session, as long as OMP is still running and the subagent's history is unchanged. Most finished subagents are never messaged again, so the refreshes stop when one is closed for the first time, and its cache expires within one lifetime. Once a subagent has come back, such as a reviewer working in rounds, its refreshes go on while it is closed, under the same rules and 30-minute limit. They stop when you leave or close any main conversation in that OMP process. With nine or more subagents running at once, OMP runs some in worker threads (`task.workerThreads`), and the bridge keeps closed sessions per thread: a subagent reopened on another thread is rebuilt, and leaving the main conversation doesn't stop refreshes in a worker. A worker stops a minute after its last open subagent closes, and its closed sessions and refreshes end with it. A subagent with an output schema ends its run with `yield`, which OMP finishes by aborting the turn, so its session is not resumed and gets no idle refreshes. If OMP's prompt for the subagent changed while it was closed, Claude can keep following the old one until the session is compacted or rebuilt, because Claude Code reuses the prompt it recorded.
- **OMP's idle compaction doesn't see them.** OMP judges whether the cache went cold by its own clock, and an extension has no way to report a refresh, so with idle compaction on (`compaction.idleEnabled`) OMP can treat a cache the bridge kept warm as expired and run a compaction pass before your next prompt. If that pass rewrites the history, the next turn writes the cache again. Reported upstream in the same issue.
- **Claude-plan break-even rule.** With a verified Claude login the bridge also refreshes an idle conversation when the expected saving exceeds the refresh cost but falls below OMP's dollar threshold. OMP's streaming spend limits still apply. Set `provider.cacheWarming: "omp"` to keep OMP's decision rule on every billing route. If a refresh reports Extra Usage before the cutoff, the bridge stops warming that conversation unless you opted in. The refresh cannot observe events after it closes; the next real turn still checks for Extra Usage.
- **Auto-Learn capture forks.** When OMP runs a private Auto-Learn capture turn against a completed main conversation, the bridge forks the main mirror (`forkSession` + `resumeSessionAt`) instead of rebuilding from OMP history, so the capture reads the cached prefix rather than rewriting it. All tool schemas remain in the prompt for prefix reuse, while execution is limited to `learn` and `manage_skill`, and the temporary fork is deleted when the capture finishes.
- **Side requests copy the main session.** Idle recaps, prompt suggestions, subagent completion probes and a first `/btw` question carry the main conversation. The bridge starts their session as a copy of Claude Code's own records for it, under a new ID, so their prompt starts the same and can read the cached conversation. While a turn is running, whatever Claude Code hasn't written yet is converted from OMP's history, so the newest tool round may be written to the cache again, and before the first finished round of a new session there is nothing to copy. The main session is only read, and one-off copies are deleted afterwards. If OMP's history doesn't match the main session, the side request is rebuilt from that history.
- **Rebuilds can keep the cache.** When a clean checkpoint is available after an abort or failure, the bridge preserves Claude Code's records through that point and converts only the later messages. If the mirror is missing or the conversation was rewritten, it can rebuild from OMP's history instead.

### Watching for wasted usage

The bridge writes token counts to `~/.omp/agent/claude-bridge/usage-ledger.jsonl`. Conversation entries come from streamed requests. AskClaude, one-shots, and conversation turns supplied only as a result are recorded as SDK main-loop totals, not individual request counts.

- **Cache misses.** Each conversation request is compared with the one before it in the same OMP session. If it lands inside the cache lifetime but writes again what the previous request had cached, it's logged as a miss with the likeliest cause: OMP's tool list changed, the system prompt changed (persona, skills, rules, project context), thinking settings changed, it was sent seconds after a large cache write that wasn't readable yet, the bridge rebuilt or rolled back the session, a partial cache hit on the first resume after a single-request start, or unexplained. Misses after `/compact` or `/tree`, and `/btw` follow-ups after the main conversation changed, are logged as expected. A miss of 20K tokens or more also raises a warning.
- **Model switches.** Claude Code can answer on another model after a refusal, or when your account can't use the selected one. OMP then shows the model that answered, and the cost and ledger use that model's list price. A refused attempt adds to the cost only when [Anthropic bills it](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/pricing). When Claude Code retries a refused request itself, each refused request keeps an ordinary ledger row, billed or not. When the API switches models within a single response, the refused attempt gets a row marked `declined`, only if it is billed. One case can be missed: for such a switch Claude Code (checked on 2.1.358) removes the refusal's category, so an attempt refused before any output is left out of the cost and the ledger even if its category is billed. To stop the switches, set `provider.disableRefusalFallback` and `provider.disableModelAccessFallback`. They don't affect a `fallbackModel` list in your own Claude Code settings.
- **Stream differences.** The bridge compares each SDK turn's main-loop total with the requests it saw in that turn. A substantial difference is logged as `unattributed`, not as proof that another request ran. The SDK's main-loop total excludes subagent and auxiliary calls; the ledger is not a complete account of Claude's usage.
- **Footer cache status** is no longer supplied by the bridge. A separate OMP extension can display `cache N%` from normalized conversation usage across every provider; the bridge keeps its miss warnings, ledger and `/claude-usage` report without owning the footer.
- **`/claude-usage [hours]`** (default 24) shows streamed request counts, SDK turn totals, differences, and the largest cache misses with their causes. `/claude-usage off` closes it.
  OMP keeps up to 90 images per request, including screenshots returned by tools. Beyond that limit, dropping an older image can cause a cache miss.

Compaction summaries, titles and recaps also report their usage to OMP, so they count in OMP's stats like any other model's calls.

## AskClaude tool

AskClaude is unavailable unless OMP’s **Hide Secrets** (`secrets.enabled`) is `off` — OMP 19.4.2+ defaults it to `auto`, which also blocks delegation — or when the bridge cannot determine the calling session’s policy. This applies to isolated delegation too: its tool arguments can contain values OMP restored for local use. The refusal points the model to the [`ask-claude` skill](#asking-claude-through-a-subagent-ask-claude-skill), which works with Hide Secrets on.

To ask Claude with Hide Secrets on, type `^` in the prompt, pick a claude-bridge model and write your request, for example `Have ^claude-bridge/claude-opus-5-6 review this plan`. OMP runs Claude as a [subagent](https://github.com/can1357/oh-my-pi/blob/main/docs/task-agent-discovery.md#user-tagged-model-agents), whose requests go through OMP’s secret filter like any other bridge turn. Unlike AskClaude, it does not see the conversation, only the task your current model writes for it, and it has OMP’s normal subagent tools, so say so if you want a read-only review.

Available whenever the active provider is **not** claude-bridge. Ask your current model to *"ask Claude to review this plan"*, *"ask Claude where auth is handled"*, and so on.

| Parameter | Values | |
| --- | --- | --- |
| `prompt` | string | The question or task. |
| `mode` | `read` (default), `none`, `full` | `read` = native read/search tools and task bookkeeping; `none` = no tools; `full` = Claude Code's full toolset including writes and bash. |
| `model` | `opus` (default), `sonnet`, `haiku`, `fable`, or a full id | Family names pick the newest model of that family. Explicit picker variants such as `claude-opus-4-6-1m` select that window. |
| `thinking` | `off` … `max` | Effort level (`off` disables thinking on models that support it; on Opus/Sonnet 5.6 it selects low effort with the summary hidden). |
| `isolated` | boolean | `true` = clean session; `false` (default) = Claude sees the current conversation. |

`read` and `none` use an allowlist with permission prompts off, so Claude Code tools added in the future (or Windows-only ones like PowerShell) can't slip in. Lock out `full` with `askClaude.allowFullMode: false`; the tool then also registers with OMP's read-only approval tier, rejects explicit full-mode calls, and normalizes conflicting full-mode defaults to `read`.

AskClaude does not forward OMP's Skills & Rules section or resolve `skill://` and `rule://` URLs: OMP does not expose a session-scoped instruction catalog to the tool. Called from a subagent, it does not forward that subagent's own prompt either. This applies to both shared and isolated delegation. Regular bridge provider turns still use OMP's own tools for those reads.

## Asking Claude through a subagent (`ask-claude` skill)

The plugin also ships an `ask-claude` skill and three task agents, `claude-opus`, `claude-sonnet` and `claude-haiku`. They do what AskClaude does without its tool, so they work with Hide Secrets on. Ask your current model *"ask Claude to review this plan"* or *"ask Claude haiku what we missed"*, or run `/skill:ask-claude`. The model starts one of these agents through OMP's `task` tool. The agent is an ordinary `claude-bridge` provider turn, so OMP applies its own outbound filters, Hide Secrets included, and Claude works only with OMP's tools and approvals.

- **Read-only.** The agents get OMP's `read`, `find`, `grep`, `glob`, `ast_grep` and `web_search`, no MCP servers (`mcp: none`, OMP 19.4.9+, see below) and no skills, so they can't edit files or run commands with OMP's tools. Tools that other OMP extensions register still reach every subagent, and agent frontmatter can't remove them: if one of your extensions adds a tool that writes, Claude sees it too (its prompt tells it not to use one).
- **The whole conversation.** Claude reads the calling session through `session://<id>` (the id comes from `$PI_SESSION_ID`), with each tool output's head and tail, and opens a turn in full when the elided middle matters. Nothing is summarized for it.
- **Model and level.** The family comes from the request (Opus by default) or from a `^claude-bridge/…` tag. A tag stays a pointer: the skill still uses the read-only agent, not the tag's full-tool `mN` agent. How the level is set depends on your OMP settings:

| Setting | `task` tool offers | Levels you can ask for |
| --- | --- | --- |
| `task.perCallModel: on` | `model` | any level the model supports: `claude-bridge/claude-opus-5-6:medium` |
| `task.enableEffort: true` only | `effort` | `low`, `high` (default) and `max` (the model's highest) |
| neither (OMP's default) | — | `high` only |

The reply names the model and level that actually ran, from the task result. When the level differs from the one you asked for, it says so. If Claude's model is unusable (for example excluded with `provider.excludeModels`), OMP runs a file-defined agent on the calling model instead: the skill then reports that Claude did not answer.

Recommended settings for the full range in `~/.omp/agent/config.yml`:

```yaml
task:
  perCallModel: on
  perCallModelAllow:        # optional: per-call models only from this list
    - claude-bridge/claude-opus-5-6
    - claude-bridge/claude-sonnet-5-6
    - claude-bridge/claude-haiku-5-5
  maxEffortByModel:         # optional: keep subagents off `max`
    claude-bridge/: xhigh
```

`perCallModel: on` lets the model pick a model for any `task` call, not only for this skill. It can pick only models your settings grant: your `modelRoles` values, the agents' own `model` lines and its own model. `perCallModelAllow` narrows that list. If it leaves out a model you use for other subagents, a per-call pick of that model is refused. `maxEffortByModel` caps a per-call level and the `effort` hint. A manual `/model` choice and a `^model:max` tag in your own prompt aren't capped.

To change an agent's tools or prompt, put a file with the same `name` in `~/.omp/agent/agents/`: it overrides the plugin's.

The skill and the agents load from the installed plugin (`omp plugin install`). `omp -e …/src/index.ts` loads only the extension file, so they aren't there in such a run. Judging by OMP's source, they work from 19.3.0, like the rest of the package. `mcp: none` needs 19.4.9: older releases ignore the key, so there the agents may get your MCP servers' tools. `task.maxEffortByModel` needs 19.4.3. Tested live on 19.8.4.

## Configuration

Global: `~/.omp/agent/claude-bridge.json`. Project: `.omp/claude-bridge.json`, which can only *narrow* `askClaude`: it cannot re-enable a disabled tool, widen the default mode, disable default isolation, or restore excluded forwarding fields. **`provider` settings are global-only**, so a cloned repository can't point the bridge at its own executable, change billing, or turn hooks on. See [`claude-bridge.example.json`](claude-bridge.example.json).

**`provider`**

| Key | Default | |
| --- | --- | --- |
| `billing` | `"inherit"` | `"inherit"`, `"subscription"` (Claude login only) or `"apiKey"`. |
| `allowExtraUsage` | `false` | Keep going when a request is billed to Extra Usage. |
| `disableRefusalFallback` | `false` | Show a refusal instead of letting Claude Code retry it on another model (`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK`). |
| `disableModelAccessFallback` | `false` | Fail when your account can't use the selected model instead of letting Claude Code pick another (`CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK`). |
| `plan` | `"pro"` | `"max"` defaults Opus 4.6 to 1M. |
| `longContextExtraUsage` | `false` | Metered 1M for Sonnet 4.6 / Opus 4.6 on Pro. |
| `contextWindow` | `"auto"` | Default window: `"auto"` (measured per model), `"1m"`, `"200k"`. |
| `forceTwoHundredK` | — | Model ids whose default window is pinned to 200K. |
| `excludeModels` | `["mythos"]` | Id substrings hidden from the picker. |
| `forward` | all `true` | `personality`, `skills`, `capabilities`, `projectContext`, `appendText`, `memories`. |
| `claudeHooks` | `false` | Run `~/.claude/settings.json` hooks on bridge turns. |
| `personaAs` | `"outputStyle"` | `"outputStyle"`: OMP's persona replaces Claude Code's terminal-tone section. `"append"`: added after Claude Code's prompt instead. |
| `claudeOutputStyle` | `false` | Use your own Claude Code output style instead of OMP's persona. |
| `autoMemoryEnabled` | `false` | Let Claude Code write its auto-memory. |
| `strictMcpConfig` | `true` | Ignore MCP servers from `~/.claude.json` / `.mcp.json`. |
| `promptCacheTtl` | `"5m"` | Prompt-cache lifetime: `"5m"`, `"1h"`, or `"default"` (Claude Code decides). See [Prompt caching](#prompt-caching). |
| `cacheWarming` | `"subscription"` | Use the break-even rule on a verified Claude plan, or `"omp"` to keep OMP's rule on all routes. |
| `pathToClaudeCodeExecutable` | — | Use this `claude` binary instead of the SDK's bundled one (Claude Code 2.1.327 or newer; 2.1.354+ for Opus/Sonnet 5.6). |

**`askClaude`**: `enabled` (true), `name`, `label`, `description`, `defaultMode` (`"read"`), `defaultModel` (`"opus"`), `defaultIsolated` (false), `allowFullMode` (true), `forward` (personality off by default; skills, capabilities and memories are never forwarded).

Use JSON booleans, not quoted strings. Malformed boolean settings fail closed: invalid opt-ins (such as `allowExtraUsage`, `claudeHooks`, `askClaude.enabled`, or `askClaude.allowFullMode`) are treated as `false`, while invalid guards (`strictMcpConfig`, `askClaude.defaultIsolated`) stay `true`.

`excludeModels` and `forceTwoHundredK` must be arrays of strings. If a catalog field or configuration section has the wrong type, the bridge reports the field and uses its default without dropping the provider.

## How it works

- **Provider turns**: Claude Code runs with its built-in tools off. OMP's tools are served over an in-process MCP server; Claude Code may call only those (`dontAsk` with an allow rule for that one server), and OMP executes them with its own approvals.
- **Session mirrors**: each running OMP session owns separate mirrors under `~/.claude/projects/` (or `$CLAUDE_CONFIG_DIR/projects/`). A session that OMP closed and reopened in the same process, such as a parked subagent, resumes its mirror. After a session switch or a restart the bridge rebuilds from OMP history under a fresh ID; it cannot overwrite a mirror another process may still be writing. The current main, subagent and shared AskClaude mirrors are **retained on disk** after a session switch or shutdown. To remove one, close the owning OMP session and delete only its `<id>.jsonl` and matching `<id>/` directory, if present. Use the `sessionId` in bridge debug logs to identify the file; don't delete the whole projects directory.
- **`--no-session`**: the bridge keeps compatible follow-up prompts and tool rounds in one unsaved Claude conversation, including after the output limit cuts off a tool call. If the query ends or the history or model configuration changes, the bridge cannot resume it from disk. Use isolated AskClaude in this mode.
- **Asides and `/btw`**: in a saved session, OMP answers from a separate conversation that can see completed tool results while the main turn keeps working. On OMP 19.8.2+, OMP runs its read-only lookups (`read`, `grep`, `glob`) and refuses other calls; older versions answer without tools. Follow-ups reuse that conversation until the session ends or switches. Unsaved and one-off side requests cannot run tools.
- **Messages mid-turn**: a message you send while Claude runs a tool (say, waiting on a background job) is written into the running Claude Code session ahead of that tool's result, so Claude reads and answers it at once while the job continues. The same as a native OMP model.
- **One-shot calls**: tool-less calls (compaction summaries, titles, recaps, handoffs) run as isolated, unpersisted single-turn queries with OMP's own prompt for that call. They never touch a mirror.
- **Output limits**: the bridge passes OMP's `maxTokens` to Claude Code as a per-response limit (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`), including for MCP tool descriptions, summaries and ordinary conversations (capped by any smaller `CLAUDE_CODE_MAX_OUTPUT_TOKENS` already exported in your shell). Claude Code may automatically continue a response, so total usage and returned text can exceed the limit; OMP sees the combined cost and only the last response's context size. The bridge still does not advertise a hard cap, and one-token requests remain reserved for cache refresh. Changing a limit mid-tool-round restarts the child on saved history; without session persistence, retry with the original limit.
- **Large cache writes**: a cache write of 64K tokens or more (a rebuilt or freshly started long session) takes a few seconds to become readable. If a tool result comes back sooner, the bridge holds it until 5 seconds after that response started, so Claude Code's next request reads the cache instead of writing the whole history again. Tools that take longer are never held; the hold shows as `heldMs` in the ledger.
- **Failures**: SDK errors and streams that end without a terminal result fail the turn. If Claude fails while OMP is running a tool, the next callback gets that error even if you added a steer. A retry reuses the tool results that already ran. AskClaude cancellation reports an error, not partial work as success.

## Debugging

`CLAUDE_BRIDGE_DEBUG=1` records request metadata, sync decisions, context windows and rate-limit events in `~/.omp/agent/claude-bridge.log` (override with `CLAUDE_BRIDGE_DEBUG_PATH`). It does not record prompt text, steering, tool-result contents or CLI stderr. Review logs for private paths and session IDs before sharing; older bridge logs may contain conversation content.

`CLAUDE_BRIDGE_CLI_DEBUG=1` separately enables the SDK's own debug files and raw stderr captures under `cc-cli-logs/` next to the bridge log. These may include sensitive data. Keep them private and share only redacted excerpts.

## Development

```bash
npm install
npm run typecheck
npm test                 # unit tests (node)
npm run test:contract    # real OMP contracts + offline SDK-boundary/config regressions (needs bun)
npm run test:live        # real calls through your Claude login: one-shot path + AskClaude read mode (needs bun)
```

## Credits

- **[pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge)** by Eli Dickinson: the streaming provider, MCP tool bridge, session sync and AskClaude this builds on, plus the measured context-window and Extra Usage research.
- **Oh My Pi port** and on-demand 1M/200K variants by Jonathan Borgwing ([DevVig/omp-claude-bridge](https://github.com/DevVig/omp-claude-bridge)).
- Initial inspiration from [claude-agent-sdk-pi](https://github.com/prateekmedia/claude-agent-sdk-pi) by Prateek Sunal.
- Community fixes and improvements from [TobiasDV](https://github.com/TobiasDV) and [felixtremblay](https://github.com/felixtremblay).

"Claude" and "Claude Code" are trademarks of Anthropic. This is an independent project, not built, endorsed or supported by Anthropic.

## License

[MIT](LICENSE). See [NOTICE](NOTICE) for attribution.
