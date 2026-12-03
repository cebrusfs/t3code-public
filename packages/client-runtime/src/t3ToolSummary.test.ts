import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import { describe, expect, it } from "vite-plus/test";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: T3ToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeT3ToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeT3ToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeT3ToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeT3ToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });

  it("keeps a t3_question ask with a long explanation and images to one short label", () => {
    const question = {
      header: "Layout",
      question: "Which layout?",
      explanation: "Background. ".repeat(600),
      images: ["/tmp/before.png", "/tmp/after.png"],
    };
    const result = {
      requests: [{ requestId: "t3-question:m:1", header: "Layout", status: "pending" }],
    };

    expect(
      summarizeT3ToolCalls("question-ask", [
        completed({ action: "ask", questions: [question] }, result),
      ]),
    ).toEqual({ label: "Asked 1 question", failedCount: 0 });
    expect(compactT3McpToolOutput("t3-code.t3_question", result)).toEqual({
      requests: [{ requestId: "t3-question:m:1" }],
    });
  });

  it("counts each question of a t3_question ask once, also across a retry", () => {
    const questions = [{ header: "A" }, { header: "B" }, { header: "C" }];
    const result = {
      requests: [
        { requestId: "t3-question:k:1", header: "A", status: "pending" },
        { requestId: "t3-question:k:2", header: "B", status: "pending" },
        { requestId: "t3-question:k:3", header: "C", status: "pending" },
      ],
    };
    const ask = completed({ action: "ask", questions }, result);
    // The compact form a thread item stores keeps only the ids.
    const stored = completed(
      { action: "ask", questions },
      compactT3McpToolOutput("t3-code.t3_question", result),
    );

    expect(summarizeT3ToolCalls("question-ask", [ask]).label).toBe("Asked 3 questions");
    expect(summarizeT3ToolCalls("question-ask", [stored]).label).toBe("Asked 3 questions");
    expect(summarizeT3ToolCalls("question-ask", [ask, stored]).label).toBe("Asked 3 questions");
    expect(
      summarizeT3ToolCalls("question-ask", [
        ask,
        completed(
          { action: "ask", questions: [{ header: "D" }] },
          {
            requests: [{ requestId: "t3-question:other:1", header: "D", status: "pending" }],
          },
        ),
      ]).label,
    ).toBe("Asked 4 questions");
    expect(
      summarizeT3ToolCalls("question-ask", [
        { input: { action: "ask", questions }, output: undefined, outcome: "unfinished" },
      ]).label,
    ).toBe("Tried to ask 3 questions");
  });
});
