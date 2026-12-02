import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { composerTargetKey, useComposerDraftStore } from "../../composerDraftStore";
import {
  addPreparingComposerImages,
  cancelHeldComposerSend,
  cancelPreparingComposerImages,
  holdComposerSend,
  getPreparingComposerImages,
  joinPreparedImagesToDraft,
  movedPreparingImageThread,
  movePreparingComposerImagesToThread,
  removePreparingComposerImages,
  returnPreparingComposerImagesFromThread,
  trackRunningShellCommand,
  watchComposerSendEdits,
} from "./preparingComposerImages";

function preparingImage(id: string) {
  return { id, name: `${id}.png`, file: new File(["png"], `${id}.png`), hidden: false };
}

it("holds a message send until its images join the draft, and cancels on edit, cancel, or new paste", async () => {
  const draftTarget = scopeThreadRef(EnvironmentId.make("environment-held"), ThreadId.make("held"));
  const target = composerTargetKey(draftTarget);
  const drafts = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(target);
      drafts.clearComposerContent(draftTarget);
    },
  };
  drafts.setPrompt(draftTarget, "check");
  expect(holdComposerSend(draftTarget)).toBeNull();

  // Two pastes compress separately; the first joining the draft is not an edit.
  addPreparingComposerImages(target, [preparingImage("first")]);
  addPreparingComposerImages(target, [preparingImage("second")]);
  const held = holdComposerSend(draftTarget);
  await expect(holdComposerSend(draftTarget)).resolves.toEqual({ status: "cancelled" });
  removePreparingComposerImages(target, new Set(["first"]));
  joinPreparedImagesToDraft(() => drafts.setPrompt(draftTarget, "check first"));
  removePreparingComposerImages(target, new Set(["second"]));
  await expect(held).resolves.toEqual({ status: "ready" });

  for (const cancel of [
    () => drafts.setPrompt(draftTarget, "check again"),
    () =>
      drafts.setProviderModelOptions(draftTarget, ProviderDriverKind.make("codex"), [
        { id: "reasoningEffort", value: "high" },
      ]),
    () => cancelHeldComposerSend(target),
    () => addPreparingComposerImages(target, [preparingImage("added-mid-wait")]),
    () => {
      addPreparingComposerImages("question-answer", [preparingImage("set-aside")]);
      movePreparingComposerImagesToThread("question-answer", draftTarget);
    },
    () => removePreparingComposerImages(target, new Set(["later"]), { cancelSubmission: true }),
  ]) {
    addPreparingComposerImages(target, [preparingImage("later")]);
    const cancelled = holdComposerSend(draftTarget);
    cancel();
    await expect(cancelled).resolves.toEqual({ status: "cancelled" });
    cancelPreparingComposerImages(target);
  }
});

it("distinguishes draft edits from attachment progress while routing a send", () => {
  const environmentId = EnvironmentId.make("environment-routing");
  const draftTarget = scopeThreadRef(environmentId, ThreadId.make("routing"));
  const target = composerTargetKey(draftTarget);
  const drafts = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(target);
      drafts.clearComposerContent(draftTarget);
    },
  };
  const file = new File(["text"], "notes.txt", { type: "text/plain" });
  drafts.setPrompt(draftTarget, "read these");
  const setEffort = (value: string) =>
    drafts.setProviderModelOptions(draftTarget, ProviderDriverKind.make("codex"), [
      { id: "reasoningEffort", value },
    ]);
  setEffort("medium");
  const finishSameEffortSend = watchComposerSendEdits(draftTarget);
  setEffort("medium");
  expect(finishSameEffortSend()).toBe("ready");

  drafts.addFiles(draftTarget, [
    { type: "file", id: "notes", name: file.name, mimeType: file.type, sizeBytes: file.size, file },
  ]);
  const image = preparingImage("submitted");
  addPreparingComposerImages(target, [image]);
  const finishUnchangedSend = watchComposerSendEdits(draftTarget);
  drafts.setPrompt(draftTarget, drafts.getComposerDraft(draftTarget)!.prompt);
  drafts.setFileUpload(draftTarget, "notes", environmentId, "uploaded-notes");
  joinPreparedImagesToDraft(() =>
    drafts.addImages(draftTarget, [
      {
        type: "image",
        id: image.id,
        name: image.name,
        mimeType: "image/png",
        sizeBytes: image.file.size,
        previewUrl: URL.createObjectURL(image.file),
        file: image.file,
      },
    ]),
  );
  removePreparingComposerImages(target, new Set([image.id]));
  expect(finishUnchangedSend()).toBe("ready");

  for (const edit of [
    () => drafts.setPrompt(draftTarget, "replacement"),
    () => setEffort("high"),
    () => addPreparingComposerImages(target, [preparingImage("unsubmitted")]),
  ]) {
    const finishEditedSend = watchComposerSendEdits(draftTarget);
    edit();
    expect(finishEditedSend()).toBe("edited");
  }

  const finishCancelledSend = watchComposerSendEdits(draftTarget);
  drafts.setPrompt(draftTarget, "another edit");
  removePreparingComposerImages(target, new Set(["unsubmitted"]), { cancelSubmission: true });
  expect(finishCancelledSend()).toBe("attachments-cancelled");
});

it("returns images set aside while preparing so they finish in the answer again", () => {
  const thread = scopeThreadRef(EnvironmentId.make("environment-aside"), ThreadId.make("aside"));
  const threadKey = composerTargetKey(thread);
  const answer = "question-answer";
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(answer);
      cancelPreparingComposerImages(threadKey);
    },
  };
  const restored = preparingImage("restored");
  addPreparingComposerImages(answer, [restored]);
  movePreparingComposerImagesToThread(answer, thread);
  addPreparingComposerImages(threadKey, [preparingImage("thread-own")]);

  expect(
    returnPreparingComposerImagesFromThread(thread, answer, new Set(["restored", "thread-own"])),
  ).toEqual(["restored"]);
  expect(getPreparingComposerImages(answer)).toEqual([restored]);
  expect(getPreparingComposerImages(threadKey).map(({ id }) => id)).toEqual(["thread-own"]);
  // Unmarked, its compression joins the answer's draft rather than the thread's.
  expect(movedPreparingImageThread(restored)).toBeUndefined();
});

it("holds a message send until running shell commands and images are done", async () => {
  const draftTarget = scopeThreadRef(
    EnvironmentId.make("environment-shell"),
    ThreadId.make("shell"),
  );
  const target = composerTargetKey(draftTarget);
  const drafts = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(target);
      drafts.clearComposerContent(draftTarget);
    },
  };
  drafts.setPrompt(draftTarget, "why did it fail?");

  const running = (runId: string) => ({
    runId,
    environmentId: draftTarget.environmentId,
    command: "make",
  });
  const finishFirst = trackRunningShellCommand(target, running("run-1"));
  const finishSecond = trackRunningShellCommand(target, running("run-2"));
  addPreparingComposerImages(target, [preparingImage("shot")]);
  const held = holdComposerSend(draftTarget);
  let settled = false;
  void held?.then(() => {
    settled = true;
  });
  finishFirst();
  finishFirst();
  joinPreparedImagesToDraft(() => drafts.setPrompt(draftTarget, "why did it fail? [output]"));
  removePreparingComposerImages(target, new Set(["shot"]));
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
  finishSecond();
  await expect(held).resolves.toEqual({ status: "ready" });
  expect(holdComposerSend(draftTarget)).toBeNull();

  const finishFailed = trackRunningShellCommand(target, running("run-3"));
  const cancelled = holdComposerSend(draftTarget);
  cancelHeldComposerSend(target);
  finishFailed();
  await expect(cancelled).resolves.toEqual({ status: "cancelled" });
});
