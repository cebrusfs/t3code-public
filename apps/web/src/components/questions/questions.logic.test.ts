import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type QuestionListItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createQuestionAnnouncer,
  groupOpenQuestions,
  hasQuestionDraft,
  isQuestionUpdatedError,
  pruneDraftForRevision,
  questionCardPrompt,
  questionNotificationPresentation,
} from "./questions.logic";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

function question(
  requestId: string,
  threadId: string,
  minute: number,
  fields: Partial<QuestionListItem> = {},
): QuestionListItem {
  return {
    requestId: RuntimeRequestId.make(requestId),
    threadId: ThreadId.make(threadId),
    threadTitle: `Thread ${threadId}`,
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    providerInstanceId: ProviderInstanceId.make("claude"),
    model: "claude-opus-5-5",
    createdAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, minute)),
    updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, minute)),
    origin: "t3_question",
    revision: 1,
    questions: [
      {
        id: "q1",
        header: `Header ${requestId}`,
        question: "Which one?",
        options: [
          { label: "A", description: "First" },
          { label: "B", description: "Second" },
        ],
      },
    ],
    responseMode: "message",
    ...fields,
  };
}

const loaded = (...questions: QuestionListItem[]) => AsyncResult.success({ questions });

describe("groupOpenQuestions", () => {
  it("groups by thread, oldest question first, across environments", () => {
    const groups = groupOpenQuestions([
      {
        environmentId: laptop,
        result: loaded(question("r3", "t1", 30), question("r1", "t2", 10), question("r4", "t1", 5)),
      },
      { environmentId: server, result: loaded(question("r2", "t1", 20)) },
    ]);

    expect(
      groups.map((group) => [
        group.environmentId,
        group.threadId,
        group.questions.map((item) => item.requestId),
      ]),
    ).toEqual([
      ["laptop", "t1", ["r4", "r3"]],
      ["laptop", "t2", ["r1"]],
      ["server", "t1", ["r2"]],
    ]);
    expect(groups[0]?.oldestAt).toBe(Date.UTC(2026, 11, 3, 0, 5));
  });

  it("skips an environment that failed or has not loaded", () => {
    const groups = groupOpenQuestions([
      { environmentId: laptop, result: AsyncResult.initial(true) },
      { environmentId: server, result: AsyncResult.fail("old server") },
    ]);
    expect(groups).toEqual([]);
  });
});

describe("questionCardPrompt", () => {
  it("is an always dismissible message-mode card with the revision", () => {
    const prompt = questionCardPrompt(question("r1", "t1", 0, { revision: 3 }));
    expect(prompt).toEqual({
      requestId: "r1",
      createdAt: "2026-12-03T00:00:00.000Z",
      questions: [
        {
          id: "q1",
          header: "Header r1",
          question: "Which one?",
          options: [
            { label: "A", description: "First" },
            { label: "B", description: "Second" },
          ],
          multiSelect: false,
        },
      ],
      responseCapability: "message",
      responseMode: "message",
      dismissible: true,
      revision: 3,
    });
  });
});

describe("pruneDraftForRevision", () => {
  const amended = [
    {
      id: "q1",
      options: [{ label: "A" }, { label: "C" }],
      multiSelect: true,
    },
    { id: "q2", options: [{ label: "Yes" }] },
  ];

  it("keeps only the picks whose option still exists, and the typed text", () => {
    expect(
      pruneDraftForRevision(amended, {
        q1: { customAnswer: "", selectedOptionValues: ["A", "B"] },
        q2: { customAnswer: "my own words" },
      }),
    ).toEqual({
      q1: { customAnswer: "", selectedOptionValues: ["A"] },
      q2: { customAnswer: "my own words" },
    });
  });

  it("keeps one pick when an amend turns a multi-select question into single select", () => {
    expect(
      pruneDraftForRevision([{ id: "q1", options: [{ label: "A" }, { label: "B" }] }], {
        q1: { customAnswer: "", selectedOptionValues: ["B", "A"] },
      }),
    ).toEqual({ q1: { customAnswer: "", selectedOptionValues: ["B"] } });
  });

  it("drops a draft that has nothing left, and a draft of a removed question", () => {
    expect(
      pruneDraftForRevision(amended, {
        q1: { customAnswer: "", selectedOptionValues: ["B"] },
        gone: { selectedOptionValues: ["A"] },
      }),
    ).toEqual({});
  });

  it("tells a real draft from an empty one", () => {
    expect(hasQuestionDraft({})).toBe(false);
    expect(hasQuestionDraft({ q1: { customAnswer: "  " } })).toBe(false);
    expect(hasQuestionDraft({ q1: { selectedOptionValues: ["A"] } })).toBe(true);
    expect(hasQuestionDraft({ q1: { customAnswer: "text" } })).toBe(true);
  });
});

describe("isQuestionUpdatedError", () => {
  it("matches the server text for a stale revision", () => {
    expect(
      isQuestionUpdatedError("The question was updated. Read it again before you answer."),
    ).toBe(true);
    expect(isQuestionUpdatedError("Runtime request r1 is resolved.")).toBe(false);
    expect(isQuestionUpdatedError(null)).toBe(false);
  });
});

describe("createQuestionAnnouncer", () => {
  it("is silent on the first list, announces a new id once, and is silent on an amend", () => {
    const announcer = createQuestionAnnouncer();
    expect(announcer.observe(laptop, [question("r1", "t1", 0)])).toEqual([]);

    const r2 = question("r2", "t1", 1);
    expect(announcer.observe(laptop, [question("r1", "t1", 0), r2])).toEqual([r2]);
    expect(announcer.observe(laptop, [question("r1", "t1", 0), r2])).toEqual([]);

    const amended = question("r2", "t1", 1, { revision: 2, amendNote: "Fixed option B" });
    expect(announcer.observe(laptop, [question("r1", "t1", 0), amended])).toEqual([]);
  });

  it("stays silent when an answered question comes back, and tracks each environment alone", () => {
    const announcer = createQuestionAnnouncer();
    announcer.observe(laptop, [question("r1", "t1", 0)]);
    announcer.observe(laptop, []);
    expect(announcer.observe(laptop, [question("r1", "t1", 0)])).toEqual([]);

    // The first list of another environment is silent too.
    expect(announcer.observe(server, [question("r9", "t9", 0)])).toEqual([]);
  });

  it("announces only t3_question questions, never a provider question", () => {
    const announcer = createQuestionAnnouncer();
    announcer.observe(laptop, []);
    const codex = question("codex", "t2", 2, { origin: undefined });
    const asked = question("asked", "t2", 3);
    expect(announcer.observe(laptop, [codex, asked])).toEqual([asked]);
    // The provider question stays seen, so it does not announce later either.
    expect(announcer.observe(laptop, [codex, asked])).toEqual([]);
  });

  it("starts over for an environment that was removed", () => {
    const announcer = createQuestionAnnouncer();
    announcer.observe(laptop, [question("r1", "t1", 0)]);
    announcer.retain(new Set([server]));
    expect(announcer.observe(laptop, [question("r2", "t1", 1)])).toEqual([]);
  });
});

describe("questionNotificationPresentation", () => {
  const base = {
    mode: "notifications-and-sound",
    inAppNotificationsEnabled: true,
    looking: false,
    onQuestionsPage: false,
    desktopPermitted: true,
  } as const;

  it("shows a desktop notification with sound while the window is away", () => {
    expect(questionNotificationPresentation(base)).toEqual({ sound: true, show: "desktop" });
  });

  it("follows the notification setting", () => {
    expect(questionNotificationPresentation({ ...base, mode: "off" })).toEqual({
      sound: false,
      show: null,
    });
    expect(questionNotificationPresentation({ ...base, mode: "sound" })).toEqual({
      sound: true,
      show: null,
    });
    expect(questionNotificationPresentation({ ...base, mode: "notifications" })).toEqual({
      sound: false,
      show: "desktop",
    });
    expect(questionNotificationPresentation({ ...base, desktopPermitted: false })).toEqual({
      sound: true,
      show: null,
    });
  });

  it("shows a toast while the user looks, unless in-app toasts are off", () => {
    expect(questionNotificationPresentation({ ...base, looking: true })).toEqual({
      sound: true,
      show: "toast",
    });
    expect(
      questionNotificationPresentation({
        ...base,
        looking: true,
        inAppNotificationsEnabled: false,
      }),
    ).toEqual({ sound: true, show: null });
  });

  it("shows no toast on the Questions page, where the list shows the question", () => {
    expect(
      questionNotificationPresentation({ ...base, looking: true, onQuestionsPage: true }),
    ).toEqual({ sound: true, show: null });
  });
});
