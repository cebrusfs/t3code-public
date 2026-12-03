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

| Field             | Actions         | Meaning                                                                                                                                                                                                                                                       |
| ----------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`          | all             | `ask`, `amend`, `withdraw`, `list`                                                                                                                                                                                                                            |
| `questions`       | ask, amend      | ask: 1 to 4 questions, same shape as `OrchestrationV2UserInputQuestion` (`header`, `question`, `options[{label, description, preview?}]`, `multiSelect?`, `explanation?`, `images?`). amend: exactly one question (D-15). `allowCustomAnswer` is always true. |
| `requestId`       | amend, withdraw | One id that `ask` returned.                                                                                                                                                                                                                                   |
| `note`            | amend, withdraw | Short text shown on the card ("Corrected option B", "Found the answer in the plan").                                                                                                                                                                          |
| `clientRequestId` | ask             | Retry key. The same key returns the same requests.                                                                                                                                                                                                            |

Rules:

- The tool uses `McpToolAccess.actsAsCaller`. The question goes on the caller's thread and current run (P-07, P-08).
- `ask` records one request per question (D-15), in question order, and does not wait. It returns `{ requests: [{ requestId, header, status }] }` in question order. `status` is `pending`, or `closed` for a retry of a request that is no longer open.
- The command id of each question comes from the MCP request namespace, the thread, `clientRequestId` and the question position. A retry with the same `clientRequestId` returns the same request ids and records only the questions that are missing.
- If a record fails after other questions of the same ask were recorded, the failure message names the recorded questions with their request ids and the questions that were not recorded.
- `amend` replaces the one question of an open request, increments a `revision` and keeps the request id. An amend with more than one question fails and tells the agent to pass one. An amend of an answered or withdrawn request fails with a clear message.
- `withdraw` resolves the request as cancelled with the note. No message goes to the thread. A dismissal by the user sends a notice (D-24).
- `explanation` and `images` (D-21) are optional on each question of `ask` and `amend`. `explanation` is Markdown, at most 8000 characters. `images` holds at most 6 paths. Before it records or changes anything, the server checks each path: it is absolute, it has an image extension (png, jpg, jpeg, gif, webp, avif, svg), and it names a regular file that exists. A failed check returns `invalid_request` with the question, the path and the fix, and records nothing. An amend that omits `explanation` or `images` keeps the stored value; `explanation: ""` or `images: []` clears it; a new value replaces it. Only the images that the amend sends are checked. The retry check of D-15 still compares only `header` and `question`.
- `list` returns the caller thread's open requests with id, revision and headers. A request from before D-15 can have several headers.
- A native Claude subagent call records the question on the parent thread (the scope thread).
- The tool description tells the agent: use `t3_question` for a question that does not stop your other work; use the blocking question tool (AskUserQuestion) only when you cannot continue; each question becomes its own card, and the user can answer them in any order; amend and withdraw take one requestId; after `ask`, do not repeat the question in your prose and do not list open questions in your final message; keep `question` to one or two sentences, write a longer Markdown `explanation` when you can, and attach `images` whenever they help to answer (D-21); answers arrive as `<question_answer request_id=…>` blocks and dismissals as `<question_dismissed>` (D-23, D-24).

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

Delivery format for `origin: "t3_question"` (D-23, D-24). Other message-mode requests keep the text `question\nanswer`.

- Answer (`async-answer:<requestId>`): one block per question, separated by a blank line (an old request can hold several questions):

  ```
  <question_answer request_id="…" header="…" attachments="N">
  <question>
  question text
  </question>
  <answer kind="option">Red</answer>
  </question_answer>
  ```

  `attachments="N"` appears only when the answer has attachments; the attachments go with the message as before. `kind` follows these rules, in order: no text and attachments: `attachment` (empty body); an empty multi-select list: `none` (empty body); text that matches no option, or a list with an entry that matches no option: `text` (a list gives one entry per line); one text that equals an option label or value: `option`; a list of options: `options` (one per line). Text is trimmed. Attribute values escape `& < > "`, bodies escape `& < >`, so an answer with `</answer>` cannot end the block.

- Dismissal (`async-dismiss:<requestId>`): only when the user presses Dismiss, which dispatches `thread.user-input.dismiss`. A withdraw and a `runtime-request.respond` cancel from a settle or cleanup path send nothing; the cleanup of a finished subagent's questions uses that cancel under the child lock only, because its caller holds the parent lock. A dismiss on a subagent child takes the parent lock first, like an answer. The dismissal itself always succeeds. Delivery (D-25):
  - Steer: if the thread has a run that can take a steer, the notice steers into it. The plan is kept only if it is a plain steer: only `provider-turn.steer` effects and no new run or attempt (a selection change or other cause can turn a steer into a restart or a queued run).
  - Steer failure: if the steer effect fails for any reason (the turn ended, the provider declined it, other errors), `EffectWorker` dispatches the internal command `user_input.dismissal-notice.defer` instead of a follow-up turn. An unread `async-dismiss:` steer of an ended run (`requeueUnreadSteers`) is deferred the same way. The defer closes the steer row (status `cancelled`) and sets the notice to pending.
  - Pending: otherwise (an idle thread, a run that is stopping or runs `/compact` or a sign-out, a provider without steering, a disabled provider, a refused steer) the notice never starts or queues a turn of its own. The resolved question card gets `dismissalNotice: { status: "pending" }` in the same update; it is event-sourced and survives a restart.
  - Next turn: `ProviderTurnStartService` reads the pending notices when a turn starts and adds them, in dismissal order (`completedAt`, then ordinal), to the inline context of that turn, the same path as the restart notes: the provider gets `notices + "User message:" + text` with `inlineContextLength`, and the visible message keeps its text. Only a plain prompted turn carries them (allow-list): not a slash command, not a manual resume, not a restart continuation (Codex sends no input), not a buffered provider wake (`createdBy: "agent"`, `creationSource: "provider"`; Claude, Pi, Muse, ACP and OpenCode drain it without a prompt). Those turns leave the notices pending.
  - Delivered: the notices are marked `delivered` with the run id before the provider gets the turn, as inline handoffs are, so a run that ends at once cannot let the next turn carry them again. A prompt the provider refused before reading it, a terminal with `promptDropped`, and a turn that a restart cuts set them back to pending. A cut turn counts only when the session says that it did not keep the request (`nativeTurnKept` is `false` or fails; today only Cursor answers). A session that kept the cut turn, or cannot say (Codex, Claude), already read the notice there, so it stays delivered. After the provider takes the turn, the timeline gets one `async-dismiss:` user message in that run, so each notice shows once.
  - Replay: every context handoff that replays earlier runs of the thread shows the `async-dismiss:<requestId>` row of an inline notice only when that notice is `delivered` with the run id of the row. This covers the retry handoff of a run the provider did not read (`delta_since_target_last_seen`), the recovery handoff of a fresh native session (`full_thread_summary`), and the handoffs that the Orchestrator builds from `readHandoffItems` (provider switch, a steer that restarts on another provider, merge-back, side chat context), and the history a fork carries from its source threads (`readOwnHistoryItems`, with the source thread's notice states). So a cut turn's row stays out while its notice waits, and also after the notice was dropped or went with another turn without moving the row. One predicate does it (`replaysDismissalNoticeRow` in `t3QuestionMessages.ts`). A steered notice has no `dismissalNotice` and stays in every replay.
  - Archive marks waiting notices `dropped`, also in the side chats that the archive takes with it. A failed read or record logs a warning and never fails the turn.

  The notice text:

  ```
  <question_dismissed request_id="…" header="…">
  The user dismissed this question without an answer. Use your own judgment and do not ask it again.
  </question_dismissed>
  ```

- An answer (D-26) steers only into a run that can take a steer. Otherwise it starts a turn, or queues one behind a run that is stopping or runs `/compact` or a sign-out, so the answer is not rejected.
- The web timeline folds an answer into its question card when the answer joins the question's run (steer). An answer that starts a later run, and every dismissal notice, show as a user message. User messages escape raw HTML, so the tags show as text and the answer stays readable. Thread search leaves out `async-answer:` messages as before; a dismissal notice is an ordinary message there.

### 5.3 Open-question read model

- `QuestionsService` in `apps/server/src/questions/` reads pending `user_input` requests with `responseCapability.type === "message"` across non-archived threads. It joins the turn item (questions, revision) and the thread (title, project, provider, model). It includes Codex native async questions, because they have the same shape.
- A WebSocket RPC `questionsSubscribe` streams the list. Copy `scheduledTasksSubscribe` (a change signal, then a new `list()`). Signal on `runtime-request.updated` and `turn-item.updated` events of `user_input` kind, and on thread archive, unarchive, delete and title change.
- Open questions of an archived thread leave the list. They stay pending, so unarchive brings them back.
- Authorization: read scope for the subscription, operate scope for answers (`apps/server/src/auth/RpcAuthorization.ts`). Answers use the existing `runtime-request.respond` command.
- Add an optional `openQuestionCount` to the thread shell, like `pendingGuestMessageCount`. It counts pending requests with `origin: "t3_question"`.
- The source thread does not show its own `t3_question` questions as composer cards (D-16). Its composer shows one line with the open count and a link to the Questions page.

### 5.4 Web

- Route `apps/web/src/routes/_chat.questions.tsx`, listed in `isSidebarUtilityPage` (`components/sidebar/mainAppLocation.ts`).
- `QuestionsView` lists open questions of all connected environments, oldest first, grouped by thread. Each group shows the project, the thread title (a link to the thread), the provider and model, and the age.
- Each question uses the existing card. Extract the card body of `ComposerPendingUserInputPanel.tsx` into a component that both the composer and `QuestionsView` use. Keep the composer behavior the same.
- If `revision` changes while Darkpi has a draft, show an "updated" marker and the amend note. Keep the draft only for options whose label still exists.
- Images and explanation (D-22): the images show as a row of thumbnails directly under the question text, always visible. They use the same component as the images that a tool viewed in the timeline (`ChatMarkdownAssetImage` with `maxHeightRem` 10, in a `data-image-gallery` row that wraps), so a click opens the chat image viewer with all images of the row, and file permissions and fallbacks are the same as in chat. Each thumbnail is at most 10rem high and keeps the shape of the picture. The explanation follows in a fold labeled "Details" (zh-TW 「詳細說明」), closed by default, rendered as chat Markdown. A question without these fields renders as before. The collapsed one-line card header does not change.
- The Questions page passes the source thread's folder (its worktree, or else the project folder) as the Markdown `cwd`, the same value as the thread's chat view, so relative paths in the question and the explanation resolve.
- Each card has three actions: Submit, Dismiss, Discuss.
- Composer of the source thread (D-16): a pending request with `origin: "t3_question"` gets no card above the composer. The composer shows one line, "This thread has N open questions", with an "Open questions" action that opens the Questions page. The line stays visible next to another question card. Codex async questions, restart-recovered questions and blocking questions keep their card. A `t3_question` request does not hold the composer, so it does not block the actions that wait for a card (for example a queued-message edit).
- Sidebar: a Questions icon in `SidebarUtilityMenu` (`SidebarChrome.tsx`) with the total open count. Thread rows with `openQuestionCount > 0` show a small question marker and keep their status pill.
- Command palette: an "Open questions" entry.
- Notifications: a watcher on the questions stream announces each new request id once. New ids that arrive within a short window (500 ms) share one notification: the count, the thread title and the headers. It respects the existing notification settings.

### 5.5 Inbox and Discuss

- The inbox is an ordinary thread. The client finds it by its title, `問題收件匣 YYYY-MM-DD` with an optional ` (n)` suffix, so it needs no stored id.
- Each project has its own inbox of the day (D-18). The inbox of a question is the non-archived inbox thread of today inside the question's project, with the highest suffix (tie: earliest created, then lowest id).
- Discuss sends one message to that inbox. If the project has no inbox today, the client creates one in that project with the default model. If the project is gone or the user cannot operate in its environment, the inbox goes to another open project that the user can operate, of the same environment first, and a toast names that project. The message has a fixed template in Taiwan Traditional Chinese (D-20): question id, revision, source thread id, the question text and options, the explanation (「詳細說明：」), one Markdown image line per image with its absolute path (「附圖：」; `%`, `#`, `?` and line breaks in a path are percent-encoded, so the line resolves to the same file), the amend note, and Darkpi's optional first remark.
- The template tells the inbox agent the procedure:
  1. Read the source thread with `t3_thread_read` for context.
  2. If Darkpi asks for it, ask the worker with `t3_thread_send`. Mark the message as a question from the inbox.
  3. Answer with `t3_pending_request` `respond` only after Darkpi states the answer in this thread. Never pick an answer for Darkpi.
- Rotation (D-08, D-14, D-19): one inbox thread per project per local day. There is no "New inbox" action. To start over, Darkpi archives today's inbox; the next Discuss creates a new one, with the next free suffix among the inboxes that the client still sees. A new inbox starts with the Discuss message itself.
- Fresh context (D-17): a Discuss sent to an existing inbox thread starts the inbox agent in a new provider session (`freshContext`), like /clear. The thread keeps its visible history. If the inbox agent is running, the Discuss waits in the queue as before and starts fresh when its turn comes. A message that Darkpi types in the inbox keeps the context. The first message of a new inbox needs no flag.
- Permission limit (P-14, D-13): the inbox runs in `auto`. It can answer or message a worker only if the worker's runtime mode and interaction mode are not above `auto`/default. If a call fails with this limit, the inbox tells Darkpi to submit the agreed answer on the Questions page.

## 6. Rejected alternatives

| Alternative                                                                   | Why rejected                                                                                                                |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `q` CLI plus a JSON store under `~/.local/state`, plus a resident inbox agent | Antigravity sandbox blocks it (P-02). A resident agent spends quota on every new question.                                  |
| `tk` tickets outside the repo as the store                                    | Same sandbox problem. No fields for options, revision or delivery state.                                                    |
| An inbox agent that scans transcripts for questions                           | Depends on prose format, misses questions, costs a model call per scan. Kept only as a non-goal idea for old threads.       |
| Reuse Workflows questions (`WorkflowQuestion`)                                | They belong to workflow runs, not to provider threads, and have their own answer path. Joining the two lists is a non-goal. |
| Antigravity `/swarm` board                                                    | No outside API to read or answer the board. It ignores jj workspaces. Removing a worker deletes its workspace.              |
| One question per thread in the thread shell                                   | P-10: the shell holds one request. Darkpi needs every question listed.                                                      |

## 7. Testing

Seams (D-09, proposed):

| Behavior                  | Seam                                                                                                                | Oracle                                                                                                                                                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| record, amend, withdraw   | Orchestrator command tests with `SqlitePersistence.layerMemory`, next to the existing runtime-request respond tests | Emitted events and projection rows equal the expected node, request and turn item. Amend of a resolved request fails. Withdraw sends no `message.dispatch`.                                                                                                                |
| Non-blocking rules (D-12) | Orchestrator and projection tests                                                                                   | A `t3_question` request does not set the shell `pendingRuntimeRequest`, does not block continuation or settle, and does not wake a delegating parent. A Codex async request still does all three. `expectedRevision` mismatch fails. An archived thread rejects an answer. |
| Answer delivery           | Same seam, one test per dispatch mode                                                                               | Active steering run: `steer_active` with the run id. No steering support: `queue_after_active`. Idle thread: a new turn starts.                                                                                                                                            |
| MCP tool                  | `apps/server/src/mcp/toolkits/<toolkit>/handlers.test.ts`                                                           | Caller scope thread gets the question. A subagent call lands on the parent thread. Retry with the same `clientRequestId` returns the same id.                                                                                                                              |
| Read model                | `QuestionsService` test                                                                                             | Lists message-mode pending questions across threads, excludes live (blocking) requests, archived threads and resolved requests. Stream emits after record, amend and respond.                                                                                              |
| Context budget            | `apps/server/src/provider/AgentContextBudget.test.ts`                                                               | `agentContextBudget.json` updated to the new exact byte count.                                                                                                                                                                                                             |
| Web list and card         | `*.logic.ts` unit tests plus one `QuestionsView.browser.test.tsx`                                                   | Grouping and sort order. Submit calls `runtime-request.respond` with the answers. The revision marker appears and drops removed options from the draft.                                                                                                                    |
| i18n                      | `node scripts/i18n-check.ts`                                                                                        | Passes with zh-TW filled.                                                                                                                                                                                                                                                  |

Manual acceptance (Darkpi, D-10): a Claude worker and a Gemini worker each ask two questions while they work. Darkpi answers from the Questions page on the phone browser. Both workers receive the answers in the running turn.

## 8. Implementation chunking

Run C1 first. C2 and C3 can run in parallel after C1. C4 needs C3. C5 needs C4.

- **C1 Domain commands.** Edit `packages/contracts/src/orchestrationV2.ts` (commands, `origin` on the runtime request, optional turn item fields, `expectedRevision` on `runtime-request.respond`, and the `openQuestionCount` shell field that C3 fills). Edit `apps/server/src/orchestration-v2/Orchestrator.ts` (three dispatch handlers, the `expectedRevision` and archived checks, the continuation exception of D-12), `ProjectionStore.ts` (the settle exception of D-12) and `DelegatedTaskQuestionReactor.ts` (skip `origin: "t3_question"`). Expose the three commands through `ThreadManagementService.ts` so that C2 does not edit it. Read first: `dispatchLinkRequestRecord`, `dispatchRuntimeRequestRespond`, `dispatchThreadUserInputDismiss`, the Codex async artifacts. Do not change answer delivery. Add the C1 tests of section 7.
- **C2 MCP tool.** Add `t3_question` to a toolkit (`apps/server/src/mcp/toolkits/thread/` or a new `question/` toolkit) with `McpSchema.EnabledWhen` `hiddenFromOutsideClients` (P-15). Register it in `McpHttpServer.ts` `layerTools`. Add it to `T3_MCP_TOOLS` in `AntigravityAcpSupport.ts`. Update `agentContextBudget.json`, `packages/shared/src/t3McpToolPresentation.ts` and `packages/client-runtime/src/t3ToolSummary.ts`, and add `evals/mcp-tool-use/cases/question.ndjson`. Use `msg()` for new strings, but do not regenerate catalogs: C4 does that once. Precedent: commit f9994c7a23ac (`t3_usage_limits_read`). Do not add it to the Claude read-only allowlist: it writes.
- **C3 Read model.** Add `apps/server/src/questions/QuestionsService.ts`, wire it in `orchestration-v2/runtimeLayer.ts`, add `questionsSubscribe` to contracts `rpc.ts`, `ws.ts` and `RpcAuthorization.ts`. In `ProjectionStore.ts` shell build, fill `openQuestionCount` and apply the `pendingRuntimeRequest` exception of D-12. Map the field in `packages/client-runtime/src/state/models.ts`. Precedent: scheduled tasks subscription. C3 and C1 both edit `ProjectionStore.ts`, so C3 starts after C1 lands (not a same-wave edit).
- **C4 Web view.** Client-runtime subscription atoms (`state/server.ts`, `rpc/client.ts`), the extracted card component with `expectedRevision`, `_chat.questions.tsx`, `QuestionsView`, sidebar icon and badge, thread row marker, command palette entry, notification watcher. Generate all i18n catalogs once, including the C2 strings: run `vp run i18n:generate` in `apps/web`, then `bun regen.ts` in `~/projects/t3code-zh-tw`.
- **C5 Inbox.** Discuss action, inbox lookup by title per project (D-18), inbox creation, the discussion message template (D-20). The "New inbox" action was removed later (D-19).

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
- **D-14** One inbox thread per local day. The first Discuss of a day creates a new inbox thread; later Discuss actions that day reuse it. This replaces the item-count threshold in section 5.5. D-18 makes this per project, and D-19 removes the "New inbox" action.

- **D-15** (2026-12-03, from live use) `t3_question ask` with N questions records N requests, one question each. amend changes one request's single question. Each card holds one question. Reason: an ask of 4 questions became one card that submitted all four answers together. Darkpi answered three, pressed Discuss on the fourth, lost the drafts, and all four stayed open. The questions are independent by design (section 1). Existing multi-question requests are not migrated; they keep working as one card.
- **D-16** (2026-12-03, from live use) A pending request with `origin: "t3_question"` is not shown as a card above the composer of its own thread. The composer shows one compact line with the open count and a link to the Questions page. Reason: the card took space while Darkpi typed in that thread, and it duplicated the Questions page. Other user-input requests keep their card.
- **D-17** (2026-12-03) Every Discuss starts the inbox agent with a fresh provider context in the same inbox thread, like /clear. The visible history stays. Reason: each Discuss message is self-contained (D-08), so the inbox needs no memory of earlier discussions, and its context does not grow. Follow-up messages typed in the inbox keep the context. "New inbox" does not change.
- **D-18** (2026-12-03) One inbox per project per local day, not one per environment. The inbox of a question is the non-archived `問題收件匣 YYYY-MM-DD` thread (highest ` (n)` suffix, same tie-break) inside the question's own project. Discuss looks up and creates the inbox there. If that project is gone or not operable, the previous fallback applies (another operable project, same environment first), and a toast names the project that got the inbox.
- **D-19** (2026-12-03) Remove the "New inbox" action from the Questions page. Reason: with D-17 every Discuss already starts a fresh context, so a manual new inbox is not needed. To start over, Darkpi archives today's inbox; the next Discuss creates a new one. The procedure-only first message is gone; a new inbox starts with the Discuss message.
- **D-20** (2026-12-03) The Discuss message is in Taiwan Traditional Chinese, because Darkpi sees it in the inbox as his own message. Tool names, parameter names, ids and option labels stay as they are, because they are data. The procedure keeps its meaning.
- **D-21** (2026-12-03) Each asked question gets two optional fields. `explanation`: Markdown, at most 8000 characters, the background and the trade-offs of the options. `images`: at most 6 absolute image paths. An amend keeps an omitted field and clears an empty one (Darkpi, 2026-12-03, from review). The tool description tells the agent to attach images whenever they help to answer, to write a longer explanation when it can, and to keep `question` to one or two sentences. Reason: Darkpi wants to answer from the card, without a request to the agent to explain again. Section 5.1 has the server checks. The Discuss message carries both fields (section 5.5).
- **D-23** (2026-12-03) A `t3_question` answer reaches the agent as one `<question_answer request_id header>` block per question, with the question text and an `<answer kind>` of `option`, `options`, `none`, `text` or `attachment`, plus `attachments="N"` when there are attachments. Reason: with the old `question\nanswer` text the agent could not tell which request an answer belongs to, where the question ends, or whether the user picked an option or typed. Other message-mode requests keep the old text. Section 5.2 has the rules.
- **D-25** (2026-12-03) A dismissal notice never starts a turn by itself. If an active run can take a steer, the notice steers into it as in D-24. Otherwise the notice waits, durably, and goes with the next turn that starts on the thread for any reason, exactly once, in the inline context of that turn; several waiting notices go together, in dismissal order. Archive drops a waiting notice. Reason: on an idle thread whose prompt cache expired, a new turn re-reads the whole context only to say "dismissed". An idle subagent child therefore gets no run on a dismissal, and its parent has nothing to track until the child's next turn. 2026-12-04: a turn that a restart cut and the session did not keep gives its notice back. Every replay of earlier runs shows a notice row only in the run that delivered it, so the model reads a notice once, and a dropped notice never comes back. Section 5.2 has the mechanism.
- **D-26** (2026-12-03) Answers keep their delivery: steer an active run, else start or queue a turn. Reason: the user answers because they want the agent to go on.
- **D-24** (2026-12-03) When the user dismisses a `t3_question` question, the agent gets a `<question_dismissed>` notice with the same steer or queue rule as an answer. A withdraw or a system cancel sends nothing; an archived thread, a disabled provider or a refused turn gets no notice, and the dismissal still succeeds. Reason: before, a dismissed question ended silently and the agent kept waiting for an answer.
- **D-22** (2026-12-03) On the card, the images show as thumbnails directly under the question text: always visible, a click enlarges them in the chat media viewer. The explanation sits under the images in a fold that is closed by default, labeled "Details" (zh-TW 「詳細說明」). Section 5.4 has the details.

Implementer choice:

- **U-02** Where `t3_question` lives: the `thread` toolkit (next to `t3_pending_request`) or a new `question` toolkit.

## 12. Review log

- 2026-12-02, Gemini 4 Neon (Antigravity), independent review against source. Blockers: message-mode requests mark the thread as waiting (now D-12); the inbox permission limit (now P-14, U-03). Should-fix: `expectedRevision`, archive handling, continuation and settle exceptions, `EnabledWhen` and `T3_MCP_TOOLS`, a child node for the question, the delegated-task reactor. All folded into sections 5 and 8. Claude re-checked P-12, P-13 and P-14 in source.
