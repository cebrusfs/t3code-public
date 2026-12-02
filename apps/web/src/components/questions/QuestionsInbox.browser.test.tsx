import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type QuestionListItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { fakeTimers, render, type Screen } from "../../../test/render";
import { buildDiscussMessage, buildNewInboxMessage } from "./inbox.logic";
import type { QuestionSource } from "./questions.logic";
import { NewInboxButton, QuestionsView } from "./QuestionsView";

const START_TURN = "environment-data:commands:thread:start-turn";
const MODEL = { instanceId: "claude", model: "claude-opus-5-5" };
const CREATED_AT = "2026-12-03T01:00:00.000Z";

interface ShellFixture {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly archivedAt: string | null;
  readonly runtimeMode: string;
  readonly interactionMode: string;
}

interface CreateInput {
  readonly threadId: string;
  readonly bootstrap?: { readonly createThread: { readonly title: string } };
}

const state = vi.hoisted(() => ({
  commands: [] as Array<readonly [label: string, environmentId: string, input: unknown]>,
  readOnly: new Set<string>(),
  shells: [] as Array<ShellFixture>,
  projects: [] as Array<{ environmentId: string; id: string; archivedAt: string | null }>,
  model: null as unknown,
  // A new thread's shell arrives when the test calls this, or at once if it is null.
  holdShell: null as Promise<void> | null,
  waited: [] as Array<string>,
  toasts: [] as Array<unknown>,
}));

// A created thread shows up in the thread list, as the server's shell stream would add it.
function recordCommand(command: { readonly label: string }) {
  return (value: { readonly environmentId: string; readonly input: unknown }) => {
    state.commands.push([command.label, value.environmentId, value.input]);
    const input = value.input as CreateInput;
    if (input.bootstrap !== undefined) {
      state.shells.push(
        shell(input.threadId, input.bootstrap.createThread.title, {
          environmentId: value.environmentId,
        }),
      );
    }
    return Promise.resolve(AsyncResult.success(undefined));
  };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((environmentId: string) => !state.readOnly.has(environmentId)) as never,
  readEnvironmentScope: ((environmentId: string) => !state.readOnly.has(environmentId)) as never,
}));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: recordCommand as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShells: (() => state.shells) as never,
  readProjects: (() => state.projects) as never,
  waitForThreadShell: (async (ref: { readonly threadId: string }) => {
    await state.holdShell;
    state.waited.push(ref.threadId);
    return true;
  }) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readPrimaryEnvironmentId: (() => "laptop") as never,
}));
vi.mock(import("./inboxModelSelection"), () => ({
  resolveInboxModelSelection: () => state.model as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: ((toast: unknown) => {
        state.toasts.push(toast);
        return "toast";
      }) as never,
    },
  };
});
const providers = Atom.make([
  { instanceId: "claude", driver: "claude", displayName: "Claude" },
] as never);
vi.mock(import("../../state/server"), async (original) => ({
  ...(await original()),
  providersIgnoringCheckedAtAtom: (() => providers) as never,
}));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div>{text}</div>,
}));

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

function question(requestId: string, threadId: string, projectId = "website"): QuestionListItem {
  return {
    requestId: RuntimeRequestId.make(requestId),
    threadId: ThreadId.make(threadId),
    threadTitle: `Fix the ${threadId} build`,
    projectId: ProjectId.make(projectId),
    projectTitle: "Website",
    providerInstanceId: ProviderInstanceId.make("claude"),
    model: "claude-opus-5-5",
    createdAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 10)),
    updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 10)),
    origin: "t3_question",
    revision: 1,
    questions: [
      {
        id: "q1",
        header: `Pick for ${requestId}`,
        question: `Which database for ${requestId}?`,
        options: [
          { label: "Postgres", description: "Server" },
          { label: "SQLite", description: "File" },
        ],
      },
    ],
    responseMode: "message",
  };
}

const sources = (
  environmentId: EnvironmentId,
  ...questions: QuestionListItem[]
): ReadonlyArray<QuestionSource> => [{ environmentId, result: AsyncResult.success({ questions }) }];

function shell(id: string, title: string, fields: Partial<ShellFixture> = {}): ShellFixture {
  return {
    environmentId: "laptop",
    id,
    title,
    createdAt: CREATED_AT,
    archivedAt: null,
    runtimeMode: "auto",
    interactionMode: "default",
    ...fields,
  };
}

function pathname(screen: Screen): string {
  return screen.router!.state.location.pathname;
}

function card(screen: Screen, requestId: string) {
  return screen
    .getByTestId("question-card")
    .filter({ has: screen.getByText(`Pick for ${requestId}`) });
}

async function openDiscuss(screen: Screen, requestId: string, remark: string) {
  const target = card(screen, requestId);
  await target.getByRole("button", { name: "Discuss" }).click();
  await userEvent.fill(
    target.getByRole("textbox", { name: "What do you want to discuss?" }),
    remark,
  );
  return target.getByRole("button", { name: "Send" });
}

// Fresh fixtures and a clock at 09:00 local time on 3 December 2026.
function setup(): Disposable {
  state.commands = [];
  state.readOnly = new Set();
  state.shells = [];
  state.projects = [
    { environmentId: "laptop", id: "home", archivedAt: null },
    { environmentId: "laptop", id: "website", archivedAt: null },
    { environmentId: "server", id: "api", archivedAt: null },
  ];
  state.model = MODEL;
  state.holdShell = null;
  state.waited = [];
  state.toasts = [];
  const clock = fakeTimers();
  vi.setSystemTime(new Date(2026, 11, 3, 9, 0));
  return clock;
}

describe("Discuss and New inbox", () => {
  it("creates today's inbox in the source project when there is none", async () => {
    using _clock = setup();
    // Yesterday's inbox and another machine's inbox do not count.
    state.shells = [
      shell("old", "問題收件匣 2026-12-02"),
      shell("elsewhere", "問題收件匣 2026-12-03", { environmentId: "server" }),
    ];
    const item = question("r1", "web");
    await using screen = await render(<QuestionsView sources={sources(laptop, item)} />);

    await (await openDiscuss(screen, "r1", "What does SQLite cost?")).click();

    await vi.waitFor(() => expect(state.commands).toHaveLength(1));
    const [label, environmentId, input] = state.commands[0]!;
    expect(label).toBe(START_TURN);
    expect(environmentId).toBe("laptop");
    expect(input).toEqual({
      threadId: expect.any(String),
      message: {
        messageId: expect.any(String),
        role: "user",
        text: buildDiscussMessage(item, "What does SQLite cost?"),
        attachments: [],
      },
      modelSelection: MODEL,
      runtimeMode: "auto",
      interactionMode: "default",
      bootstrap: {
        createThread: {
          projectId: "website",
          title: "問題收件匣 2026-12-03",
          modelSelection: MODEL,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: expect.any(String),
        },
      },
      createdAt: expect.any(String),
    });
    const threadId = (input as CreateInput).threadId;
    await vi.waitFor(() => expect(pathname(screen)).toBe(`/laptop/${threadId}`));
    expect(state.waited).toEqual([threadId]);
  });

  it("opens a new inbox only after its thread is in the list", async () => {
    using _clock = setup();
    let arrive = () => {};
    state.holdShell = new Promise((resolve) => {
      arrive = resolve;
    });
    await using screen = await render(
      <QuestionsView sources={sources(laptop, question("r1", "web"))} />,
    );

    await (await openDiscuss(screen, "r1", "")).click();
    await vi.waitFor(() => expect(state.commands).toHaveLength(1));
    expect(pathname(screen)).toBe("/");

    arrive();
    const threadId = (state.commands[0]![2] as CreateInput).threadId;
    await vi.waitFor(() => expect(pathname(screen)).toBe(`/laptop/${threadId}`));
  });

  it("sends to today's inbox with the highest number without creating one", async () => {
    using _clock = setup();
    state.shells = [
      shell("first", "問題收件匣 2026-12-03"),
      shell("second", "問題收件匣 2026-12-03 (2)", { runtimeMode: "approval-required" }),
    ];
    const item = question("r1", "web");
    await using screen = await render(<QuestionsView sources={sources(laptop, item)} />);

    await (await openDiscuss(screen, "r1", "")).click();

    await vi.waitFor(() =>
      expect(state.commands).toEqual([
        [
          START_TURN,
          "laptop",
          {
            threadId: "second",
            message: {
              messageId: expect.any(String),
              role: "user",
              text: buildDiscussMessage(item, ""),
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            dispatchMode: "queue",
            createdAt: expect.any(String),
          },
        ],
      ]),
    );
    await vi.waitFor(() => expect(pathname(screen)).toBe("/laptop/second"));
  });

  it("sends a double click once", async () => {
    using _clock = setup();
    // The first send is still in flight when the second click lands.
    let arrive = () => {};
    state.holdShell = new Promise((resolve) => {
      arrive = resolve;
    });
    await using screen = await render(
      <QuestionsView sources={sources(laptop, question("r1", "web"))} />,
    );

    await (await openDiscuss(screen, "r1", "")).dblClick();
    arrive();

    await vi.waitFor(() => expect(state.waited).toHaveLength(1));
    const threadId = (state.commands[0]![2] as CreateInput).threadId;
    await vi.waitFor(() => expect(pathname(screen)).toBe(`/laptop/${threadId}`));
    expect(state.commands).toHaveLength(1);
  });

  it("creates one inbox for two quick Discuss actions on two cards", async () => {
    using _clock = setup();
    let arrive = () => {};
    state.holdShell = new Promise((resolve) => {
      arrive = resolve;
    });
    const first = question("r1", "web");
    const second = question("r2", "web");
    await using screen = await render(<QuestionsView sources={sources(laptop, first, second)} />);

    const sendFirst = await openDiscuss(screen, "r1", "");
    const sendSecond = await openDiscuss(screen, "r2", "");
    await sendFirst.click();
    await sendSecond.click();
    await vi.waitFor(() => expect(state.commands).toHaveLength(1));
    arrive();

    await vi.waitFor(() => expect(state.commands).toHaveLength(2));
    const created = state.commands[0]![2] as CreateInput;
    expect(created.bootstrap?.createThread.title).toBe("問題收件匣 2026-12-03");
    expect(state.commands[1]![2]).toMatchObject({
      threadId: created.threadId,
      dispatchMode: "queue",
      message: { text: buildDiscussMessage(second, "") },
    });
  });

  it("creates the inbox in another open project when the question's project is gone", async () => {
    using _clock = setup();
    await using screen = await render(
      <QuestionsView sources={sources(laptop, question("r1", "web", "deleted"))} />,
    );

    await (await openDiscuss(screen, "r1", "")).click();

    await vi.waitFor(() => expect(state.commands).toHaveLength(1));
    expect(state.commands[0]![1]).toBe("laptop");
    expect(state.commands[0]![2]).toMatchObject({
      bootstrap: { createThread: { projectId: "home" } },
    });
  });

  it("shows why Discuss failed", async () => {
    using _clock = setup();
    state.model = null;
    await using screen = await render(
      <QuestionsView sources={sources(laptop, question("r1", "web"))} />,
    );

    await (await openDiscuss(screen, "r1", "")).click();

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("No model is available for a new inbox.");
    expect(state.commands).toEqual([]);
  });

  it("opens the next numbered inbox in the environment of the oldest question", async () => {
    using _clock = setup();
    state.shells = [
      shell("first", "問題收件匣 2026-12-03", { environmentId: "server" }),
      shell("laptop-first", "問題收件匣 2026-12-03"),
      shell("laptop-second", "問題收件匣 2026-12-03 (2)"),
    ];
    await using screen = await render(
      <NewInboxButton sources={sources(server, question("r1", "api", "api"))} />,
    );

    await screen.getByRole("button", { name: "New inbox" }).click();

    await vi.waitFor(() => expect(state.commands).toHaveLength(1));
    const [label, environmentId, input] = state.commands[0]!;
    expect([label, environmentId]).toEqual([START_TURN, "server"]);
    expect(input).toMatchObject({
      message: { text: buildNewInboxMessage() },
      runtimeMode: "auto",
      bootstrap: {
        createThread: {
          projectId: "api",
          title: "問題收件匣 2026-12-03 (2)",
          runtimeMode: "auto",
          interactionMode: "default",
        },
      },
    });
  });

  it("opens a new inbox in the primary environment when no question is open", async () => {
    using _clock = setup();
    await using screen = await render(<NewInboxButton sources={sources(laptop)} />);

    await screen.getByRole("button", { name: "New inbox" }).click();

    await vi.waitFor(() => expect(state.commands).toHaveLength(1));
    expect(state.commands[0]![1]).toBe("laptop");
    expect(state.commands[0]![2]).toMatchObject({
      bootstrap: { createThread: { projectId: "home", title: "問題收件匣 2026-12-03" } },
    });
  });

  it("skips a read-only environment for New inbox", async () => {
    using _clock = setup();
    state.readOnly = new Set(["server"]);
    await using screen = await render(
      <NewInboxButton sources={sources(server, question("r1", "api", "api"))} />,
    );

    const button = screen.getByRole("button", { name: "New inbox" });
    await expect.element(button).toBeEnabled();
    await button.click();

    await vi.waitFor(() => expect(state.commands).toHaveLength(1));
    expect(state.commands[0]![1]).toBe("laptop");
    expect(state.commands[0]![2]).toMatchObject({
      bootstrap: { createThread: { projectId: "home" } },
    });
  });

  it("says so in a toast when no environment can hold an inbox", async () => {
    using _clock = setup();
    state.readOnly = new Set(["laptop", "server"]);
    await using screen = await render(
      <NewInboxButton sources={sources(server, question("r1", "api", "api"))} />,
    );

    await screen.getByRole("button", { name: "New inbox" }).click();

    await vi.waitFor(() =>
      expect(state.toasts).toEqual([
        {
          type: "error",
          title: "Could not open a new inbox",
          description:
            "No project can hold an inbox. Open a project on a connection that can change threads.",
        },
      ]),
    );
    expect(state.commands).toEqual([]);
  });

  it("hides Discuss where the connection is read only", async () => {
    using _clock = setup();
    state.readOnly = new Set(["server"]);
    await using screen = await render(
      <QuestionsView
        sources={[
          ...sources(laptop, question("r1", "web")),
          ...sources(server, question("r2", "api")),
        ]}
      />,
    );

    await expect.element(card(screen, "r1").getByRole("button", { name: "Discuss" })).toBeVisible();
    await expect
      .element(card(screen, "r2").getByRole("button", { name: "Dismiss" }))
      .toBeDisabled();
    await expect
      .element(card(screen, "r2").getByRole("button", { name: "Discuss" }))
      .not.toBeInTheDocument();
  });
});
