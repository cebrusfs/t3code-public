import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import { ThreadId } from "@t3tools/contracts";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { describe, expect, it } from "vite-plus/test";

import { questionImageMarkdown, questionImageSource } from "./questionMedia";

// Paths that Markdown image resolution would split, decode or end early without encoding.
const paths = [
  "/tmp/bug#42.png",
  "/tmp/what?.png",
  "/tmp/100%20.png",
  "/tmp/50%.png",
  "/tmp/two\nlines.png",
  "/tmp/carriage\rreturn.png",
  "/home/me/shots/load test.png",
];

describe("questionImageSource", () => {
  it.each(paths)("resolves %j to the same image file", (path) => {
    const source = questionImageSource(path);

    expect(classifyMarkdownImageSource(source)).toEqual({ _tag: "WorkspaceFile", path });
    expect(mediaKindFromPath(source)).toBe("image");
  });

  it.each(paths)("the card asks for %j itself", (path) => {
    const image = resolveViewedImageAsset(path, { threadId: ThreadId.make("thread") });

    expect(image?.resource).toMatchObject({ path });
  });
});

describe("questionImageMarkdown", () => {
  it("escapes what would end the destination or the alt text", () => {
    expect(questionImageMarkdown("/tmp/a[1]<b>.png")).toBe(
      "![a\\[1\\]<b>.png](</tmp/a[1]\\<b\\>.png>)",
    );
    expect(questionImageMarkdown("/tmp/bug#42.png")).toBe("![bug#42.png](</tmp/bug%2342.png>)");
    expect(questionImageMarkdown("/tmp/two\nlines.png")).toBe(
      "![two lines.png](</tmp/two%0Alines.png>)",
    );
  });
});
