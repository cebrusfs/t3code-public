import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as JjProcess from "../src/vcs/JjProcess.ts";

export const layerWithoutJj = Layer.succeed(JjProcess.JjProcess, {
  availability: Effect.succeed({ status: "missing" as const }),
  run: () => Effect.die("Unexpected jj command in a Git-only test"),
});
