# 001: Non-blocking agent questions and a Questions inbox (darkpi fork)

Status: approved by Darkpi, 2026-12-02.
Branch: commits on the `darkpi` bookmark of `peter50216/t3code`. Fork only, no upstream PR (D-04).

## 1. Problem

Darkpi tells an agent to keep working on its own. The agent asks questions in its prose and keeps working on other parts of the task. The questions are independent of that other work: the agent does not build on a guessed answer. After many more steps, the last message says only "N questions still wait for you". Darkpi must then scroll up or ask the agent to repeat them. With several agents in parallel, Darkpi cannot see in one place which questions wait for an answer.

Goal: an agent of any provider can post a question that does not block it. Darkpi sees all open questions of all threads in one view, answers each one with the existing question card, and the answer reaches the asking agent at once.

## 2. Decisions settled with Darkpi

- **D-01** Build it natively in the T3 fork, not as an outside CLI or service. Reason: the Antigravity sandbox cannot run the `t3` CLI or write under `~/.local/state` (probe P-02). T3 MCP tools reach every provider through the sandbox.
- **D-02** Deliver an answer as a steer into the running turn when the provider supports active steering. Else queue it as the next turn. If the thread is idle, the answer starts a new turn. Reason: this is the existing behavior for message-mode questions (P-04), and Darkpi wants answers to arrive at once.
- **D-03** Discussion about a question happens in an inbox thread. The inbox agent reads the source thread, can ask the worker on Darkpi's behalf, and answers the question when Darkpi decides.
- **D-04** Keep the feature in the darkpi fork. Do not write it for upstream review.
- **D-05** Version 1 is web only (desktop browser and phone browser). The React Native app is out of scope.
- **D-06** An open question stays until Darkpi answers or dismisses it. The asking agent can amend it (add detail, correct text or options) and can withdraw it. No automatic expiry.
- **D-07** A new question sends a desktop or browser notification and updates a count badge on a sidebar "Questions" entry. The asking thread keeps its normal status (for example running). It is not shown as "Awaiting Input", because the question does not block it.
- **D-08** The inbox has no state of its own. All question state lives on the source threads. Each discussion message carries the question id, the source thread id and the question text, so a fresh inbox thread can take over at any time. This answers Darkpi's concern that the inbox context grows without limit.

## 3. Probe evidence

- **P-01** `T3CODE_THREAD_ID` is set for a Claude agent and for an Antigravity agent (env read by both on 2026-12-02).
- **P-02** In the Antigravity sandbox, `/home/peter/.local/bin/t3` fails with `exec: .../t3: not found`, and `~/.local/state` is not visible. The same paths exist for a Claude agent. T3 MCP tools (`t3_thread_send`, `t3_pending_request`, `t3_queue`) work from the Antigravity sandbox. Codex sandbox behavior was not tested.
- **P-03** Message-mode questions already exist. `OrchestrationV2RuntimeRequest.responseCapability` can be `{ type: "message" }` (`packages/contracts/src/orchestrationV2.ts:1418-1442`). Codex creates them for native async questions (`CodexAdapterV2.ts:6222-6250`, artifacts at about 5195-5250). Restart recovery converts orphaned live questions to message mode (`ProviderRuntimeRecoveryService.ts:300-320`).
- **P-04** Answer delivery for message mode: `dispatchRuntimeRequestRespond` in `apps/server/src/orchestration-v2/Orchestrator.ts:11900-11945` builds the reply text and dispatches `message.dispatch` with `steer_active` if a run is active and `supportsActiveSteering` is true, else `queue_after_active`. A queued message with no active run starts at once (`Orchestrator.ts:8062-8086`, from exploration). A cancelled answer (dismiss) sends no message.
- **P-05** Steering support: Claude, Codex, Cursor, Kiro, Grok, OpenCode, Pi and Muse set `supportsActiveSteering: true`. Antigravity sets it for agy 1.5.0 and later (`apps/server/src/provider/acp/AntigravityAcpSupport.ts:78-85`). Others fall back to the queue.
- **P-06** `t3_pending_request` can list, read and respond to pending `user_input` requests of another thread (`apps/server/src/mcp/toolkits/thread/handlers.ts:248-285`). The inbox agent needs no new tool to answer.
- **P-07** An MCP tool knows its caller thread through the MCP session scope (`McpSessionRegistry.ts:121-160`, `scope.thread.threadId`), not through the env var. `McpToolAccess.actsAsCaller` requires a live caller run.
- **P-08** Card precedent for an MCP tool that records a turn item on the caller's run: `link_request.record` (`Orchestrator.ts:720`, `dispatchLinkRequestRecord` at 11345), created from `apps/server/src/peer/PeerLinkRequests.ts`.
- **P-09** UI precedents: the question card `apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx` (options, custom answer, preview, dismiss); answer logic in `packages/client-runtime/src/state/pendingUserInput.ts`; a cross-environment live list in `packages/client-runtime/src/state/server.ts` (`workflowsLiveAcross`, about 1492-1500); a top-level page `apps/web/src/routes/_chat.workflows.tsx`; the sidebar footer icons in `apps/web/src/components/sidebar/SidebarChrome.tsx:228-317`; notifications in `apps/web/src/components/ThreadNotificationCoordinator.tsx`.
- **P-10** The thread shell holds only one pending runtime request summary (`orchestrationV2.ts:2393-2401`, built in `ProjectionStore.ts:1827-1837`). The Questions view cannot use it to list several questions per thread.
- **P-11** Persistence: runtime requests are in `orchestration_v2_projection_runtime_requests` with an index on `(thread_id, status)` (`persistence/Migrations/055_OrchestrationV2.ts:178-191`). Version 1 needs no new table (D-11). The index does not help a query across threads by status alone.
- **P-12** Today every pending request, message mode included, becomes the thread shell's `pendingRuntimeRequest` (`ProjectionStore.ts:1900-1908`). The client then sets `hasPendingUserInput` with the comment "Async questions count too, so a thread with any open question leaves Working" (`packages/client-runtime/src/state/models.ts:338-339`). That drives the "Awaiting Input" pill (`Sidebar.logic.ts:968-970`), removes the thread from Working (`threadInbox.ts:17-18`), bubbles to the parent (`threadShell.ts:46-56`), and fires the input notification (`ThreadNotificationCoordinator.tsx:269-277`). Upstream does this on purpose for Codex async questions. D-07 needs an exception (D-12).
- **P-13** Any pending runtime request blocks manual and usage-limit continuation and automatic settle (`Orchestrator.ts:7371`, `7398`; `ProjectionStore.ts:5107-5110`, `8980-8983`; from review, `7371`/`7398` confirmed).
- **P-14** Cross-thread writes check `assertTargetWithinLimits` (`apps/server/src/mcp/threadAccess.ts:176-190`): the target thread's runtime mode and interaction mode must not be above the caller's. This applies to `t3_pending_request respond` and to `t3_thread_send`.
- **P-15** `McpToolAccess.actsAsCaller` needs a `McpSchema.EnabledWhen` (`hiddenFromOutsideClients`), else the server dies at start (`McpToolAccess.ts:459-465`, from review). Antigravity auto-approves only the tools in `T3_MCP_TOOLS` (`AntigravityAcpSupport.ts:189-227`, from review).
- **P-16** Answer and record details from review: a run root node must not carry the question, because the respond path completes that node (`Orchestrator.ts:11843-11862`). `nativeRequestRef` and `providerTurnId` can be null (`orchestrationV2.ts:1421-1422`). Archive does not resolve pending requests (`Orchestrator.ts:5760-5858`). `DelegatedTaskQuestionReactor.ts:177-219` wakes a parent for a child's message-mode question.

## 4. Scope

In scope:

1. A T3 MCP tool `t3_question` for agents: ask, amend, withdraw, and list own open questions.
2. Server commands that record, amend and withdraw a message-mode question on the caller's thread.
3. A server query and WebSocket subscription for open questions across all threads of an environment, and an open-question count per thread.
4. A web Questions page, a sidebar entry with a count badge, a command palette entry, a notification, and a small marker on thread rows.
5. A "Discuss" action that sends the question to the current inbox thread, and the inbox procedure.

## 5. Contract

### 5.1 MCP tool `t3_question`

One tool with an `action` field, like `t3_pending_request`. One tool costs fewer context bytes than three.

Input:

| Field | Actions | Meaning |
| --- | --- | --- |
| `action` | all | `ask`, `amend`, `withdraw`, `list` |
| `questions` | ask, amend | 1 to 4 questions, same shape as `OrchestrationV2UserInputQuestion` (`header`, `question`, `options[{label, description, preview?}]`, `multiSelect?`). `allowCustomAnswer` is always true. |
| `requestId` | amend, withdraw | The id that `ask` returned. |
| `note` | amend, withdraw | Short text shown on the card ("Corrected option B", "Found the answer in the plan"). |
| `clientRequestId` | ask | Retry key. The same key returns the same request. |

Rules:

- The tool uses `McpToolAccess.actsAsCaller`. The question goes on the caller's thread and current run (P-07, P-08).
- `ask` returns `{ requestId, status: "pending" }` at once and does not wait.
- `amend` replaces the questions of an open request, increments a `revision` and keeps the request id. An amend of an answered or withdrawn request fails with a clear message.
- `withdraw` resolves the request as cancelled with the note. No message goes to the thread.
- `list` returns the caller thread's open questions with id, revision and headers.
- A native Claude subagent call records the question on the parent thread (the scope thread).
- The tool description tells the agent: use `t3_question` for a question that does not stop your other work; use the blocking question tool (AskUserQuestion) only when you cannot continue; after `ask`, do not repeat the question in your prose and do not list open questions in your final message.

### 5.2 Domain commands

Add internal commands to `OrchestrationV2InternalCommand` (`packages/contracts/src/orchestrationV2.ts`):

- `user_input.record`: creates a `user_input_request` node with status `waiting`, a runtime request with `kind: "user_input"`, `status: "pending"`, `responseCapability: { type: "message" }`, `origin: "t3_question"`, and a `user_input_request` turn item with `responseMode: "message"`. Copy the artifact shape from the Codex async path (P-03). Validate the run like `link_request.record` (P-08): a new question needs an active run. The node is a new child node with `parentNodeId: run.rootNodeId` and `countsForRun: false`. Never put the question on the run root node (P-16). Set `nativeRequestRef` and `providerTurnId` to null.
- `user_input.amend`: updates the turn item questions and sets `revision` and `amendNote`. It is valid only while the request is pending. It does not need an active run.
- `user_input.withdraw`: resolves the request as cancelled with `withdrawNote`. Reuse the dismiss path (`dispatchThreadUserInputDismiss`, `Orchestrator.ts:12043-12080`) so no message is sent.

New optional fields, so old rows still decode:

- On `OrchestrationV2RuntimeRequest`: `origin: "t3_question"`. The shell, continuation and reactor rules below read this field, so they do not need the turn item.
- On the `user_input_request` turn item: `origin`, `revision`, `amendNote`, `withdrawNote`.

Non-blocking rules (D-12). A pending request with `origin: "t3_question"`:

- is not a candidate for the thread shell `pendingRuntimeRequest` (`ProjectionStore.ts:1900-1908`), so the thread keeps its status, stays in Working, does not bubble "Awaiting Input" to a parent, and does not fire the input notification (P-12);
- does not block manual or usage-limit continuation or automatic settle (P-13);
- does not wake a delegating parent in `DelegatedTaskQuestionReactor` (P-16). The Questions page shows it instead.

Other message-mode requests (Codex async questions, questions converted by restart recovery) keep today's behavior.

The answer path does not change: Darkpi or the inbox agent sends `runtime-request.respond`, and P-04 delivers it (D-02). Two additions:

- `runtime-request.respond` takes an optional `expectedRevision`. If the request has a different `revision`, the command fails with "the question was updated". The Questions page and the composer card send it.
- A request on an archived thread cannot be answered. The respond path fails with a clear message.

### 5.3 Open-question read model

- `QuestionsService` in `apps/server/src/questions/` reads pending `user_input` requests with `responseCapability.type === "message"` across non-archived threads. It joins the turn item (questions, revision) and the thread (title, project, provider, model). It includes Codex native async questions, because they have the same shape.
- A WebSocket RPC `questionsSubscribe` streams the list. Copy `scheduledTasksSubscribe` (a change signal, then a new `list()`). Signal on `runtime-request.updated` and `turn-item.updated` events of `user_input` kind, and on thread archive, unarchive, delete and title change.
- Open questions of an archived thread leave the list. They stay pending, so unarchive brings them back.
- Authorization: read scope for the subscription, operate scope for answers (`apps/server/src/auth/RpcAuthorization.ts`). Answers use the existing `runtime-request.respond` command.
- Add an optional `openQuestionCount` to the thread shell, like `pendingGuestMessageCount`. It counts pending requests with `origin: "t3_question"`.
- The source thread also shows its own open questions in the composer card, as Codex async questions do today. An answer in either place resolves the same request.

### 5.4 Web

- Route `apps/web/src/routes/_chat.questions.tsx`, listed in `isSidebarUtilityPage` (`components/sidebar/mainAppLocation.ts`).
- `QuestionsView` lists open questions of all connected environments, oldest first, grouped by thread. Each group shows the project, the thread title (a link to the thread), the provider and model, and the age.
- Each question uses the existing card. Extract the card body of `ComposerPendingUserInputPanel.tsx` into a component that both the composer and `QuestionsView` use. Keep the composer behavior the same.
- If `revision` changes while Darkpi has a draft, show an "updated" marker and the amend note. Keep the draft only for options whose label still exists.
- Each card has three actions: Submit, Dismiss, Discuss.
- Sidebar: a Questions icon in `SidebarUtilityMenu` (`SidebarChrome.tsx`) with the total open count. Thread rows with `openQuestionCount > 0` show a small question marker and keep their status pill.
- Command palette: an "Open questions" entry.
- Notifications: a watcher on the questions stream sends one notification per new request id, with the thread title and the first header. It respects the existing notification settings.

### 5.5 Inbox and Discuss

- The inbox is an ordinary Claude thread. The client stores the current inbox thread id per environment in client settings.
- Discuss sends one message to the current inbox thread. If no inbox thread exists, or it is archived, the client creates one in the source thread's project with the default model. The message has a fixed template: question id, revision, source thread id and link, the question text and options, and Darkpi's optional first remark.
- The template tells the inbox agent the procedure:
  1. Read the source thread with `t3_thread_read` for context.
  2. If Darkpi asks for it, ask the worker with `t3_thread_send`. Mark the message as a question from the inbox.
  3. Answer with `t3_pending_request` `respond` only after Darkpi states the answer in this thread. Never pick an answer for Darkpi.
- Rotation (D-08, D-14): one inbox thread per local day, plus a "New inbox" action on the Questions page.
- Permission limit (P-14, D-13): the inbox runs in `auto`. It can answer or message a worker only if the worker's runtime mode and interaction mode are not above `auto`/default. If a call fails with this limit, the inbox tells Darkpi to submit the agreed answer on the Questions page.

## 6. Rejected alternatives

| Alternative | Why rejected |
| --- | --- |
| `q` CLI plus a JSON store under `~/.local/state`, plus a resident inbox agent | Antigravity sandbox blocks it (P-02). A resident agent spends quota on every new question. |
| `tk` tickets outside the repo as the store | Same sandbox problem. No fields for options, revision or delivery state. |
| An inbox agent that scans transcripts for questions | Depends on prose format, misses questions, costs a model call per scan. Kept only as a non-goal idea for old threads. |
| Reuse Workflows questions (`WorkflowQuestion`) | They belong to workflow runs, not to provider threads, and have their own answer path. Joining the two lists is a non-goal. |
| Antigravity `/swarm` board | No outside API to read or answer the board. It ignores jj workspaces. Removing a worker deletes its workspace. |
| One question per thread in the thread shell | P-10: the shell holds one request. Darkpi needs every question listed. |

## 7. Testing

Seams (D-09, proposed):

| Behavior | Seam | Oracle |
| --- | --- | --- |
| record, amend, withdraw | Orchestrator command tests with `SqlitePersistence.layerMemory`, next to the existing runtime-request respond tests | Emitted events and projection rows equal the expected node, request and turn item. Amend of a resolved request fails. Withdraw sends no `message.dispatch`. |
| Non-blocking rules (D-12) | Orchestrator and projection tests | A `t3_question` request does not set the shell `pendingRuntimeRequest`, does not block continuation or settle, and does not wake a delegating parent. A Codex async request still does all three. `expectedRevision` mismatch fails. An archived thread rejects an answer. |
| Answer delivery | Same seam, one test per dispatch mode | Active steering run: `steer_active` with the run id. No steering support: `queue_after_active`. Idle thread: a new turn starts. |
| MCP tool | `apps/server/src/mcp/toolkits/<toolkit>/handlers.test.ts` | Caller scope thread gets the question. A subagent call lands on the parent thread. Retry with the same `clientRequestId` returns the same id. |
| Read model | `QuestionsService` test | Lists message-mode pending questions across threads, excludes live (blocking) requests, archived threads and resolved requests. Stream emits after record, amend and respond. |
| Context budget | `apps/server/src/provider/AgentContextBudget.test.ts` | `agentContextBudget.json` updated to the new exact byte count. |
| Web list and card | `*.logic.ts` unit tests plus one `QuestionsView.browser.test.tsx` | Grouping and sort order. Submit calls `runtime-request.respond` with the answers. The revision marker appears and drops removed options from the draft. |
| i18n | `node scripts/i18n-check.ts` | Passes with zh-TW filled. |

Manual acceptance (Darkpi, D-10): a Claude worker and a Gemini worker each ask two questions while they work. Darkpi answers from the Questions page on the phone browser. Both workers receive the answers in the running turn.

## 8. Implementation chunking

Run C1 first. C2 and C3 can run in parallel after C1. C4 needs C3. C5 needs C4.

- **C1 Domain commands.** Edit `packages/contracts/src/orchestrationV2.ts` (commands, `origin` on the runtime request, optional turn item fields, `expectedRevision` on `runtime-request.respond`, and the `openQuestionCount` shell field that C3 fills). Edit `apps/server/src/orchestration-v2/Orchestrator.ts` (three dispatch handlers, the `expectedRevision` and archived checks, the continuation exception of D-12), `ProjectionStore.ts` (the settle exception of D-12) and `DelegatedTaskQuestionReactor.ts` (skip `origin: "t3_question"`). Expose the three commands through `ThreadManagementService.ts` so that C2 does not edit it. Read first: `dispatchLinkRequestRecord`, `dispatchRuntimeRequestRespond`, `dispatchThreadUserInputDismiss`, the Codex async artifacts. Do not change answer delivery. Add the C1 tests of section 7.
- **C2 MCP tool.** Add `t3_question` to a toolkit (`apps/server/src/mcp/toolkits/thread/` or a new `question/` toolkit) with `McpSchema.EnabledWhen` `hiddenFromOutsideClients` (P-15). Register it in `McpHttpServer.ts` `layerTools`. Add it to `T3_MCP_TOOLS` in `AntigravityAcpSupport.ts`. Update `agentContextBudget.json`, `packages/shared/src/t3McpToolPresentation.ts` and `packages/client-runtime/src/t3ToolSummary.ts`, and add `evals/mcp-tool-use/cases/question.ndjson`. Use `msg()` for new strings, but do not regenerate catalogs: C4 does that once. Precedent: commit f9994c7a23ac (`t3_usage_limits_read`). Do not add it to the Claude read-only allowlist: it writes.
- **C3 Read model.** Add `apps/server/src/questions/QuestionsService.ts`, wire it in `orchestration-v2/runtimeLayer.ts`, add `questionsSubscribe` to contracts `rpc.ts`, `ws.ts` and `RpcAuthorization.ts`. In `ProjectionStore.ts` shell build, fill `openQuestionCount` and apply the `pendingRuntimeRequest` exception of D-12. Map the field in `packages/client-runtime/src/state/models.ts`. Precedent: scheduled tasks subscription. C3 and C1 both edit `ProjectionStore.ts`, so C3 starts after C1 lands (not a same-wave edit).
- **C4 Web view.** Client-runtime subscription atoms (`state/server.ts`, `rpc/client.ts`), the extracted card component with `expectedRevision`, `_chat.questions.tsx`, `QuestionsView`, sidebar icon and badge, thread row marker, command palette entry, notification watcher. Generate all i18n catalogs once, including the C2 strings: run `vp run i18n:generate` in `apps/web`, then `bun regen.ts` in `~/projects/t3code-zh-tw`.
- **C5 Inbox.** Discuss action, inbox thread id setting, inbox creation and rotation, the discussion message template.

After all chunks: build a `+darkpi.N` runtime and switch it live per `docs/operations/darkpi-fork.md` §3, with the pre-restart thread check and Darkpi's timing.

## 9. Agent guidance outside this repo

The tool description is the main guidance for every provider. Also add one rule to Darkpi's shared instructions (`~/.claude/CLAUDE.md` "Questions for the user" and the dark-skills material that Codex and Antigravity read): "If a question does not stop your other work, post it with `t3_question` and do not repeat it in prose." This is a separate change after the runtime switch.

## 10. Non-goals

- The React Native mobile app (D-05).
- Automatic expiry of questions (D-06).
- Merging Workflows questions into the Questions page.
- Stuck-agent detection and a scheduled patrol.
- Agent-to-agent messages or a shared board beyond the Discuss action.
- A transcript scanner that extracts questions from old threads.
- Changes to the blocking AskUserQuestion flow.
- An upstream PR (D-04).
- A new SQLite table or migration (D-11).

## 11. Decisions settled after review (2026-12-02)

- **D-09** Test seams as in section 7.
- **D-10** Manual acceptance as in section 7.
- **D-11** No new table: the read model queries the existing runtime requests table. If the query is slow, add an index in a later change.
- **D-12** Only `origin: "t3_question"` requests get the non-blocking exceptions of section 5.2. Codex async questions and restart-recovered questions keep upstream behavior, because a restart-recovered question belongs to a thread that really stopped.
- **D-13** The inbox thread runs in `auto` runtime mode and the default interaction mode. If a worker is above that limit (P-14), the inbox tells Darkpi to submit the agreed answer on the Questions page. The inbox never holds `full-access`.
- **D-14** One inbox thread per local day. The first Discuss of a day creates a new inbox thread; later Discuss actions that day reuse it. The Questions page also has a "New inbox" action. This replaces the item-count threshold in section 5.5.

Implementer choice:

- **U-02** Where `t3_question` lives: the `thread` toolkit (next to `t3_pending_request`) or a new `question` toolkit.

## 12. Review log

- 2026-12-02, Gemini 4 Neon (Antigravity), independent review against source. Blockers: message-mode requests mark the thread as waiting (now D-12); the inbox permission limit (now P-14, U-03). Should-fix: `expectedRevision`, archive handling, continuation and settle exceptions, `EnabledWhen` and `T3_MCP_TOOLS`, a child node for the question, the delegated-task reactor. All folded into sections 5 and 8. Claude re-checked P-12, P-13 and P-14 in source.
