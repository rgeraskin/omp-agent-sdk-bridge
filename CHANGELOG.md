# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Show a warning when Claude Code retries a refused request on another model, naming both models and, if known, the refusal category. It appears at most once per turn, or per AskClaude call.

### Fixed
- A side request such as `/btw`, asked while a turn is running, no longer reports a tool call that has only just started as interrupted.
- Continue a subagent's Claude session when you message it after its first `yield`, instead of rebuilding it from OMP's history and writing most of it to the prompt cache again. A first turn stopped by Esc or a failure after answered tool calls now keeps Claude Code's records too.
- Keep the large tool outputs Claude Code saved beside a session file when the conversation moves to a new session ID, as after Esc. They were deleted with the old file while the copied records still pointed to them, so Claude could not open them again.

## [0.11.12] - 2026-12-28

### Fixed
- Apply updated recall, tool instructions and subagent context when resuming a saved conversation. A changed system prompt can cause a cache write.
- Reject stale tool handlers instead of returning another call's result. Keep distinct MCP inputs separate even when they contain extra fields.
- Prevent inherited automatic resume from starting a turn before the billing check. Report a failed transcript write rather than risk sending the prompt twice.
- Stop rescanning previous tool rounds on every tool result to prepare `/btw` follow-ups.
- Keep mental models out of AskClaude and prompts with memory forwarding disabled. Deliver provider prompts and steers without Claude Code expanding file mentions or slash commands.
- Warn when a closed subagent's background refresh incurs Extra Usage.
- Keep tools available to agents with custom prompts, size the description limit to the tool list unless explicitly set, and preserve replies that arrive between tool rounds.
- Avoid assuming a one-hour cache lifetime for miss warnings when Claude Code chooses the lifetime.

## [0.11.11] - 2026-12-28

### Changed
- Updated development and CI to OMP 19.8.15.

### Fixed
- When a connection breaks in the middle of a tool call and Claude Code retries, stop OMP from running the unfinished call with truncated arguments.
- When a connection breaks after a finished tool call, run that call and continue, instead of failing the turn with "Claude Code replaced a cut-off reply".
- When another model takes over partway through a reply, stop OMP from running the declined tool calls, and end a text answer normally.
- When a reply is retried, replaced or fails partway, stop OMP from showing text twice that Claude sent once, bringing back withdrawn text or thinking, and running a kept call twice. Text that the retry itself repeats still appears twice.
- Keep the running Claude Code session when a tool call follows a model switch, instead of rebuilding it for the tool result.
- When Claude Code retries a refused request on another model, price each refused request by its own refusal category, in conversations and one-shot calls. 0.11.10 could leave out a billed refusal, or count a placeholder output token for a refusal that wrote nothing and so charge one that is free. The placeholder also no longer appears in the ledger. README now names the case that still can't be priced, a switch made by the API within one response, and says which refused attempts get a ledger row.
- Keep the running Claude Code session when a reply contains redacted thinking. Its tool results were reported to Claude as interrupted and sent again in a new session, and in an unsaved OMP session the turn failed.
- Let OMP's side requests (idle recaps, prompt suggestions, subagent completion probes, the first question of a `/btw`) reuse the main conversation's prompt cache instead of writing it all again. Their session now starts as a copy of Claude Code's own records for the main conversation, also while the main turn is running. It is still rebuilt from OMP's history when no matching records are available. The main session is only read.
- In a saved session, run side requests in the directory of the main conversation's Claude session, when it has one. OMP doesn't send a directory with them, so the bridge used the one of the OMP process.
- With `--no-session`, a reply cut off by the output limit inside a tool call no longer ends the conversation. Claude Code is interrupted instead of closed, so OMP's request for smaller calls and your later prompts continue in the same unsaved conversation. Before, both failed with "this continuation needs a transcript".
- Forward a subagent's own prompt block (agent definition, shared `context`, peer and completion instructions) to Claude. It was dropped silently, so subagents on bridge models never saw their own instructions. Prompt blocks that are still not forwarded are listed in the debug log by index, kind and length.
- Recognize a subagent prompt that starts with OMP's default harness even when an extension hook removed its `<project-context>` block. The harness text was forwarded as custom text, and without a bound session prompt the subagent ran as a one-shot call without tools.
- Forward OMP's internal URLs, the tools it runs as `bash` commands (`recall`, `retain`, `lsp`, …) and the `<memories>` block its memory backend recalled. Claude was told to use memory but not how, and did not see the facts recalled at the start of a session. Turn them off with `provider.forward.capabilities` and `provider.forward.memories`. The debug log's list of prompt blocks that are not forwarded now also has unknown sections of OMP's main prompt, and skips the blocks the bridge leaves out on purpose.
- When OMP reopens a finished subagent it had parked, resume its Claude session instead of rebuilding it from OMP's history, so it can read what is still in the prompt cache. This works while OMP keeps running and reopens the subagent on the same thread, if the subagent's history is unchanged and its last run did not end with `yield`.
- On OMP 19.5+, keep the idle cache refreshes of a parked subagent that has already come back once, for at most 30 minutes after its last turn. A subagent that finished for the first time is no longer refreshed, also before OMP parks it: most are never messaged again. Extra Usage in any conversation stops the refreshes of parked subagents.
- On OMP 19.5+, keep the prompt cache alive while a saved conversation waits for a tool call longer than the 5-minute cache lifetime, such as a subagent blocked in `wait`. Before, the next request wrote the whole history again. The refreshes follow OMP's Cache Warming setting (`idle` or `streaming`) and stop when the tool returns, on an abort, after 30 minutes, or once they have cost as much as the miss would.
- Time the bridge's own cache refreshes from the last request instead of the end of its reply. After a reply longer than about 30 seconds, an idle refresh came too late and wrote the whole prompt again.
- Report a cache miss that follows a refresh which read the whole prompt but also wrote something new. Before, such a refresh did not count, and a later miss could go unreported.
- Thanks to [@rgeraskin](https://github.com/rgeraskin) for these fixes (#64-#73).
- When a connection breaks just as Claude starts a text or thinking block, keep the running Claude Code session for the next tool result. The bridge kept the empty block and OMP didn't, so the reply looked edited: the session was rebuilt, and in an unsaved session the result was lost and the turn failed.
- With `--no-session`, keep the conversation when several text replies in a row hit the output limit. It ended there, and every later prompt failed with "this continuation needs a transcript".
- When the output limit cuts off a tool call in a saved session, stop OMP from showing text twice.
- Give each tool call its own result when Claude Code starts parallel calls in another order, or skips one that a hook denied (`provider.claudeHooks`). Results were paired by position. Handlers of replaced calls are also released, and no longer take the next call's result.
- After an interruption or restart right behind a tool result, keep Claude Code from putting a "No response requested." reply of its own into the conversation. Claude could repeat it and stop. The next prompt is now part of the resumed session instead of following it. With `provider.billing` set to `subscription` or `apiKey`, with a custom `provider.pathToClaudeCodeExecutable`, and for prompts that start with `/`, the reply still appears, but Claude is told to continue the task instead of getting a bare `[continue]`.
- When your instructions (AGENTS.md, rules, skills, personality, append text) change during a saved session, send them to Claude from the next prompt on. Claude Code records the system prompt of the first request and ignored the change until a compaction or a restart of OMP. The change writes the conversation to the cache again once.
- Warn once when Claude Code reports Extra Usage although no plan limit is reached.
- Keep reading the prompt cache on a `/btw` follow-up when the turn before it used tools and OMP replays only its text, as after a restart, over RPC and on older OMP. The conversation was written to the cache again.
- Use the login from `~/.claude/settings.json` (such as `apiKeyHelper`) for summaries, titles and other one-shot calls too. They failed with "Not logged in" while chat worked. Hooks from that file never run for them.
- Send OMP's long tool descriptions whole. Claude Code cut them at 4,096 characters.
- Keep an Auto-Learn capture limited to its two tools when OMP adds a reminder after the capture prompt.
- Send no cache refresh when OMP's cache retention is `none` or a prompt is already queued, and end a refresh at hidden thinking.
- Don't repeat a usage warning when Claude reports the window's reset time only later.
- When rebuilding a session, send a placeholder for a failed tool result without output, which the API rejects when empty.
- Forward a rule whole when it quotes OMP's `# Internal URLs` section.
- With OMP's `inlineToolDescriptors: "on"`, always forward the tool descriptions it moves into the prompt, with a note on the tool names, instead of treating them as part of the internal URLs.
- Leave no session file behind when Claude Code writes to a deleted one-off copy, or when an aside changes directory.
- Several of these were found by [@felixtremblay](https://github.com/felixtremblay/omp-agent-sdk-bridge/commit/7946669), [@elidickinson](https://github.com/elidickinson/pi-claude-bridge), [@moriturus](https://github.com/moriturus/omp-claude-bridge), [@imorte](https://github.com/imorte/omp-claude-bridge) and [@podalanga](https://github.com/podalanga/omp-claude-bridge) in their versions of the bridge. Thank you!

## [0.11.10] - 2026-12-25

### Added
- `provider.disableRefusalFallback` and `provider.disableModelAccessFallback` stop Claude Code from switching models after a refusal, or when your account can't use the selected one. Both are off by default and apply to every Claude Code process the bridge starts. Suggested by [@rgeraskin](https://github.com/rgeraskin) in #54.

### Changed
- When Hide Secrets blocks AskClaude, the message now says how to ask Claude anyway: tag a claude-bridge model with `^`, which runs it as an OMP subagent behind OMP’s secret filter. AskClaude itself stays blocked.
- Updated development and CI to OMP 19.8.14 and Claude Agent SDK 0.3.358 (Claude Code 2.1.358).
- Send inline Claude Code settings over stdin (`settingsDelivery: "initialize"`) instead of the process command line. A custom `pathToClaudeCodeExecutable` now requires Claude Code 2.1.327 or newer (2.1.354+ for Opus/Sonnet 5.6).

### Fixed
- Treat Opus 5.6 and Sonnet 5.6 as native 1M models with mandatory adaptive thinking: thinking `off` selects `low` effort with the summary hidden instead of sending `thinking: { type: "disabled" }`, and Opus 4.5 no longer receives adaptive thinking options.
- Enforce a selected 200K window on native 1M models (`CLAUDE_CODE_DISABLE_1M_CONTEXT=1`) and honor an inherited `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` in the picker.
- Forward OMP's `maxTokens` as a per-response output limit (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`) across conversations, one-shot calls, and cache refreshes (keeping `maxTokens: 1` / `cacheReplay` / `prewarm` reserved for cache refresh).
- Preserve all fragments of automatically continued replies, sum each response's usage and cost while reporting only the last response's context size (`contextTokens`) for compaction, and end cleanly as truncated (`length`) without API error text when continuations are exhausted (`max_output_tokens`).
- Discard replies and tool calls when Claude reports `schema_enforcement_failed`, keeping any earlier steered replies and billed usage.
- Report reasoning tokens onto OMP's `usage.reasoningTokens` field instead of `usage.reasoning`.
- Thanks to [@felixtremblay](https://github.com/felixtremblay/omp-agent-sdk-bridge/commit/de815ed) for these fixes.
- Keep usage ledger rows that could not be written and retry them with the next append, in order and without repeating rows already written (newest 500 per ledger).
- Cancel the wait for a large prompt-cache write as soon as the turn is aborted or its query ends.
- When a turn fails on a plan limit, drop only Claude Code's refusal text; short replies and replies that mention a session or plan limit stay in the transcript.
- Retry deleting a temporary session mirror after 100 ms, 300 ms and 1 s when Windows still holds the file, instead of once.
- Apply the Claude-plan cache-refresh rule when the login is confirmed only after a fast turn has finished.
- Shorten AskClaude action paths against the session's working directory instead of the process's.
- Asides can read files (OMP 19.8.2+) and see completed tool results while the main conversation keeps working. OMP enforces the read-only tool set.
- Avoid replaying stale signed thinking after compaction or when a follow-up aside sees new main conversation history.
- Let OMP 19.8.9+ recover from schema failures within its limit of three retries, without repeating completed tools.
- Keep the replacement answer and report the serving model when Claude Code switches models. Discard declined tool calls before execution.
- When a reply fails or is cancelled before any visible output, keep its prompt in the conversation as OMP's built-in Anthropic provider does, without a placeholder reply.
- Thanks to [@felixtremblay](https://github.com/felixtremblay/omp-agent-sdk-bridge/commit/9dfff75) for the asides, retry, model-fallback and interrupted-reply fixes above.
- Price and ledger each response by the model that served it, not the one selected, across conversations, one-shot calls, AskClaude and cache refreshes. Refused attempts are charged only when Anthropic bills them, and the bridge no longer refreshes the selected model's cache after another model answered. Reported by [@rgeraskin](https://github.com/rgeraskin) in #55.

## [0.11.9] - 2026-12-21

### Added
- Support Claude Opus 5.6 (`claude-opus-5-6`) and Claude Sonnet 5.6 (`claude-sonnet-5-6`) at 1M context, including supplemental catalog entries so they appear in `/model` immediately before OMP's own Anthropic catalog adds them.

### Changed
- Updated Claude Agent SDK to 0.3.354 (Claude Code 2.1.354).
- README: OMP's idle compaction can't see the bridge's own cache refreshes, so it may compact a cache the bridge kept warm (can1357/oh-my-pi#22788).
- Updated development and CI to OMP 19.8.6 and Claude Agent SDK 0.3.353 (Claude Code 2.1.353).
- Updated for OMP 19.6.1 and Claude Agent SDK 0.3.347 (Claude Code 2.1.347); development and CI now run against them.
- Updated for OMP 19.4.11 and Claude Agent SDK 0.3.341 (Claude Code 2.1.341); development and CI now run against them. SDK 0.3.341 also fixes Auto-Learn capture forks (`forkSession` + `resumeSessionAt`) failing for a message from before a Claude Code compaction.
- Updated for OMP 19.4.9; development and CI now run against it. No bridge changes were needed: the bridge already drops foreign reasoning rather than replaying it as text, which OMP 19.4.9 fixed for its own Anthropic provider.

### Fixed
- Avoid a 400 resume loop when the last turn in a rebuilt session held only unreplayable thinking (from another provider, another model, or a turn cut off mid-thought) by dropping that content-free tail instead of emitting a placeholder. Ported from `elidickinson/pi-claude-bridge`; thanks to [@elidickinson](https://github.com/elidickinson) and [@vnetmx](https://github.com/vnetmx).
- Apply effort changes on the running Claude query in saved and unsaved sessions, including when automatic reminders accompany tool results.
- Preserve images when a mid-turn message needs replaying and avoid resuming from discarded thinking-only replies.
- Report hidden thinking progress to OMP, recognize nested thinking-token counts, and stop idle refreshes when another query detects disallowed Extra Usage. Thanks to [@felixtremblay](https://github.com/felixtremblay/omp-agent-sdk-bridge/commit/7946669d) for these six improvements.
- Stop the sixth image in a conversation from evicting the first and forcing Claude Code to rebuild its session. Bridge models now use OMP's 90-image limit for custom Anthropic endpoints.
- Restore idle prompt-cache refreshes on OMP 19.5+. OMP 19.5 limited its cache warmer to providers in its built-in catalog, so it silently stopped refreshing Claude bridge conversations. The bridge now schedules those refreshes itself on 19.5+ with OMP's timing, 30-minute idle horizon, Cache Warming setting and cost rules; on older OMP, OMP's warmer still drives them. Upstream: can1357/oh-my-pi#22788.
- Stop Claude from apologising for a "No response requested." it never wrote. When an extension adds a hidden message after your prompt (per-turn memory recall, for example), the bridge sent only that last message as the prompt and wrote your actual message into the resumed transcript, where Claude Code closed it with a synthetic `"No response requested."` reply. All user input at the end of the history is now this turn's prompt, in order, and stays out of the transcript. AskClaude still sends only its delegated prompt.
- Stop OMP 19.4.9+ from showing "waiting for a response" while Claude is visibly thinking or writing. Claude Code owns the HTTP stream, so OMP's request trace never saw a frame; the bridge now reports Claude's stream events to it, and Claude Code's own API retries show as provider retries (e.g. `529 · retry 1/10 in 2s`).

## [0.11.8] - 2026-12-05

### Changed
- Updated for OMP 19.4.4 and Claude Agent SDK 0.3.337 (Claude Code 2.1.337); development and CI now run against them. The minimum stays OMP 19.3.0. A custom `pathToClaudeCodeExecutable` must now be Claude Code 2.1.326 or newer, since the SDK sends MCP servers in its initialize request.

### Fixed
- AskClaude works again on OMP 19.4.2+ when Hide Secrets is off: OMP turned `secrets.enabled` into `auto`/`on`/`off`, and the bridge only accepted the old boolean `false`, so it refused every delegation. `auto` and `on` still block it.
- Keep saved Claude turns running when only the effort level changes between tool calls, and apply the new level on the next user prompt without rebuilding the conversation.
- Prevent the `/usage` panel from showing a stale duplicate `7 days` bar after `seven_day_overage_included` resets and stops being reported, and label it `7 days (incl. Extra Usage)` when current.
- Fork the main conversation's Claude session for OMP's Auto-Learn capture turns instead of rebuilding it, so each capture reads the cached conversation rather than writing it again (ported from `@felixtremblay`'s fork).
- Stop a private Auto-Learn capture if it requests a tool outside its capture permissions (`learn`, `manage_skill`), keeping all tool schemas in the prompt for cache reuse while preventing repeated retries (ported from `@felixtremblay`'s fork).
- Keep tool results in the running Claude query when OMP reorders the keys of a tool call's arguments (ported from `@felixtremblay`'s fork).

## [0.11.7] - 2026-12-02

### Fixed
- Keep `/btw` follow-up turns reusing their warm Claude mirror when Claude emits thinking blocks or multiple text blocks instead of rebuilding the mirror on every follow-up.
- Deliver user steers interleaved between parallel tool results both live and when extending a rolled-back Claude mirror, without dropping later tool results as orphans.
- Replace a live parked tool-round query when OMP changes active tools, projected system prompt, or working directory mid-turn, and retire persistent parked queries before compaction, `/tree`, or a fresh prompt rebuilds the mirror.
- Keep streaming state, tool calls, and cache-write TTL splits clean when Claude Code replaces a cut-off response with a second `message_start` or replays deferred steers in a continuation query.
- Rebind `AbortSignal` across persistent tool-result turns, finish aborts during async `onPayload` dispatch cleanly as aborted, and close an idle-EOF race in `--no-session` follow-ups.
- Rebuild from all prior messages when OMP history shortens without a compaction/tree event, and require a completed query before skipping trailing assistant messages in shared AskClaude mirrors.
- Omit empty text blocks paired with images in converted `tool_result` arrays, preserve root `$ref`, `properties` + `anyOf`/`oneOf`, and empty-object union branches in MCP tool schemas, and avoid false `sessionId drift` warnings on metadata-bounded Claude JSONL files.
- Scope OMP prompt extraction so `# Personality` only reads before `Runtime`, H1 headings inside `<generic-rules>` do not truncate skills and rules, and literal `</project-context>`/`</critical>` text inside repository files does not truncate project context or leak harness reminders.
- Honor Windows case-insensitive environment-variable names when stripping parent Claude Code session variables, enforcing child guards, and respecting user fine-grained tool streaming opt-outs.
- Stop stripping OMP tools matching `askClaude.name` when AskClaude is disabled, isolate AskClaude's top-level text and stop reason from subagent stream events, and guard malformed `Agent` descriptions in AskClaude status updates.
- Stop arming plan-limit wait classification on allowed Extra Usage turns or stale earlier rejections once a window returns to allowed.
- Harden usage storage and `/claude-usage` against unknown or malformed ledger entries, locked concurrent Windows reads/renames, and persona output-style atomic writes/LRU eviction.
- Clarify in the README and config comments that AskClaude never forwards OMP's Skills & Rules section.
- Keep tool rounds and follow-up turns in the same Claude conversation when OMP adds or re-times non-outbound block metadata such as `thinking.duration` (fixes repeated session rebuilds and cache misses on every tool call in OMP 19.4+).
- Report the requested OMP model to provider hooks when the initiating session's Claude context window is not yet known.
- Keep API refusals and raw provider errors out of shared AskClaude history while retaining that an affected tool did not run.
- After `/move`, AskClaude follows the destination workspace’s settings without gaining permissions beyond those approved when the tool was registered.
- Include compaction summaries, branch summaries, and model-visible journal notes in shared AskClaude history.
- Keep imported tool-call IDs valid and distinct when rebuilding or extending Claude history, so recorded results still answer the right calls.
- Preserve signed and redacted Claude thinking across compatible history rebuilds, without replaying thinking from replaced replies or rewritten history.
- Keep tool rounds in the same Claude conversation when OMP adds a tool-intent label, including under `--no-session`.
- Preserve the arguments of registered tools that replace a built-in tool, such as `read`.
- Keep Claude billing verification and Extra Usage policy tied to the OMP session that started the request.
- Keep disabled project and append text out of Claude's persona and skill instructions.
- Apply model and thinking changes at a tool boundary without rerunning completed tools. If no transcript is available, report that the turn cannot resume.
- Cancel side requests still waiting to dispatch when their OMP session closes.
- Create imported and recovered Claude transcripts with owner-only permissions on POSIX.
- Keep AskClaude progress and replies working when Claude returns malformed checklist items.
- Keep AskClaude from reading another workspace's instructions. Delegation omits OMP skills and rules when it can't read them through the calling session.
- Keep a cancelled cache refresh's usage out of the next conversation. The bridge ledger still records the charge.
- Show Claude all required arguments for tools whose input schema combines object schemas with `allOf`.
- Keep usage ledger entries queued while another OMP process is reading the ledger, instead of dropping them after a short wait.
- Keep ordinary `--no-session` follow-ups in the same unsaved Claude conversation without creating a transcript.
- Report cache-refresh usage already received before cancellation without renewing the cache, and respect OMP's streaming refresh spend limit.
- Retain separate Usage windows for a verified Claude login even when Claude omits the key-source field.
- Keep both ledger generations visible to `/claude-usage` while another OMP process rotates the ledger.
- Withhold prompts in explicit billing modes when the SDK can't verify the requested authentication route.
- Block AskClaude when OMP’s Hide Secrets is enabled or cannot be checked, in both shared and isolated modes.
- Keep Claude queries and mirrors scoped to their owning OMP session. Do not overwrite another process’s mirror or save Claude transcripts under `--no-session`.
- Reject hard output-token caps outside recognized OMP cache replays; the SDK cannot enforce them.
- Resume a cold turn from its recorded tool results, or report a pairing error without rerunning tools.
- Reconcile replacement replies after an interrupted stream, report truncation, and preserve images and reply text on tool-free side turns.
- Reject unsupported tool choices without releasing parked work, flag AskClaude failures for OMP, and preserve cancellation even when the SDK iterator throws.
- Keep Usage windows tied to the reporting account and Claude configuration directory.
- Keep the provider available when catalog lists or configuration sections have invalid types.
- Keep back-to-back Claude queries isolated and retry failed tool rounds without running their tools again.
- Use the rejecting Claude query's reset time, distinguish credit requirements from timed limits, and reject malformed billing and permission opt-ins. Explicit billing modes also honor Windows environment-variable casing.
- Never dispatch incomplete tool calls; side requests such as `/btw` cannot run tools or leave a Claude query waiting for their results.
- Close cancelled AskClaude work, reject incomplete SDK streams, and recover from missing or interrupted mirrors without discarding a usable checkpoint.
- Report real cache writes. Distinguish streamed requests from SDK turn totals and price result-only replies.
- Keep concurrent `/usage` updates and ledger appends from overwriting one another; recover after a torn ledger line.
- Rebuild Claude history when OMP changes already-sent messages, including during a tool round, instead of replaying the old content.
- Keep saved Claude turns bound to their OMP session even when an extension replaces the provider payload, and notify OMP when subsequent requests dispatch.
- Treat utility and AskClaude prompts as literal text rather than expanding file mentions or running slash commands. This also skips Claude Code's turn-start attachments.
- Preserve custom CLI and SDK system prompts without disabling the agent's tools.
- Apply AskClaude's project policy from the session workspace and honor OMP's Block Images setting in shared history.
- Restore a pruned persona style before reusing it for an idle cache refresh.

### Changed
- Routine debug logs no longer contain prompts or tool results. Raw CLI debug and stderr capture now require `CLAUDE_BRIDGE_CLI_DEBUG=1`.
- Set the minimum OMP version to the contract-tested 19.3.0; OMP 18.15 lacks required extension APIs.

### Restored
- Idle prompt-cache warming for saved Claude conversations, including the Claude-plan break-even rule. A refresh uses an unsaved fork and closes it at the first generated block or delta, including thinking. An Extra Usage event before the cutoff stops warming for that conversation by default. A refresh cannot see events after the cutoff; the next real turn still checks.

## [0.11.6] - 2026-11-29

### Changed
- Updated for OMP 19.3.0; development and CI now run against it.

### Fixed
- Claude plan-limit refusals no longer post duplicate bridge errors. OMP still
  receives the failed turn and reset time for its retry countdown or final error.
- Claude no longer receives OMP's own harness instructions (tool policy, workflow,
  delivery rules) as part of your personality. Since OMP 18.18.2 changed its section
  markers, the forwarded personality ran on through the rest of OMP's prompt.

## [0.11.5] - 2026-11-25

### Changed
- Updated for OMP 19.2.0; development and CI now run against it. The `AskClaude`
  renderers type the older pi-tui `Text` fallback themselves, since the 19.2
  types no longer declare it.

### Fixed
- When OMP compacts during a tool call, the bridge now resumes from the compacted
  history instead of continuing the Claude Code query with the old context.
  The tool results and any steering messages carry over without rerunning tools.
- Cache warming skips unfinished or invalidated mirrors rather than sending
  another request with stale context.
- The extension loads again on OMP 19.2, which removed pi-tui's `Text` component;
  the `AskClaude` tool's call and result render as wrapped rows there. Older OMP
  versions keep the `Text` component.
- Aborting a turn after several tool calls no longer re-writes the whole
  conversation to the prompt cache on the next turn. The bridge now keeps Claude
  Code's own records through the latest tool round it has written instead of
  only up to the turn's start, so the next request still reads the cache the
  aborted turn wrote. The usage ledger names a remaining miss after an abort
  instead of calling it unexplained.
- The usage ledger identifies a partial cache hit on the first resume after a
  one-request start. In live testing, Claude Code replayed its environment and
  output-style block unchanged but wrote about 9K tokens to the cache again.
  The diagnostic does not suppress cache-miss warnings.

## [0.11.4] - 2026-11-20

### Fixed
- A Claude plan-limit error ("You've hit your session limit · resets 4am") now
  carries the real reset time from the rate-limit report Claude Code sent just
  before it, in the wording OMP recognizes. OMP's error classifier does not match
  "session limit" and cannot time-parse "resets 4am", so the turn failed on the
  spot; with the appended hint it classifies the error as a usage limit, sleeps
  until the reset (`retry.waitForUsageReset`) and resumes on its own. The Extra
  Usage stop message gains the same hint.
- The streamed refusal text is no longer kept as the failed turn's assistant
  output. OMP refuses to replay a failed turn that committed text, so the
  committed "You've hit your session limit…" made the turn non-retryable even
  with the hint; the failed turn is now content-empty like Codex limit errors,
  and partial work unrelated to the refusal stays in the transcript.

## [0.11.3] - 2026-11-20

### Changed
- Updated for OMP 19.0.1; development and CI now run against it.
- On a Claude plan, the bridge still turns OMP's "stop" warming decision into a
  refresh when it pays off, but no longer overrides OMP 19's "compact" decision.
- AskClaude's skill reader handles `skill://` resources an MCP server serves as
  bytes (OMP 19): images reach Claude as images, other binary files as a short
  notice instead of garbled text.

### Fixed
- OMP's private Auto-Learn capture asks for a short acknowledgment on Claude
  instead of silence, so Claude Code does not need to retry a thinking-only
  response. Normal prompts and capture tool permissions are unchanged.
- A failed Claude query no longer poisons later queries in the same OMP process.
  Fresh queries clear the previous SDK error and Extra Usage stop flag, so a
  successful request after a limit reset does not fail with the old reset-time
  message. Failures still remain intact across tool calls within the same query.
- A quick tool call right after a large cache write no longer writes the whole
  history to the cache a second time. A 64K+ token write (a rebuilt or freshly
  started long session) wasn't readable yet when Claude Code sent its next request
  2-4 seconds later, so that request wrote it again. The bridge now holds tool
  results until 5 seconds after such a response started; the hold is recorded as
  `heldMs` in the usage ledger. A miss of this kind is reported with its timing
  instead of as "unexplained".
- Overlapping subagent loads no longer remove `claude-bridge` from the shared
  OMP model registry and leave the parent reporting a missing API key. Each load
  registers the provider while preserving the active stream callback.
- `/btw` follow-ups no longer write the whole side conversation to the cache
  again. The bridge dropped every side request's session mirror when it finished,
  so each follow-up rebuilt it from OMP's history, and only the system prompt was
  read from the cache. A side conversation now keeps its mirror and resumes it
  while the main conversation it carries is unchanged. If the main conversation
  changed, the mirror is rebuilt and the miss is logged as expected with that
  cause. One-off side requests still drop their mirror.

## [0.11.2] - 2026-11-14

### Fixed
- Claude usage-limit notifications no longer interrupt turns on Codex or other
  providers when a parked query or background Claude request reports a limit.
  Notices follow the currently selected model; usage recording and the Extra Usage
  billing guard remain active regardless of the selected provider.
- AskClaude enforces `allowFullMode: false` at execution, including omitted modes
  and conflicting defaults, so a read-approved call cannot enable full permissions.
- Project configuration can only narrow global delegation, isolation, mode and
  context-forwarding defaults; it cannot re-enable a globally disabled tool.
- Recovery after an interrupted or failed tool-using turn replays from the message
  boundary associated with the saved clean prefix, preserving the request and tool results.
- Rebuilt history preserves image-bearing tool results. Abandoned prompt streams
  reject all pending steering acknowledgements instead of leaving delivery suspended.
- One-shot summaries and titles honor the Extra Usage stop policy. Cache refreshes
  honor it too and propagate SDK failures or missing usage instead of reporting success.
- Non-streamed assistant/result fallback emits answers once. Root-union tool schemas
  retain overlapping property alternatives instead of advertising only the first branch.
- AskClaude translates explicit context-window variant IDs to the corresponding
  Claude Code runtime and can read forwarded OMP skills, references and rules through
  a scheme-restricted read-only MCP tool. No-tool mode does not expose that resolver.
- Usage warnings are deduplicated per window and reset period. Account changes
  discard stale account-bound limits while retaining observations from the new query.
- Live smoke tests await registration and check the current package version. Offline
  contract checks now cover provider error/billing paths, delegation permissions,
  instruction resolution and project configuration restrictions.
- Shared AskClaude delegations use an OMP-session-specific mirror instead of a
  project-wide singleton, preventing concurrent conversations from sharing history.

### Changed
- The recommended install now tracks `main`, so `omp plugin upgrade omp-agent-sdk-bridge`
  receives the latest updates. Version pinning is documented as an optional alternative,
  with instructions for switching existing pinned installs back to `main`.

## [0.11.1] - 2026-11-14

### Fixed
- New Claude models now arrive with the picker instead of after it. 0.11.0 re-registered
  the picker from OMP's live catalog at `session_start`, which OMP emits after it has
  restored a session's model, so a session on a model from the live catalog failed to
  resume ("model not found"). The bridge now reads OMP's refreshed Anthropic catalog from
  OMP's cache when it loads (offline, through OMP's own catalog manager) and registers once.
  A new model appears the next time OMP starts after the daily refresh that found it.
- Re-registering mid-session could drop your `models.yml` overrides for `claude-bridge`
  models until OMP next rebuilt its catalog, and left an active session on stale model
  metadata. The bridge no longer re-registers.
- Overrides set on OMP's own `anthropic` provider no longer leak into bridge models: the
  catalog is read before user overrides, so e.g. an `anthropic` `maxTokens` override can't
  move the bridge's compaction point.

## [0.11.0] - 2026-11-14

### Added
- New Claude models appear in `/model` without an OMP or bridge release. The picker came
  from the catalog bundled with OMP, so a new model waited for the next OMP release even
  though OMP refreshes its Anthropic catalog daily. When a session starts, the bridge now
  rebuilds the picker from OMP's live catalog and re-registers it if anything changed.

### Changed
- Picker names carry a window label only where a model really has two entries (Opus 4.6
  and Sonnet 4.6: "(200K)" and "(1M)"). A model with one window is listed under its plain
  name, e.g. *Claude Opus 5.5* instead of *Claude Opus 5.5 (1M)*. Ids are unchanged.

## [0.10.0] - 2026-11-14

### Removed
- The Claude-only cache footer and its process-wide totals. A conversation-wide cache
  indicator is outside the bridge's scope. Cache-miss detection, warnings, usage
  reconciliation and `/claude-usage` are unchanged.

### Fixed
- Tool input didn't stream: a `write`'s content appeared all at once after Claude finished
  generating it, instead of filling in live like OMP's own providers. The guard that keeps
  Claude Code from sending telemetry also stops it fetching the flag behind fine-grained tool
  streaming, so the bridge now sets Claude Code's documented
  `CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=1` (an explicit `0` still opts out).
- Tool calls still didn't preview while streaming once the input arrived live: the bridge
  only parsed complete JSON, so a call's arguments stayed empty until Claude finished, and
  it kept the raw JSON where OMP's renderers don't look. Tool blocks now carry it on OMP's
  `setStreamingPartialJson` symbol and are parsed with `parseStreamingJsonThrottled`, the
  same as OMP's Anthropic provider, so `write`, `eval`, `bash` and the rest fill in as they
  stream. A contract check holds the bridge to OMP's own helpers.

## [0.9.0] - 2026-11-02

First release of the poog26 fork, renamed **omp-agent-sdk-bridge**. Targets Oh My Pi 18.15+
and Claude Agent SDK 0.3.308.

### Added
- A usage ledger (`~/.omp/agent/claude-bridge/usage-ledger.jsonl`) records every request
  Claude Code makes for the bridge: conversation turns, compaction summaries and titles,
  cache refreshes and AskClaude. Each conversation request is checked against the previous
  one of its session: a cache miss inside the cache lifetime is logged with its likeliest
  cause (tool list, system prompt or thinking changed, session rebuilt, or unexplained) and
  warned about from 20K tokens. Claude Code's per-query total is reconciled against the
  requests the bridge saw, so calls made outside the conversation are flagged. The footer
  shows the session's cache hit rate and any misses; `/claude-usage [hours]` summarizes the
  ledger. Measured before shipping: Claude Code made no calls beyond the streamed ones, and
  an aborted request's cache entry was read in full by the next one.
- OMP's Usage panel (`/usage`, `omp usage`) lists the Claude Bridge provider with its
  5-hour and weekly limits, reset times and account (from the SDK's `accountInfo()`).
  The figures come from the rate-limit reports Claude Code sends with each turn, kept in
  `~/.omp/agent/claude-bridge/usage.json` (percentages, reset times, email and plan name;
  nothing secret). Below the warning threshold those reports carry percentages only in a
  per-window breakdown the SDK doesn't type yet; it's read as optional display data.

### Fixed
- Compaction summaries, titles and recaps reported zero usage to OMP, so their tokens
  never showed in OMP's stats. They now carry the usage Claude Code reports.
- Idle gaps no longer lose Claude's prompt cache when a refresh would pay off. OMP's cache
  warmer only refreshes while idle if the expected saving clears $0.05, so a real 89K-token
  Opus conversation (expected saving ~$0.046, a miss ~24× a refresh) was never refreshed
  and missed after five minutes. On a Claude login the bridge now answers OMP's
  `cache_warming_decision` with a break-even rule (refresh when the expected saving beats
  the refresh). API keys keep OMP's rule, and `provider.cacheWarming: "omp"` restores it.
  Verified live: a refresh past four minutes idle read the whole prefix and wrote nothing,
  and the turn after a 5½-minute gap hit the cache.
- Claude turns now show cost in OMP's footer and stats, like other models. The bridge had
  zeroed every model's prices, so cost read $0 and the footer had nothing to show. Models
  keep OMP's list prices and are priced by OMP's own calculator, which also fills the
  cost total and honours the 5-minute / 1-hour cache-write split Claude Code reports. The
  figure is an API-equivalent estimate, not a charge against your plan. Turns from before
  this change keep their recorded zero cost.

### Changed
- Prompt caching. Claude Code is told to use the 5-minute cache (`provider.promptCacheTtl`,
  default `"5m"`) instead of the subscription's 1-hour default, whose writes cost 2x input
  against 1.25x; on real bridge sessions 5m was ~10% cheaper. OMP's cache warmer now works on
  bridge models: a refresh becomes an unsaved fork of the session (`forkSession` +
  `persistSession: false`) with the identical prompt, tools and settings, cut off once the
  usage arrives, instead of a new turn. Rebuilding the session after an abort, a failed turn
  or messages OMP added between turns keeps Claude Code's own records verbatim and converts
  only what follows; regenerating the whole transcript never matched what Claude Code had
  cached, so the next request re-wrote the whole conversation to the cache.
- The bridge configures Claude Code only through documented interfaces. Dropped the
  undocumented `CLAUDE_CODE_ELEGANT_MEADOW` flag, set `ENABLE_CLAUDEAI_MCP_SERVERS` to its
  documented value `false`, and added a test that fails if the child environment gains a
  variable not on the checked list. `AGENTS.md` records the compliance rules every change
  must meet, and the README's terms checklist now covers training on outputs and
  supervising computer-use actions.
- OMP tool schemas reach Claude exactly as OMP declares them. The old JSON Schema → Zod
  rebuild flattened nested objects, unions, `const` and `$ref`, so Claude saw e.g. the todo
  tool's `list` entries as "some object" with no field names. Each property now carries its
  original JSON Schema as Zod metadata, and argument validation is left to OMP, so a call
  the MCP layer would have rejected can no longer leave a tool call without its result.
- Messages sent while Claude runs a tool (e.g. waiting on a background job) now reach
  Claude mid-turn, as with native OMP models. The prompt is a long-lived input stream and
  the message is written to Claude Code (`priority: "next"`) before the tool result, so
  Claude answers it at that tool boundary while the job keeps running. Previously the
  bridge held such messages until the whole turn ended. Ported from pi-claude-bridge.
- OMP's personality is delivered as Claude Code's output style (from a bridge-owned local
  plugin), replacing the preset's terminal-tone section instead of being appended after it.
  `provider.personaAs: "append"` restores appending.
- Models with 1M included on every plan (Fable 5 / 5.1 / 5.2, Opus 5.5 / 5 / 4.8 / 4.7,
  Sonnet 5.5 / 5, Haiku 5.5) get a single picker entry, and so does any new model OMP's
  catalog lists at 1M, without waiting for a bridge update (`provider.forceTwoHundredK`
  pins one that Claude Code rejects at 1M). The 1M / 200K pair stays only where the
  window is a plan difference (Opus 4.6, Sonnet 4.6).

### Compliance and billing
- Forward the user's AGENTS.md / context text verbatim. 0.8 rewrote "omp" to
  "environment" and `~/.omp` to `~/.claude`, which hid the harness and broke paths.
- Identify the bridge through `CLAUDE_AGENT_SDK_CLIENT_APP`; drop a parent Claude
  Code session's markers so the SDK's own attribution is used.
- `provider.billing` (`inherit` default / `subscription` / `apiKey`). The default
  leaves Claude Code's auth untouched, as Anthropic's terms require of products that
  run it, and warns once when an API key, gateway URL or cloud switch would bill
  something other than the Claude login; `subscription` strips those as an opt-in.
- AskClaude UI no longer uses "Claude Code" as a feature name or badge ("Ask Claude").
- README: a "using it within the terms in OMP" checklist, including not logging in
  to OMP's built-in Anthropic provider with a Claude subscription.
- Extra Usage guard: a request billed to Extra Usage is reported and the turn is
  stopped unless `provider.allowExtraUsage` is set. Extra Usage / login errors get
  actionable messages.
- Stop setting `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` on OMP's own process.

### Security
- `provider` settings are global-only: a cloned repo's `.omp/claude-bridge.json`
  could set `pathToClaudeCodeExecutable` and have it executed.
- A project config can only narrow AskClaude, never enable full mode.
- Load only user-level Claude Code settings (a repo's `.claude/settings*.json`
  hooks ran without a prompt); user hooks and output style are off by default.
- Provider turns use `dontAsk` with an allow rule for OMP's MCP tools instead of
  `bypassPermissions`.
- AskClaude `read` / `none` modes are allowlists without permission bypass; the old
  blocklist let `PowerShell` and `Monitor` run in "read-only" mode on Windows.

### Fixed
- Works with OMP 18 and current Claude Code: Agent SDK 0.2 → 0.3.308 (the API
  rejects old clients), removed `keyHint` import.
- Skills never reached Claude on OMP 18 (new `<skills>` format); personality,
  `APPEND_SYSTEM.md` and the full project context were never forwarded at all.
- Newest models (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.1, Opus 5) were missing:
  the picker now follows OMP's catalog with a measured 1M table.
- Registered context window now leaves Claude Code's blocking margin (977K / 177K),
  so OMP compacts before "Prompt is too long".
- Rate-limit warnings never fired (utilization is a fraction) and showed 1970 reset
  times (`resetsAt` is seconds).
- One global session mirror was shared by every OMP session; subagents and side
  requests now get their own, and side-request mirrors are deleted afterwards.
- Mirrors use a stable id per OMP session, so restarts stop leaving session files.
- Compaction, titles and recaps run through an isolated one-shot path; the
  `session_before_compact` takeover (and its handler-timeout races) is gone.
- OMP 18 `developer` messages were dropped from history and broke prompts.
- Thinking `off` now disables thinking; effort is clamped to each model's levels.
- Claude Code error results, and rate limits arriving after a tool call, were
  swallowed; they now end the turn as errors (parked across tool execution).
- The injected bash `timeout: 120` busted the prompt cache on rebuilds.
- AskClaude resumed a stale provider session; it now syncs current history into its
  own mirror and forks it. Uses OMP's cwd instead of `process.cwd()`.
- Session-shutdown closes parked Claude Code processes.
- Windows path shortening in AskClaude progress.

## [0.8.1] - 2026-07-07

### Fixed
- Spurious "Claude rate limit warning" toasts at trivial utilization. The Claude
  Agent SDK emits `allowed_warning` rate-limit events even at ~1% of the
  `seven_day` (weekly) limit; these are now surfaced only at ≥80% utilization.
  Hard-limit (`rejected`) notifications and the debug log are unchanged.

## [0.8.0] - 2026-07-07

### Added
- On-demand context-window variants in the `/model` picker: each model is now
  registered once per window it supports (1M and/or 200K) as a distinct,
  clearly-labeled entry (e.g. `Opus 4.8 (1M)` and `Opus 4.8 (200K)`). Switching
  a model's context window is a picker selection instead of a config edit plus
  reload.
- Suffixed model ids (`<model>-1m` / `<model>-200k`) that force a specific
  window regardless of the global default — usable from `modelRoles` and
  AskClaude short names. The unsuffixed id remains the config default, so
  existing `config.yml` roles keep working.

### Changed
- `provider.contextWindow` now sets the **default** window (which window the
  unsuffixed model id maps to) instead of hiding models that don't match it.
  Both windows stay pickable wherever a runtime exists.
- Each variant reports its true `contextWindow`, keeping the status bar and
  auto-compaction accurate for the selected window.

## [0.7.0] - 2026-07-06

First public release of the Oh My Pi port.

### Added
- `provider.contextWindow` setting with three modes:
  - `"auto"` (default) — per-model context policy based on measured SDK behavior.
  - `"1m"` — force the 1M context window; only 1M-capable models are registered.
  - `"200k"` — force the 200K context window; only 200K-capable models are registered.
- Models without a runtime for the selected forced window are hidden from the
  model picker instead of being misreported.
- `thinkingLevelMap` fallback so Sonnet 5 / Sonnet 4.6 expose `xhigh` (mapped to `max`).

### Changed
- Ported from Pi (`@earendil-works/*`) to Oh My Pi (`@oh-my-pi/*`): extension
  manifest (`omp.extensions`), provider registration, message conversion, and
  config directory resolution (`~/.omp/agent/claude-bridge.json`).
- Corrected the `claude-fable-5` context policy: the bare `claude-fable-5`
  runtime serves 200K (verified), while `claude-fable-5[1m]` serves 1M. In
  `"auto"` mode Fable 5 now registers at 200K.

### Credits
- Original `pi-claude-bridge` by [Eli Dickinson](https://github.com/elidickinson).
- Oh My Pi port and context-window controls by [Jonathan Borgwing](https://github.com/DevVig).
