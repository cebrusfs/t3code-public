import { describe, expect, it } from "@effect/vitest";

import { t3QuestionAnswerBlock, t3QuestionDismissedBlock } from "./t3QuestionMessages.ts";

const layout = {
  header: "Layout",
  question: "  Tabs or one long page?  ",
  options: [
    { label: "Tabs", description: "One tab per group" },
    { label: "Long page", description: "Everything on one page", value: "long" },
  ],
};

const block = (
  answer: string | ReadonlyArray<string> | undefined,
  attachmentCount = 0,
  question = layout,
) => t3QuestionAnswerBlock({ requestId: "t3-question:mcp:a:1", question, answer, attachmentCount });

describe("t3QuestionAnswerBlock", () => {
  it("marks a picked option", () => {
    expect(block("Tabs")).toBe(`<question_answer request_id="t3-question:mcp:a:1" header="Layout">
<question>
Tabs or one long page?
</question>
<answer kind="option">Tabs</answer>
</question_answer>`);
    // An option's value counts as the option.
    expect(block("long")).toContain(`<answer kind="option">long</answer>`);
  });

  it("marks typed text that matches no option", () => {
    expect(block("  Tabs on desktop, one page on a phone  ")).toBe(
      `<question_answer request_id="t3-question:mcp:a:1" header="Layout">
<question>
Tabs or one long page?
</question>
<answer kind="text">Tabs on desktop, one page on a phone</answer>
</question_answer>`,
    );
  });

  it("lists two picked options of a multi-select question, one per line", () => {
    expect(block(["Tabs", "Long page"])).toBe(
      `<question_answer request_id="t3-question:mcp:a:1" header="Layout">
<question>
Tabs or one long page?
</question>
<answer kind="options">Tabs
Long page</answer>
</question_answer>`,
    );
  });

  it("marks a multi-select question with nothing selected", () => {
    expect(block([])).toBe(`<question_answer request_id="t3-question:mcp:a:1" header="Layout">
<question>
Tabs or one long page?
</question>
<answer kind="none"></answer>
</question_answer>`);
  });

  it("marks an answer of attachments only, and counts attachments on any answer", () => {
    expect(block("", 2)).toBe(
      `<question_answer request_id="t3-question:mcp:a:1" header="Layout" attachments="2">
<question>
Tabs or one long page?
</question>
<answer kind="attachment"></answer>
</question_answer>`,
    );
    expect(block([], 1)).toContain(`<answer kind="attachment"></answer>`);
    expect(block("Tabs", 1)).toBe(
      `<question_answer request_id="t3-question:mcp:a:1" header="Layout" attachments="1">
<question>
Tabs or one long page?
</question>
<answer kind="option">Tabs</answer>
</question_answer>`,
    );
  });

  it("calls a list with a typed entry text", () => {
    expect(block(["Tabs", "Both, as a setting"])).toContain(
      `<answer kind="text">Tabs\nBoth, as a setting</answer>`,
    );
  });

  it("escapes text that would end the block early", () => {
    expect(
      block("Use </answer> & then <b>stop</b>", 0, {
        ...layout,
        header: 'Say "A & B"',
        question: "Is 1 < 2 & 3 > 2?",
      }),
    ).toBe(`<question_answer request_id="t3-question:mcp:a:1" header="Say &quot;A &amp; B&quot;">
<question>
Is 1 &lt; 2 &amp; 3 &gt; 2?
</question>
<answer kind="text">Use &lt;/answer&gt; &amp; then &lt;b&gt;stop&lt;/b&gt;</answer>
</question_answer>`);
  });
});

describe("attribute line breaks", () => {
  it("keeps the opening tag on one line", () => {
    expect(
      t3QuestionDismissedBlock({ requestId: "t3-question:mcp:a:3", headers: ["Two\r\nlines"] }),
    ).toBe(`<question_dismissed request_id="t3-question:mcp:a:3" header="Two&#13;&#10;lines">
The user dismissed this question without an answer. Use your own judgment and do not ask it again.
</question_dismissed>`);
    expect(block("Tabs", 0, { ...layout, header: "Line\nbreak" }).split("\n")[0]).toBe(
      '<question_answer request_id="t3-question:mcp:a:1" header="Line&#10;break">',
    );
  });
});

describe("t3QuestionDismissedBlock", () => {
  it("names the request and its header", () => {
    expect(t3QuestionDismissedBlock({ requestId: "t3-question:mcp:a:2", headers: ["Size <S>"] }))
      .toBe(`<question_dismissed request_id="t3-question:mcp:a:2" header="Size &lt;S&gt;">
The user dismissed this question without an answer. Use your own judgment and do not ask it again.
</question_dismissed>`);
  });
});
