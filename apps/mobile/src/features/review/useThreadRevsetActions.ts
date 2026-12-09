import {
  offersThreadRevset,
  THREAD_REVSET_AGENT_PROMPT,
  THREAD_REVSET_EXAMPLE,
  threadVcsScopeFromInput,
} from "@t3tools/client-runtime/state/vcs";
import { MessageId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../state/use-thread-selection";
import { vcsEnvironment } from "../../state/vcs";

/** Choose, edit, clear, or ask the agent for the selected thread's jj revset. */
export function useThreadRevsetActions(options: {
  /** After a revset is saved, so the review can show it. */
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const { selectedThread } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata);
  const startTurn = useAtomCommand(threadEnvironment.startTurn);
  const status = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const vcsScope = selectedThread?.vcsScope ?? null;
  if (selectedThread === null || !offersThreadRevset(status.data, vcsScope)) return null;

  const save = (text: string) => {
    const scope = threadVcsScopeFromInput(text);
    if (scope === undefined) {
      Dialog.alert(gt`Enter a revset that does not start with a dash.`);
      return;
    }
    void updateMetadata({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id, vcsScope: scope },
    }).then((result) => {
      if (result._tag === "Success" && scope !== null) options.onSaved();
    });
  };

  return {
    revset: vcsScope?.revset ?? null,
    choose: () =>
      Dialog.prompt({
        title: gt`Thread revset`,
        message: gt`The jj revisions that hold this thread's work. Leave it empty to clear the revset.`,
        placeholder: THREAD_REVSET_EXAMPLE,
        initialValue: vcsScope?.revset ?? "",
        confirmText: gt({ context: "verb" })`Save`,
        onConfirm: save,
      }),
    askAgent: () =>
      void startTurn({
        environmentId: selectedThread.environmentId,
        input: {
          creationSource: "mobile",
          threadId: selectedThread.id,
          message: {
            messageId: MessageId.make(uuidv4()),
            role: "user",
            text: THREAD_REVSET_AGENT_PROMPT,
            attachments: [],
          },
          runtimeMode: selectedThread.runtimeMode,
          interactionMode: selectedThread.interactionMode,
          dispatchMode: "queue",
          createdAt: new Date().toISOString(),
        },
      }),
  };
}
