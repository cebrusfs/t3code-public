import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  storeServedToolOutputImages,
  stripUnservedToolOutputImageBytes,
} from "./toolOutputImageBytes.ts";

const PNG_BYTES = 3_000;
const PNG_BASE64 = Buffer.alloc(PNG_BYTES, 7).toString("base64");
const PADDED_BASE64 = Buffer.alloc(PNG_BYTES + 1, 9).toString("base64");

const now = DateTime.makeUnsafe("2026-10-06T00:00:00.000Z");

const itemBase = {
  id: TurnItemId.make("turn-item:tool"),
  threadId: ThreadId.make("thread:tool"),
  runId: null,
  nodeId: NodeId.make("node:tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

function toolItem(
  output: unknown,
  toolName = "Read",
  viewedImagePath?: string,
): OrchestrationV2TurnItem {
  return {
    ...itemBase,
    type: "dynamic_tool",
    toolName,
    input: { file_path: "/tmp/shot.png" },
    output,
    ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
  };
}

function outputOf(item: OrchestrationV2TurnItem): unknown {
  return item.type === "dynamic_tool" ? item.output : undefined;
}

describe("stripUnservedToolOutputImageBytes", () => {
  it("replaces the base64 of Claude's structured Read result with its measured size", () => {
    const item = toolItem({
      type: "image",
      file: {
        base64: PNG_BASE64,
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
      },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      type: "image",
      file: {
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
        sizeBytes: PNG_BYTES,
      },
    });
  });

  it("keeps the screenshots a tool-output-image asset serves", () => {
    const claudeImage = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    };
    const mcpImage = { type: "image", data: PADDED_BASE64, mimeType: "image/jpeg" };
    const item = toolItem(
      { content: [{ type: "text", text: "captured" }, claudeImage, mcpImage] },
      "mcp__t3-code__device_screenshot",
    );

    const stripped = stripUnservedToolOutputImageBytes(item);

    expect(stripped).toBe(item);
    expect(toolOutputImages(outputOf(stripped))).toEqual([
      { mimeType: "image/png", data: PNG_BASE64 },
      { mimeType: "image/jpeg", data: PADDED_BASE64 },
    ]);
  });

  it("keeps the image an MCP app receives in its tool result", () => {
    const panelImage = { type: "image", mimeType: "image/png", data: PNG_BASE64 };
    const item = toolItem(
      {
        t3McpApp: {
          attachmentId: "mcp-app-html",
          server: "grafana",
          tool: "get_panel_image",
          resourceUri: "ui://mcp-grafana/panel-viewer.html",
        },
        result: {
          content: [panelImage, { type: "text", text: "http://localhost:3000/d/abc?viewPanel=1" }],
          structuredContent: { deeplink: "http://localhost:3000/d/abc?viewPanel=1" },
        },
      },
      "mcp__grafana__get_panel_image",
    );

    const stripped = stripUnservedToolOutputImageBytes(item);

    expect(stripped).toBe(item);
  });

  it("strips every image body when viewedImagePath previews Claude's Read result", () => {
    const item = toolItem(
      {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
        ],
        structuredContent: {
          type: "image",
          file: { base64: PADDED_BASE64, type: "image/png", originalSize: PNG_BYTES + 1 },
        },
      },
      "Read",
      "/repo/shot.png",
    );

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", sizeBytes: PNG_BYTES },
        },
      ],
      structuredContent: {
        type: "image",
        file: { type: "image/png", originalSize: PNG_BYTES + 1, sizeBytes: PNG_BYTES + 1 },
      },
    });
  });

  it.each([["a non-image path", "/repo/notes.txt"]])(
    "keeps served images when viewedImagePath is %s",
    (_, viewedImagePath) => {
      const item = toolItem(
        { content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] },
        "Read",
        viewedImagePath,
      );

      expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
    },
  );

  it("keeps image fields whose value is not a base64 body", () => {
    const item = toolItem({
      nested: {
        byId: { type: "image", data: "asset-id-42" },
        svg: {
          mimeType: "image/svg+xml",
          data: `<svg xmlns='http://www.w3.org/2000/svg'>${"<circle r='4'/>".repeat(8)}</svg>`,
        },
        dataUrl: { type: "image", data: `data:image/png;base64,${PNG_BASE64}` },
        remote: { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
        tiny: { type: "image", data: "AA==", mimeType: "image/png" },
        notImage: { mimeType: "application/pdf", data: PNG_BASE64 },
      },
    });

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });
});

describe("storeServedToolOutputImages", () => {
  effectIt.effect("drops attachment ids the provider put in its own image blocks", () =>
    Effect.gen(function* () {
      const attachmentId = "other-thread-00000000-0000-4000-8000-000000000001-png";
      for (const data of [undefined, "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4)]) {
        const item = toolItem({
          content: [{ type: "image", mimeType: "image/png", data, attachmentId }],
        });
        const stored = stripUnservedToolOutputImageBytes(yield* storeServedToolOutputImages(item));
        expect(
          toolOutputImages(stored.type === "dynamic_tool" ? stored.output : null)[0]?.attachmentId,
        ).toBeUndefined();
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "tool-output-images-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  effectIt.effect("keeps an image inline until a retried write stores all of its bytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let failNextWrite = true;
      const faultyFs = {
        ...fs,
        writeFile: (filePath: string, content: Uint8Array) =>
          failNextWrite
            ? fs.writeFile(filePath, content.subarray(0, 10)).pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "writeFile",
                      description: "ENOSPC",
                    }),
                  ),
                ),
              )
            : fs.writeFile(filePath, content),
      } satisfies FileSystem.FileSystem;
      const item = toolItem({
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
        ],
      });
      const store = storeServedToolOutputImages(item).pipe(
        Effect.provideService(FileSystem.FileSystem, faultyFs),
      );

      expect(yield* store).toBe(item);
      failNextWrite = false;
      const stored = yield* store;
      const [image] = toolOutputImages(stored.type === "dynamic_tool" ? stored.output : null);
      const config = yield* ServerConfig.ServerConfig;
      const bytes = yield* fs.readFile(`${config.attachmentsDir}/${image?.attachmentId}.png`);
      expect(Buffer.from(bytes).toString("base64")).toBe(PNG_BASE64);
      expect((yield* fs.readDirectory(config.attachmentsDir)).length).toBe(1);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "tool-output-images-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  effectIt.live("marks a stored image as fresh when a tool returns it again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const item = toolItem({
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
        ],
      });
      const first = yield* storeServedToolOutputImages(item);
      const [image] = toolOutputImages(first.type === "dynamic_tool" ? first.output : null);
      const filePath = `${config.attachmentsDir}/${image?.attachmentId}.png`;
      const old = DateTime.toDateUtc(DateTime.makeUnsafe("2020-01-01T00:00:00.000Z"));
      yield* fs.utimes(filePath, old, old);

      yield* storeServedToolOutputImages(item);

      const info = yield* fs.stat(filePath);
      const mtime = info.mtime._tag === "Some" ? info.mtime.value.getTime() : 0;
      expect(mtime).toBeGreaterThan(old.getTime());
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "tool-output-images-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
