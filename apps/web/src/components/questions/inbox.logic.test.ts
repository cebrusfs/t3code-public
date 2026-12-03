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
const website = { environmentId: laptop, projectId: ProjectId.make("website") };

function thread(
  id: string,
  title: string,
  fields: Partial<InboxThreadCandidate> = {},
): InboxThreadCandidate {
  return {
    environmentId: laptop,
    projectId: ProjectId.make("website"),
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
  it("is null when the project has no inbox today", () => {
    expect(findCurrentInbox([], website, "2026-12-03")).toBeNull();
    expect(
      findCurrentInbox(
        [
          thread("yesterday", "問題收件匣 2026-12-02"),
          thread("other-env", "問題收件匣 2026-12-03", { environmentId: server }),
          thread("other-project", "問題收件匣 2026-12-03", { projectId: ProjectId.make("home") }),
          thread("plain", "Fix the build"),
          thread("lookalike", "問題收件匣 2026-12-03 extra"),
        ],
        website,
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
        website,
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
        website,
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
    expect(findCurrentInbox([late, early], website, "2026-12-03")?.id).toBe("zeta");
    expect(findCurrentInbox([early, late], website, "2026-12-03")?.id).toBe("zeta");
    const sameTimeB = thread("b", "問題收件匣 2026-12-03");
    const sameTimeA = thread("a", "問題收件匣 2026-12-03");
    expect(findCurrentInbox([sameTimeB, sameTimeA], website, "2026-12-03")?.id).toBe("a");
    expect(findCurrentInbox([sameTimeA, sameTimeB], website, "2026-12-03")?.id).toBe("a");
  });

  it("skips archived and deleted inboxes", () => {
    expect(
      findCurrentInbox(
        [
          thread("first", "問題收件匣 2026-12-03"),
          thread("archived", "問題收件匣 2026-12-03 (3)", { archivedAt: "2026-12-03T05:00:00Z" }),
          thread("deleted", "問題收件匣 2026-12-03 (2)", { deletedAt: "2026-12-03T04:00:00Z" }),
        ],
        website,
        "2026-12-03",
      )?.id,
    ).toBe("first");
    expect(
      findCurrentInbox(
        [thread("archived", "問題收件匣 2026-12-03", { archivedAt: "2026-12-03T05:00:00Z" })],
        website,
        "2026-12-03",
      ),
    ).toBeNull();
  });
});

describe("one inbox per project (D-18)", () => {
  it("finds and numbers the inbox of each project on its own", () => {
    const home = { environmentId: laptop, projectId: ProjectId.make("home") };
    const threads = [
      thread("web-1", "問題收件匣 2026-12-03"),
      thread("web-2", "問題收件匣 2026-12-03 (2)"),
      thread("home-1", "問題收件匣 2026-12-03", { projectId: home.projectId }),
    ];
    expect(findCurrentInbox(threads, website, "2026-12-03")?.id).toBe("web-2");
    expect(findCurrentInbox(threads, home, "2026-12-03")?.id).toBe("home-1");
    expect(nextInboxTitle(threads, home, "2026-12-03")).toBe("問題收件匣 2026-12-03 (2)");
    expect(
      findCurrentInbox(threads, { environmentId: server, projectId: home.projectId }, "2026-12-03"),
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
        website,
        "2026-12-03",
      ),
    ).toBe("問題收件匣 2026-12-03");
  });

  it("numbers the next inbox after the highest of today", () => {
    expect(nextInboxTitle([thread("a", "問題收件匣 2026-12-03")], website, "2026-12-03")).toBe(
      "問題收件匣 2026-12-03 (2)",
    );
    expect(
      nextInboxTitle(
        [thread("a", "問題收件匣 2026-12-03"), thread("b", "問題收件匣 2026-12-03 (2)")],
        website,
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

const PROCEDURE = `處理步驟：
- 回覆 Darkpi 之前，先用 \`t3_thread_read\` 讀來源對話，了解前因後果。
- 只有在 Darkpi 要求時，才用 \`t3_thread_send\`（mode queue）詢問工作者，訊息開頭寫「來自 Darkpi 收件匣的問題：」。
- 如果對工作者的 \`t3_thread_send\` 被拒絕，告訴 Darkpi 這個收件匣無法聯絡這個工作者，然後根據來源對話的內容繼續討論。
- 只有在 Darkpi 於這個對話中說出答案之後，才用 \`t3_pending_request\` 的 \`respond\` 動作回答問題。絕對不要自己替 Darkpi 選答案。
- 呼叫 \`respond\` 時，傳入 threadId、requestId 和 \`answers\`：一個以題目 id 為鍵的物件。單選的答案是選項 label 的字串；multiSelect 的答案是選項 label 的陣列；自由輸入的答案是字串。
- 如果 \`respond\` 因為工作者的權限比這個收件匣寬而被拒絕，請 Darkpi 到「問題」（Questions）頁面送出討論好的答案。
- 用台灣正體中文回覆，除非 Darkpi 用其他語言書寫。`;

describe("buildDiscussMessage", () => {
  it("prints no option heading for a question without options", () => {
    const freeText: QuestionListItem = {
      ...fixture,
      questions: [{ id: "why", header: "Reason", question: "Why?", options: [] }],
    };
    expect(buildDiscussMessage(freeText, "")).toContain(
      "問題 1/1（id：why，單選）：Reason\nWhy?\n\n工作者的修改說明",
    );
    expect(buildDiscussMessage(freeText, "")).not.toContain("選項：");
  });

  it("states the question, the amend note, the remark and the procedure in Taiwan Chinese", () => {
    expect(buildDiscussMessage(fixture, "  What does MySQL cost us?  ")).toBe(
      `討論問題 req-7（修訂 2），來自對話 thread-web：Fix the web build
專案：Website

問題 1/2（id：db，單選）：Database
Which database should the cache use?
選項：
- Postgres：The main server
- MySQL（value：mysql）：The old server

問題 2/2（id：targets，可複選）：Targets
Which targets get the cache?
選項：
- Web：The browser app
- CLI：The command line

工作者的修改說明：Added MySQL

Darkpi：What does MySQL cost us?

answers 用的題目 id：db、targets

${PROCEDURE}`,
    );
  });

  it("carries the explanation and each image as a Markdown image line", () => {
    const withMedia: QuestionListItem = {
      ...fixture,
      revision: 1,
      projectTitle: null,
      questions: [
        {
          ...fixture.questions[0]!,
          explanation: "  ## Background\n\nPostgres already holds the **sessions**.  ",
          images: ["/home/me/shots/load test.png", "/home/me/shots/a[1].jpg"],
        },
      ],
    };
    delete (withMedia as { amendNote?: string }).amendNote;
    expect(buildDiscussMessage(withMedia, "")).toBe(
      `討論問題 req-7（修訂 1），來自對話 thread-web：Fix the web build

問題 1/1（id：db，單選）：Database
Which database should the cache use?
選項：
- Postgres：The main server
- MySQL（value：mysql）：The old server

詳細說明：
## Background

Postgres already holds the **sessions**.

附圖：
![load test.png](</home/me/shots/load test.png>)
![a\\[1\\].jpg](</home/me/shots/a[1].jpg>)

answers 用的題目 id：db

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
      `討論問題 req-7（修訂 1），來自對話 thread-web：Fix the web build

問題 1/1（id：db，單選）：Database
Which database should the cache use?
選項：
- Postgres：The main server
- MySQL（value：mysql）：The old server

answers 用的題目 id：db

${PROCEDURE}`,
    );
  });
});
