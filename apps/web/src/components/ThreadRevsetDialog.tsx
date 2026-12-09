import { useId, useState } from "react";
import { T, useGT } from "gt-react";
import { BotIcon } from "lucide-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  THREAD_REVSET_AGENT_PROMPT,
  THREAD_REVSET_EXAMPLE,
  threadVcsScopeFromInput,
} from "@t3tools/client-runtime/state/vcs";

import { newMessageId } from "../lib/utils";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export function ThreadRevsetDialog(props: {
  readonly thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "vcsScope" | "runtimeMode" | "interactionMode"
  >;
  /** After a revset is saved, so the view can show it. */
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const { thread, onClose } = props;
  const gt = useGT();
  const id = useId();
  const current = thread.vcsScope?.revset ?? "";
  const [text, setText] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);

  const save = async (vcsScope: ReturnType<typeof threadVcsScopeFromInput>) => {
    if (vcsScope === undefined) {
      setError(gt`Enter a revset that does not start with a dash.`);
      return;
    }
    setPending(true);
    const result = await updateMetadata({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, vcsScope },
    });
    setPending(false);
    if (result._tag !== "Success") return;
    if (vcsScope !== null) props.onSaved();
    onClose();
  };

  const askAgent = async () => {
    setPending(true);
    const result = await startTurn({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: THREAD_REVSET_AGENT_PROMPT,
          attachments: [],
        },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      },
    });
    setPending(false);
    if (result._tag === "Success") onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save(threadVcsScopeFromInput(text));
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Thread revset</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                The jj revisions that hold this thread&apos;s work. Changes shows them as one diff,
                so a thread in a megamerge shows only its own stack.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-revset`}>
                <T>Revset</T>
              </Label>
              <Input
                nativeInput
                id={`${id}-revset`}
                autoFocus
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                placeholder={THREAD_REVSET_EXAMPLE}
                value={text}
                onChange={(event) => {
                  setText(event.target.value);
                  setError(null);
                }}
              />
              {error ? (
                <p role="alert" className="text-destructive text-xs">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost-muted"
              className="sm:mr-auto"
              disabled={pending}
              onClick={() => void askAgent()}
            >
              <BotIcon />
              <T>Ask the agent</T>
            </Button>
            {current ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => void save(null)}
              >
                <T context="remove the thread's revset">Clear</T>
              </Button>
            ) : null}
            <Button type="submit" disabled={pending || text.trim().length === 0}>
              <T context="verb">Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
