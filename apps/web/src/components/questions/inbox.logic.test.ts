import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type QuestionListItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDiscussMessage,
  buildNewInboxMessage,
  chooseInboxPlace,
  findCurrentInbox,
  inboxTitle,
  localDateKey,
  nextInboxTitle,
  type InboxProjectCandidate,
  type InboxThreadCandidate,
} from "./inbox.logic";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

function thread(
  id: string,
  title: string,
  fields: Partial<InboxThreadCandidate> = {},
): InboxThreadCandidate {
  return {
    environmentId: laptop,
    id: ThreadId.make(id),
    title,
    createdAt: "2026-12-03T01:00:00.000Z",
    archivedAt: null,
    ...fields,
  };
}

describe("inbox titles", () => {
  it("uses the local date", () => {
    // Month and day are zero-based and local: 23:30 on 3 December stays 3 December.
    expect(localDateKey(new Date(2026, 11, 3, 23, 30))).toBe("2026-12-03");
    expect(localDateKey(new Date(2027, 0, 9, 0, 5))).toBe("2027-01-09");
  });

  it("adds a number from the second inbox of a day", () => {
    expect(inboxTitle("2026-12-03")).toBe("問題收件匣 2026-12-03");
    expect(inboxTitle("2026-12-03", 1)).toBe("問題收件匣 2026-12-03");
    expect(inboxTitle("2026-12-03", 2)).toBe("問題收件匣 2026-12-03 (2)");
    expect(inboxTitle("2026-12-03", 12)).toBe("問題收件匣 2026-12-03 (12)");
  });
});

describe("findCurrentInbox", () => {
  it("is null when the environment has no inbox today", () => {
    expect(findCurrentInbox([], laptop, "2026-12-03")).toBeNull();
    expect(
      findCurrentInbox(
        [
          thread("yesterday", "問題收件匣 2026-12-02"),
          thread("other-env", "問題收件匣 2026-12-03", { environmentId: server }),
          thread("plain", "Fix the build"),
          thread("lookalike", "問題收件匣 2026-12-03 extra"),
        ],
        laptop,
        "2026-12-03",
      ),
    ).toBeNull();
  });

  it("takes today's inbox without a number", () => {
    expect(
      findCurrentInbox(
        [
          thread("yesterday", "問題收件匣 2026-12-02 (4)"),
          thread("today", "問題收件匣 2026-12-03"),
        ],
        laptop,
        "2026-12-03",
      )?.id,
    ).toBe("today");
  });

  it("takes the highest number of today", () => {
    expect(
      findCurrentInbox(
        [
          thread("ten", "問題收件匣 2026-12-03 (10)"),
          thread("first", "問題收件匣 2026-12-03"),
          thread("two", "問題收件匣 2026-12-03 (2)"),
          thread("server", "問題收件匣 2026-12-03 (11)", { environmentId: server }),
        ],
        laptop,
        "2026-12-03",
      )?.id,
    ).toBe("ten");
  });

  it("breaks a tie between equal numbers by creation time, then by id", () => {
    const early = thread("zeta", "問題收件匣 2026-12-03 (2)", {
      createdAt: "2026-12-03T01:00:00.000Z",
    });
    const late = thread("alpha", "問題收件匣 2026-12-03 (2)", {
      createdAt: "2026-12-03T01:00:00.500Z",
    });
    expect(findCurrentInbox([late, early], laptop, "2026-12-03")?.id).toBe("zeta");
    expect(findCurrentInbox([early, late], laptop, "2026-12-03")?.id).toBe("zeta");
    const sameTimeB = thread("b", "問題收件匣 2026-12-03");
    const sameTimeA = thread("a", "問題收件匣 2026-12-03");
    expect(findCurrentInbox([sameTimeB, sameTimeA], laptop, "2026-12-03")?.id).toBe("a");
    expect(findCurrentInbox([sameTimeA, sameTimeB], laptop, "2026-12-03")?.id).toBe("a");
  });

  it("skips archived and deleted inboxes", () => {
    expect(
      findCurrentInbox(
        [
          thread("first", "問題收件匣 2026-12-03"),
          thread("archived", "問題收件匣 2026-12-03 (3)", { archivedAt: "2026-12-03T05:00:00Z" }),
          thread("deleted", "問題收件匣 2026-12-03 (2)", { deletedAt: "2026-12-03T04:00:00Z" }),
        ],
        laptop,
        "2026-12-03",
      )?.id,
    ).toBe("first");
    expect(
      findCurrentInbox(
        [thread("archived", "問題收件匣 2026-12-03", { archivedAt: "2026-12-03T05:00:00Z" })],
        laptop,
        "2026-12-03",
      ),
    ).toBeNull();
  });
});

describe("nextInboxTitle", () => {
  it("starts the day without a number", () => {
    expect(
      nextInboxTitle(
        [
          thread("yesterday", "問題收件匣 2026-12-02"),
          thread("server", "問題收件匣 2026-12-03", { environmentId: server }),
        ],
        laptop,
        "2026-12-03",
      ),
    ).toBe("問題收件匣 2026-12-03");
  });

  it("numbers the next inbox after the highest of today", () => {
    expect(nextInboxTitle([thread("a", "問題收件匣 2026-12-03")], laptop, "2026-12-03")).toBe(
      "問題收件匣 2026-12-03 (2)",
    );
    expect(
      nextInboxTitle(
        [thread("a", "問題收件匣 2026-12-03"), thread("b", "問題收件匣 2026-12-03 (2)")],
        laptop,
        "2026-12-03",
      ),
    ).toBe("問題收件匣 2026-12-03 (3)");
  });
});

function project(
  environmentId: EnvironmentId,
  id: string,
  fields: Partial<InboxProjectCandidate> = {},
): InboxProjectCandidate {
  return { environmentId, id: ProjectId.make(id), archivedAt: null, ...fields };
}

describe("chooseInboxPlace", () => {
  const projects = [
    project(laptop, "old", { archivedAt: "2026-12-01T00:00:00.000Z" }),
    project(laptop, "home"),
    project(laptop, "website"),
    project(server, "api"),
  ];
  const everywhere = () => true;

  it("takes the preferred project", () => {
    expect(
      chooseInboxPlace({
        preferred: [{ environmentId: laptop, projectId: ProjectId.make("website") }],
        projects,
        canOperate: everywhere,
      }),
    ).toEqual({ environmentId: "laptop", projectId: "website" });
  });

  it("takes another open project of the same environment when the project is gone", () => {
    for (const gone of ["old", "deleted-long-ago"]) {
      expect(
        chooseInboxPlace({
          preferred: [{ environmentId: laptop, projectId: ProjectId.make(gone) }],
          projects,
          canOperate: everywhere,
        }),
      ).toEqual({ environmentId: "laptop", projectId: "home" });
    }
    expect(
      chooseInboxPlace({
        preferred: [{ environmentId: laptop, projectId: ProjectId.make("website") }],
        projects: [project(laptop, "website", { deletedAt: "2026-12-02T00:00:00.000Z" })],
        canOperate: everywhere,
      }),
    ).toBeNull();
  });

  it("skips an environment where the user cannot operate", () => {
    const laptopReadOnly = (environmentId: EnvironmentId) => environmentId !== laptop;
    expect(
      chooseInboxPlace({
        preferred: [
          { environmentId: laptop, projectId: ProjectId.make("website") },
          { environmentId: server },
        ],
        projects,
        canOperate: laptopReadOnly,
      }),
    ).toEqual({ environmentId: "server", projectId: "api" });
    // No preferred environment fits: any allowed environment with an open project.
    expect(
      chooseInboxPlace({
        preferred: [{ environmentId: laptop }],
        projects,
        canOperate: laptopReadOnly,
      }),
    ).toEqual({ environmentId: "server", projectId: "api" });
  });

  it("is null when no allowed environment has an open project", () => {
    expect(
      chooseInboxPlace({
        preferred: [{ environmentId: server }],
        projects,
        canOperate: (environmentId) => environmentId === EnvironmentId.make("phone"),
      }),
    ).toBeNull();
  });
});

const fixture: QuestionListItem = {
  requestId: RuntimeRequestId.make("req-7"),
  threadId: ThreadId.make("thread-web"),
  threadTitle: "Fix the web build",
  projectId: ProjectId.make("project"),
  projectTitle: "Website",
  providerInstanceId: ProviderInstanceId.make("claude"),
  model: "claude-opus-5-5",
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 1, 0)),
  updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 1, 5)),
  origin: "t3_question",
  revision: 2,
  amendNote: "Added MySQL",
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database should the cache use?",
      options: [
        { label: "Postgres", description: "The main server" },
        { label: "MySQL", description: "The old server", value: "mysql" },
      ],
    },
    {
      id: "targets",
      header: "Targets",
      question: "Which targets get the cache?",
      options: [
        { label: "Web", description: "The browser app" },
        { label: "CLI", description: "The command line" },
      ],
      multiSelect: true,
    },
  ],
  responseMode: "message",
};

const PROCEDURE = `Procedure:
- Read the source thread with \`t3_thread_read\` for context before you answer Darkpi.
- If Darkpi asks, ask the worker with \`t3_thread_send\` (mode queue). Start that message with "Question from Darkpi's inbox:".
- If \`t3_thread_send\` to the worker is refused, tell Darkpi that this inbox cannot reach this worker, and continue the discussion with what the source thread shows.
- Answer the question with \`t3_pending_request\` action \`respond\` ONLY after Darkpi states the answer in this thread. Never choose the answer yourself.
- In \`respond\`, pass threadId, requestId and \`answers\`: an object keyed by question id. A single-select answer is the option label as a string. A multiSelect answer is an array of option labels. A free-text answer is a string.
- If \`respond\` is refused because the worker runs with broader permissions than this inbox, tell Darkpi to submit the agreed answer on the Questions page.
- Reply in Taiwan Traditional Chinese (台灣正體中文) unless Darkpi writes in another language.`;

describe("buildDiscussMessage", () => {
  it("states the question, the amend note, the remark and the procedure", () => {
    expect(buildDiscussMessage(fixture, "  What does MySQL cost us?  ")).toBe(
      `Discuss question req-7 (revision 2) from thread thread-web: Fix the web build
Project: Website

Question 1 of 2 (id: db, pick one): Database
Which database should the cache use?
- Postgres: The main server
- MySQL (value: mysql): The old server

Question 2 of 2 (id: targets, pick one or more): Targets
Which targets get the cache?
- Web: The browser app
- CLI: The command line

Amend note from the worker: Added MySQL

Darkpi: What does MySQL cost us?

Question ids for \`answers\`: db, targets

${PROCEDURE}`,
    );
  });

  it("leaves out an empty remark, a missing note and a missing project", () => {
    const plain: QuestionListItem = {
      ...fixture,
      revision: 1,
      projectTitle: null,
      questions: [fixture.questions[0]!],
    };
    delete (plain as { amendNote?: string }).amendNote;
    expect(buildDiscussMessage(plain, "   ")).toBe(
      `Discuss question req-7 (revision 1) from thread thread-web: Fix the web build

Question 1 of 1 (id: db, pick one): Database
Which database should the cache use?
- Postgres: The main server
- MySQL (value: mysql): The old server

Question ids for \`answers\`: db

${PROCEDURE}`,
    );
  });
});

describe("buildNewInboxMessage", () => {
  it("states only the procedure", () => {
    expect(buildNewInboxMessage()).toBe(
      `This thread is Darkpi's question inbox. Darkpi sends questions from other threads here to discuss them before answering.
Reply now with one short line that says the inbox is ready. Do not summarize threads. Then wait for the first question. For each question:

${PROCEDURE}`,
    );
  });
});
