import {
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type QuestionListItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { countOpenQuestions, reuseUnchangedQuestions } from "./questions.ts";

function question(requestId: string, fields: Partial<QuestionListItem> = {}): QuestionListItem {
  return {
    requestId: RuntimeRequestId.make(requestId),
    threadId: ThreadId.make("thread"),
    threadTitle: "Thread",
    projectId: ProjectId.make("project"),
    projectTitle: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "gpt",
    createdAt: DateTime.makeUnsafe(0),
    updatedAt: DateTime.makeUnsafe(0),
    revision: 1,
    questions: [],
    responseMode: "message",
    ...fields,
  };
}

describe("reuseUnchangedQuestions", () => {
  it("keeps the objects of unchanged questions and takes changed ones", () => {
    const previous = { questions: [question("a"), question("b")] };
    const amended = question("b", { revision: 2, updatedAt: DateTime.makeUnsafe(5) });
    const next = reuseUnchangedQuestions(previous, {
      questions: [question("a"), amended, question("c")],
    });
    expect(next.questions[0]).toBe(previous.questions[0]);
    expect(next.questions[1]).toBe(amended);
    expect(next.questions.map((item) => item.requestId)).toEqual(["a", "b", "c"]);
  });

  it("returns the previous list when nothing changed", () => {
    const previous = { questions: [question("a")] };
    expect(reuseUnchangedQuestions(previous, { questions: [question("a")] })).toBe(previous);
  });

  it("sees a removed question as a change", () => {
    const previous = { questions: [question("a"), question("b")] };
    expect(reuseUnchangedQuestions(previous, { questions: [question("b")] }).questions).toEqual([
      previous.questions[1],
    ]);
  });
});

describe("countOpenQuestions", () => {
  it("adds the loaded lists and skips failed and loading ones", () => {
    expect(
      countOpenQuestions([
        AsyncResult.success({ questions: [question("a"), question("b")] }),
        AsyncResult.success({ questions: [question("c")] }),
        AsyncResult.initial(true),
        AsyncResult.fail("old server"),
      ]),
    ).toBe(3);
  });
});
