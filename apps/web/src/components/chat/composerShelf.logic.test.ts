import { describe, expect, it } from "vite-plus/test";

import { composerShelfItems } from "./composerShelf.logic";

const items = [
  { id: "open-questions", variant: "info" },
  { id: "held-composer-send", variant: "info" },
  { id: "offline", group: "environment", variant: "error" },
  { id: "fresh-session", variant: "info" },
  { id: "reconnected", group: "environment", variant: "info" },
] as const;

describe("composerShelfItems", () => {
  it("keeps every banner while no question card is open", () => {
    expect(composerShelfItems(items, false)).toBe(items);
  });

  it("keeps the open-questions line next to a question card", () => {
    expect(composerShelfItems(items, true).map((item) => item.id)).toEqual([
      "open-questions",
      "held-composer-send",
      "offline",
    ]);
  });
});
