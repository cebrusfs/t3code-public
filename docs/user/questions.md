# Questions

An agent can ask you a question that does not stop its work. It posts the question with the `t3_question` tool and keeps working on other parts of the task. The **Questions** page collects these questions from every thread of every connected environment, so you can answer them in one place, on a desktop or a phone browser.

## Open the Questions page

- Click the **Questions** icon at the bottom of the sidebar. The badge on the icon shows how many questions are open.
- Or run **Open questions** in the command palette.

A thread with open questions shows a small question mark in the sidebar. The thread keeps its normal status, for example **Working**, because the question does not block the agent.

## Answer a question

Questions are grouped by thread, the oldest first. Each group shows the project, the thread title (a link to the thread), the provider and model, and how long the question has waited.

1. Pick an option, or type your own answer.
2. Click **Submit**. The answer goes to the agent at once: into its current turn if the provider supports this, or else as its next message.

Click **Dismiss** to close a question without an answer. The agent gets no message.

You can also answer the same question in the composer of its thread. An answer in either place closes it in both.

## Discuss a question

Some questions need a discussion before you can answer them. **Discuss** sends the question to your inbox thread, where an agent helps you decide.

1. Click **Discuss** on the card.
2. Optionally, type what you want to discuss.
3. Click **Send**. The question goes to today's inbox thread, and the app opens that thread.

The inbox is an ordinary thread named `問題收件匣` and the local date, for example `問題收件匣 2026-12-03`. Every device finds the same inbox by this title. The first Discuss of a day creates the inbox in the project of the question, with the default model and the **Auto** permission mode. If that project is archived or deleted, the inbox goes to another open project of the same machine. Later Discuss actions that day go to the same inbox, after the inbox agent finishes its current reply.

The message to the inbox holds the question, its options, the agent's note and your remark, but no text from the source thread. It tells the inbox agent to:

- read the source thread for context,
- ask the asking agent for more detail if you tell it to,
- answer the question only after you state the answer in the inbox,
- reply in Taiwan Traditional Chinese unless you write in another language.

The inbox agent cannot message or answer an agent that runs with broader permissions than **Auto**. If it cannot message the agent, it says so and continues with what the source thread shows. If it cannot answer, it tells you to submit the agreed answer on the Questions page.

Click **New inbox** at the top of the Questions page to start a fresh inbox thread for today, for example when the current one is long. The new inbox is numbered, for example `問題收件匣 2026-12-03 (2)`, and later Discuss actions that day go to it. The new inbox goes to the machine of the oldest open question. If you cannot change threads there, it goes to another machine where you can. If no machine has an open project that you can change, the page tells you so.

Archive an inbox to stop using it. The app does not list archived threads, so it does not see an archived inbox: the next Discuss that day creates a new inbox, and that inbox can have the same title as the archived one.

**Discuss** does not show on a connection that cannot change threads.

## When the agent changes a question

The agent can correct or add to a question that you did not answer yet. If you already started an answer, the card shows **Updated** and the agent's note. Your typed text stays. A pick stays only if that option still exists. If you submit an answer to the old version, the page tells you to check the question again.

## Notifications

A new question sends a notification with the thread title and the question header. It follows your notification settings in **Settings**. Click the notification to open the Questions page. A changed question does not notify you again.
