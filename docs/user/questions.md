# Questions

An agent can ask you a question that does not stop its work. It posts the question with the `t3_question` tool and keeps working on other parts of the task. The **Questions** page collects these questions from every thread of every connected environment, so you can answer them in one place, on a desktop or a phone browser.

## Open the Questions page

- Click the **Questions** icon at the bottom of the sidebar. The badge on the icon shows how many questions are open.
- Or run **Open questions** in the command palette.

A thread with open questions shows a small question mark in the sidebar. The thread keeps its normal status, for example **Working**, because the question does not block the agent.

## Answer a question

Questions are grouped by thread, the oldest first. Each group shows the project, the thread title (a link to the thread), the provider and model, and how long the question has waited.

Each question has its own card, also when the agent asks several questions at once. You can answer, dismiss or discuss each card on its own, in any order.

A card can also show:

- **Interactive previews** let you try a design inside the card. Use the options or text box below the preview to answer. Reloading resets the preview.
- **Images**: small pictures under the question text, for example screenshots that the agent looked at. Click an image to see it at full size.
- **Details**: the agent's longer explanation of the question, for example the background and the trade-offs of the options. The section is closed at first. Click **Details** to open it.

Relative file links and image paths in the question resolve against the thread's folder: its worktree, or else the project folder.

1. Pick an option, or type your own answer.
2. Click **Submit**. The answer goes to the agent at once: into its current turn if the provider supports this, or else as its next message.

Click **Dismiss** to close a question without an answer. The agent gets a short notice that you dismissed it, and it continues with its own judgment:

- If the agent is working and can take a message mid-turn, the notice reaches it at once.
- Otherwise the notice does not start a turn of its own, so an idle agent does not wake up only to read it. The notice waits and goes with the next turn of the thread, for example your next message or your next answer. It then shows in the thread as a message of that turn.
- If you archive the thread first, the agent gets no notice.

An answer always reaches the agent at once: into its current turn, or else as a new turn.

The agent gets your answer as a block that names the question, for example `<question_answer request_id="…" header="Color">`, with the question and your answer, and says whether you picked an option, picked several, typed your own text or sent only attachments. If the answer starts a new turn, the thread shows this block as your message, tags included.

The thread that asked does not show these questions as cards above its composer, so they do not get in the way while you type there. Its composer shows one line, for example "This thread has 2 open questions". Click **Open questions** on that line to go to the Questions page.

## Discuss a question

Some questions need a discussion before you can answer them. **Discuss** sends the question to your inbox thread, where an agent helps you decide.

1. Click **Discuss** on the card.
2. Optionally, type what you want to discuss.
3. Click **Send**. The question goes to today's inbox thread of its project, and the app opens that thread.

Each Discuss starts the inbox agent with a fresh context, like `/clear`: the earlier messages stay visible in the thread, but the agent does not see them. The Discuss message holds everything the agent needs. Messages that you type in the inbox after that keep the context as usual.

The inbox is an ordinary thread named `問題收件匣` and the local date, for example `問題收件匣 2026-12-03`. Each project has its own inbox for the day. Every device finds the same inbox by its title in the project. The first Discuss of a day in a project creates the inbox in that project, with the default model and the **Auto** permission mode. Later Discuss actions that day for questions of that project go to the same inbox, after the inbox agent finishes its current reply.

If the project of the question is archived or deleted, or you cannot change threads on its machine, the inbox goes to another open project, on the same machine if possible. A message tells you which project got the inbox.

The message to the inbox is in Taiwan Traditional Chinese. It holds the question, its options, the agent's explanation, its image paths, the agent's note and your remark, but no text from the source thread. It tells the inbox agent to:

- read the source thread for context,
- ask the asking agent for more detail if you tell it to,
- answer the question only after you state the answer in the inbox,
- reply in Taiwan Traditional Chinese unless you write in another language.

The inbox agent cannot message or answer an agent that runs with broader permissions than **Auto**. If it cannot message the agent, it says so and continues with what the source thread shows. If it cannot answer, it tells you to submit the agreed answer on the Questions page.

To start a fresh inbox for a project, for example when today's inbox is long, archive today's inbox thread. The next Discuss for that project creates a new inbox and starts it with the question. The new inbox can get a number, for example `問題收件匣 2026-12-03 (2)`. If no machine has an open project that you can change, Discuss tells you so.

Archive an inbox to stop using it. The app does not list archived threads, so it does not see an archived inbox: the next Discuss that day creates a new inbox, and that inbox can have the same title as the archived one.

**Discuss** does not show on a connection that cannot change threads.

## When the agent changes a question

The agent can correct or add to a question that you did not answer yet. If you already started an answer, the card shows **Updated** and the agent's note. Your typed text stays. A pick stays only if that option still exists. If you submit an answer to the old version, the page tells you to check the question again.

## Notifications

A new question sends a notification with the thread title and the question header. If several questions arrive at the same time, you get one notification with the number of new questions. It follows your notification settings in **Settings**. Click the notification to open the Questions page. A changed question does not notify you again.
