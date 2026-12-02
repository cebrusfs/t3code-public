import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type QuestionListItem,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { InboxIcon, MessageCircleQuestionIcon, MessagesSquareIcon } from "lucide-react";
import { memo, useRef, useState } from "react";

import { isElectron } from "~/env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { ComposerBanner } from "../chat/ComposerBanner";
import { PendingUserInputCard } from "../chat/PendingUserInputCard";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  groupOpenQuestions,
  hasQuestionDraft,
  isQuestionUpdatedError,
  pruneDraftForRevision,
  questionCardPrompt,
  type QuestionSource,
  type QuestionThreadGroup,
} from "./questions.logic";
import { buildDiscussMessage, buildNewInboxMessage } from "./inbox.logic";
import { useOpenQuestionSources } from "./useOpenQuestions";
import { useInboxSend } from "./useQuestionInbox";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};

/** The route page: the open questions of every connected environment. */
export function QuestionsPage() {
  const sources = useOpenQuestionSources();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
            <T>Questions</T>
          </h1>
          <NewInboxButton sources={sources} />
        </WorkspacePageHeader>
        <QuestionsView sources={sources} />
      </div>
    </SidebarInset>
  );
}

/** Open questions grouped by thread, oldest first. */
export function QuestionsView({ sources }: { readonly sources: ReadonlyArray<QuestionSource> }) {
  const gt = useGT();
  const groups = groupOpenQuestions(sources);
  const loading = groups.length === 0 && sources.some((source) => source.result._tag === "Initial");
  if (groups.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        {loading ? (
          <p className="text-sm text-muted-foreground" role="status">
            <T>Loading questions…</T>
          </p>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <MessageCircleQuestionIcon />
              </EmptyMedia>
              <EmptyTitle>{gt`No open questions`}</EmptyTitle>
              <EmptyDescription>
                {gt`When an agent asks a question that does not stop its work, it shows here until you answer it.`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-3 py-4 sm:px-6 sm:py-6">
        {groups.map((group) => (
          <QuestionThreadSection key={group.key} group={group} />
        ))}
      </div>
    </div>
  );
}

/**
 * Opens the next numbered inbox of today. It goes to the environment of the oldest open
 * question where the user can operate, else to the primary environment, else to any
 * environment where the user can operate.
 */
export function NewInboxButton({ sources }: { readonly sources: ReadonlyArray<QuestionSource> }) {
  const gt = useGT();
  const send = useInboxSend();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const open = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    const error = await send({
      preferred: groupOpenQuestions(sources).map((group) => ({
        environmentId: group.environmentId,
        projectId: group.projectId,
      })),
      text: buildNewInboxMessage(),
      newInbox: true,
    });
    inFlight.current = false;
    setBusy(false);
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not open a new inbox`,
        description: error,
      });
    }
  };
  return (
    <Button
      size="sm"
      variant="outline"
      className="shrink-0"
      disabled={busy}
      onClick={() => void open()}
    >
      <InboxIcon aria-hidden />
      {gt`New inbox`}
    </Button>
  );
}

function QuestionAge({ createdAt }: { readonly createdAt: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return formatRelativeTimeLabel(createdAt, m, Date.parse(`${nowMinute}:00.000Z`));
}

const QuestionThreadSection = memo(function QuestionThreadSection({
  group,
}: {
  readonly group: QuestionThreadGroup;
}) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(group.environmentId));
  const provider = providers.find((entry) => entry.instanceId === group.providerInstanceId);
  const providerName = provider?.displayName ?? provider?.driver ?? group.providerInstanceId;
  return (
    <section className="flex min-w-0 flex-col gap-2" data-testid="question-thread">
      <header className="flex min-w-0 flex-col gap-0.5 px-1">
        {group.projectTitle === null ? null : (
          <span className="truncate text-xs text-muted-foreground">{group.projectTitle}</span>
        )}
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: group.environmentId, threadId: group.threadId }}
          className="min-w-0 truncate text-sm font-medium text-foreground underline-offset-2 hover:underline"
        >
          {group.threadTitle}
        </Link>
        {/* A long model name truncates; the age wraps to its own line and stays visible. */}
        <span className="flex min-w-0 flex-wrap gap-x-1 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {providerName} · {group.model}
          </span>
          <span className="shrink-0">
            · <QuestionAge createdAt={new Date(group.oldestAt).toISOString()} />
          </span>
        </span>
      </header>
      {group.questions.map((item) => (
        <QuestionCard
          key={item.requestId}
          environmentId={group.environmentId}
          projectId={group.projectId}
          item={item}
        />
      ))}
    </section>
  );
});

/** One open question with its own draft. A changed item re-renders only its own card. */
const QuestionCard = memo(function QuestionCard({
  environmentId,
  projectId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly item: QuestionListItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  // Both go through the operate check, like the composer's answer.
  const dismiss = useOrchestrationCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const sendToInbox = useInboxSend();
  const [discussing, setDiscussing] = useState(false);
  const [remark, setRemark] = useState("");
  const discussInFlight = useRef(false);
  const [drafts, setDrafts] = useState(NO_DRAFTS);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [seenRevision, setSeenRevision] = useState(item.revision);
  const [updated, setUpdated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const prompt = questionCardPrompt(item);
  // An amend while the user has a draft: say so, and drop the picks of options that are gone.
  if (item.revision !== seenRevision) {
    setSeenRevision(item.revision);
    if (hasQuestionDraft(drafts)) {
      setUpdated(true);
      setDrafts(pruneDraftForRevision(prompt.questions, drafts));
    }
    setQuestionIndex(Math.min(questionIndex, Math.max(prompt.questions.length - 1, 0)));
  }
  const answers = seedUserInputDraftAnswers(prompt.questions, drafts);
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const threadRef = { environmentId, threadId: item.threadId };

  const toggleOption = (questionId: string, optionValue: string) => {
    const question = prompt.questions.find((entry) => entry.id === questionId);
    if (question === undefined) return false;
    setDrafts((existing) => ({
      ...existing,
      [questionId]: togglePendingUserInputOptionSelection(
        question,
        existing[questionId],
        optionValue,
      ),
    }));
    return true;
  };
  const changeCustomAnswer = (value: string) => {
    if (activeQuestion === null) return;
    setDrafts((existing) => ({
      ...existing,
      [activeQuestion.id]: setPendingUserInputCustomAnswer(
        activeQuestion,
        existing[activeQuestion.id],
        value,
      ),
    }));
  };
  // A pick moves to the next question. The last one waits for Submit.
  const advance = () => {
    if (!progress.isLastQuestion && progress.canAdvance)
      setQuestionIndex(progress.questionIndex + 1);
  };
  const submit = async () => {
    const resolved = buildPendingUserInputAnswers(prompt.questions, answers);
    if (resolved === null || busy) return;
    setBusy(true);
    setError(null);
    const result = await respond({
      environmentId,
      input: {
        threadId: item.threadId,
        requestId: item.requestId,
        answers: resolved,
        expectedRevision: item.revision,
      },
    });
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const message = thrownErrorMessage(squashAtomCommandFailure(result), m);
    if (isQuestionUpdatedError(message)) {
      // The list shows the new revision; the draft keeps only what still fits it.
      setUpdated(true);
      setError(m(msg("The agent changed this question. Check it and submit again.")));
      return;
    }
    setError(message ?? m(msg("Failed to submit user input.")));
  };
  const dismissQuestion = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await dismiss({
      environmentId,
      input: { threadId: item.threadId, requestId: item.requestId },
    });
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Failed to dismiss the question.")),
    );
  };

  const discuss = async () => {
    // A ref, not `busy`: a double click arrives before the re-render that disables Send.
    if (discussInFlight.current) return;
    discussInFlight.current = true;
    setBusy(true);
    setError(null);
    const failure = await sendToInbox({
      preferred: [{ environmentId, projectId }],
      text: buildDiscussMessage(item, remark),
    });
    discussInFlight.current = false;
    setBusy(false);
    if (failure !== null) setError(failure);
  };

  const notice = updated ? (
    <div className="flex min-w-0 flex-wrap items-center gap-2 pt-0.5 pb-1.5" role="status">
      <Badge variant="info">{gt({ context: "an agent changed its question" })`Updated`}</Badge>
      {item.amendNote ? (
        <span className="min-w-0 text-xs text-muted-foreground wrap-anywhere">
          {item.amendNote}
        </span>
      ) : null}
    </div>
  ) : null;

  return (
    // The banner root sets the icon column and type scale that the card's rows use.
    <ComposerBanner.Root
      detached
      variant="info"
      data-testid="question-card"
      data-request-id={item.requestId}
    >
      <PendingUserInputCard
        prompt={prompt}
        cwd={undefined}
        threadRef={threadRef}
        disabled={!canOperate}
        isResponding={busy}
        answers={answers}
        questionIndex={progress.questionIndex}
        onToggleOption={toggleOption}
        onAdvance={advance}
        digitShortcuts={false}
        scrollOptions={false}
        notice={notice}
      >
        <div className="flex min-w-0 flex-col gap-2 ps-11 pe-4 pt-1 pb-3 sm:ps-10.5">
          {activeQuestion !== null && activeQuestion.allowCustomAnswer !== false ? (
            <Textarea
              size="sm"
              rows={1}
              value={progress.customAnswer}
              onChange={(event) => changeCustomAnswer(event.target.value)}
              placeholder={gt`Or type your own answer`}
              aria-label={gt`Your own answer`}
              disabled={busy || !canOperate}
            />
          ) : null}
          {canOperate ? null : (
            <p className="text-xs text-muted-foreground">
              {gt`This connection cannot change threads or projects.`}
            </p>
          )}
          {error === null ? null : (
            <p className="text-xs text-destructive-foreground wrap-anywhere" role="alert">
              {error}
            </p>
          )}
          {discussing && canOperate ? (
            <div className="flex min-w-0 items-end gap-2">
              <Textarea
                size="sm"
                rows={1}
                className="min-w-0 flex-1"
                value={remark}
                onChange={(event) => setRemark(event.target.value)}
                placeholder={gt`What do you want to discuss?`}
                aria-label={gt`What do you want to discuss?`}
                disabled={busy}
                autoFocus
              />
              <Button variant="outline" disabled={busy} onClick={() => void discuss()}>
                {gt`Send`}
              </Button>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {canOperate ? (
              <Button
                variant="ghost"
                className="me-auto"
                aria-expanded={discussing}
                disabled={busy}
                onClick={() => setDiscussing((open) => !open)}
              >
                <MessagesSquareIcon aria-hidden />
                {gt`Discuss`}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              disabled={busy || !canOperate}
              onClick={() => void dismissQuestion()}
            >
              {gt`Dismiss`}
            </Button>
            {progress.questionIndex > 0 ? (
              <Button
                variant="outline"
                disabled={busy || !canOperate}
                onClick={() => setQuestionIndex(progress.questionIndex - 1)}
              >
                {gt`Back`}
              </Button>
            ) : null}
            {progress.isLastQuestion ? (
              <Button
                disabled={busy || !canOperate || !progress.isComplete}
                onClick={() => void submit()}
              >
                {gt`Submit`}
              </Button>
            ) : (
              <Button
                disabled={busy || !canOperate || !progress.canAdvance}
                onClick={() => setQuestionIndex(progress.questionIndex + 1)}
              >
                {gt`Next`}
              </Button>
            )}
          </div>
        </div>
      </PendingUserInputCard>
    </ComposerBanner.Root>
  );
});
