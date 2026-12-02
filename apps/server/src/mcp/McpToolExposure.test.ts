import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpToolExposure from "./McpToolExposure.ts";

const exposure = McpToolExposure.make(
  () => [],
  () => Effect.void,
);

// An agent must know t3_question before it has a question; a search would come too late.
it("lists t3_question before any search in both deferring modes", () => {
  assert.isTrue(exposure.isListed("session", "t3_question", "deferred"));
  assert.isTrue(exposure.isListed("session", "t3_question", "deferred-proxy"));
  assert.isFalse(exposure.isListed("session", "t3_pending_request", "deferred"));
  assert.isFalse(exposure.isListed("session", "t3_pending_request", "deferred-proxy"));
});
