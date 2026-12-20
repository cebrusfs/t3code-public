import { type RuntimeRequestId, type ScopedThreadRef } from "@t3tools/contracts";
import { markdownFieldsDirection, markdownProseDirection, textDirection } from "~/textDirection";
import { useGT } from "gt-react";
import { CheckIcon, MessageCircleQuestionIcon } from "lucide-react";
import {
  memo,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { BackgroundThreadContext } from "./backgroundThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { type PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { cn, isMacPlatform } from "~/lib/utils";
import { isEditableFocused } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { MarkdownDetails } from "./MarkdownDetails";
import ChatMarkdown from "../ChatMarkdown";

export interface PendingUserInputCardProps {
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  /** False when the option could not be taken; the card then neither selects nor advances. */
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onAdvance: () => void;
  /** Shows the dismiss button in the header when the question is dismissible. */
  onDismiss?: ((requestId: RuntimeRequestId) => void) | undefined;
  /** The provider asking, such as "Codex", for the card's heading. */
  providerLabel?: string | null;
  /** Digit keys pick options. Turn it off where several cards share one page. */
  digitShortcuts?: boolean;
  /** Caps the options at a share of the screen and scrolls them. Off where the page scrolls. */
  scrollOptions?: boolean;
  /** Shown above the question text, for example an "Updated" marker. */
  notice?: ReactNode;
  /** Shown below the options, outside their scroll area: for example an answer field and actions. */
  children?: ReactNode;
}

/** One question card: the header, the question text and its options. The composer and the Questions page use it. */
export const PendingUserInputCard = memo(function PendingUserInputCard({
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
  providerLabel = null,
  digitShortcuts = true,
  scrollOptions = true,
  notice,
  children,
}: PendingUserInputCardProps) {
  const gt = useGT();
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = prompt.responseCapability !== "not_resumable";
  const responseDisabled = disabled || isResponding || !canRespond;
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const advance = useStableCallback(onAdvance);
  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    questionId: string;
    optionValue: string;
  } | null>(null);
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  // Keep question identity stable for its shortcut listener.
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const customAnswerActive =
    !activeQuestion?.allowOptionNotes && progress.customAnswer.trim().length > 0;
  // Read before later hooks to preserve the question's compiler cache.
  const draftSelectedOptions = activeQuestion?.options.map(
    (option) =>
      !customAnswerActive && progress.selectedOptionValues.includes(option.value ?? option.label),
  );
  const isCollapsed = collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id;

  if (
    optimisticSingleSelect &&
    activeQuestion &&
    !activeQuestion.multiSelect &&
    (optimisticSingleSelect.questionId !== activeQuestion.id ||
      (!customAnswerActive &&
        progress.selectedOptionValues.includes(optimisticSingleSelect.optionValue)))
  ) {
    setOptimisticSingleSelect(null);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the auto-advance timer when the question changes, input is disabled, or the panel unmounts
  useEffect(() => {
    const clearAutoAdvance = () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
    if (disabled || activeQuestion?.id === undefined) clearAutoAdvance();
    return clearAutoAdvance;
  }, [activeQuestion?.id, disabled]);

  const ownerDocument = useOwnerWindow().document;
  const optionsRef = useRef<HTMLDivElement>(null);
  const questionTextId = useId();
  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (disabled || isResponding) return;
    if (activeQuestion?.multiSelect || activeQuestion?.allowOptionNotes) {
      onToggleOption(questionId, optionValue);
      return;
    }
    if (!onToggleOption(questionId, optionValue)) return;
    setOptimisticSingleSelect({ questionId, optionValue });
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
    }
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      const hadFocus = optionsRef.current?.contains(ownerDocument.activeElement) ?? false;
      flushSync(advance);
      // The next question's options replace the focused one, so focus would fall to <body>.
      const options = optionsRef.current;
      if (!hadFocus || !options || options.contains(ownerDocument.activeElement)) return;
      (
        options.querySelector<HTMLElement>('[aria-pressed="true"]') ??
        options.querySelector<HTMLElement>("button")
      )?.focus();
    }, 200);
  };

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);
  const shortcutOptionCount =
    activeQuestion && !responseDisabled && !isCollapsed && !backgroundThread && digitShortcuts
      ? Math.min(activeQuestion.options.length, 9)
      : 0;
  // The panel's own window: a thread pop-out has its own keys and focus.
  const answerBoxFocused = useSyncExternalStore(
    (onChange) => subscribeToDocumentFocus(ownerDocument, onChange),
    () => isComposerEditorElement(ownerDocument.activeElement),
  );
  const shortcutBadgePrefix =
    shortcutOptionCount > 0 && answerBoxFocused
      ? isMacPlatform(navigator.platform)
        ? "⌥"
        : "Alt+"
      : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || shortcutOptionCount === 0) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (isInSideChatPane(target)) return;
      // Focus starts in the answer box, where a bare digit types, so a modifier selects there.
      let digit: number;
      if (isComposerEditorElement(target)) {
        digit = answerBoxShortcutDigit(event);
      } else {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (isEditableFocused(target)) return;
        if (
          target instanceof HTMLElement &&
          target.closest(
            '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
          )
        ) {
          return;
        }
        digit = Number.parseInt(event.key, 10);
      }
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      if (event.repeat) return;
      selectOptionFromShortcut(activeQuestion.id, option.value ?? option.label);
    };
    ownerDocument.addEventListener("keydown", handler);
    return () => ownerDocument.removeEventListener("keydown", handler);
  }, [activeQuestion, shortcutOptionCount, ownerDocument]);

  if (!activeQuestion) {
    return null;
  }

  const promptDirection = markdownFieldsDirection(
    prompt.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";
  const topic = questionTopic(activeQuestion.header);

  return (
    <Collapsible
      dir={promptDirection}
      open={!isCollapsed}
      data-pending-user-input-options={shortcutOptionCount > 0 ? shortcutOptionCount : undefined}
      onOpenChange={(open) => {
        setCollapsedQuestionId(open ? null : activeQuestion.id);
      }}
    >
      <CollapsibleTrigger
        render={<ComposerBanner.Row render={<button type="button" />} />}
        title={
          isCollapsed
            ? gt`Show the question and its options`
            : gt`Hide the question and its options`
        }
        data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
        className="px-4 py-1.5"
      >
        {/* The heading names what this is and who asks; folded, it carries the question instead. */}
        <ComposerBanner.Content className="gap-1.5">
          <MessageCircleQuestionIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="shrink-0 font-medium text-foreground/85">
            {gt({ context: "heading of a question the agent asks" })`Question`}
          </span>
          {isCollapsed ? (
            <span
              className={cn("min-w-0 flex-1 truncate text-muted-foreground", questionTextAlign)}
              dir={markdownProseDirection(activeQuestion.question)}
            >
              {activeQuestion.question}
            </span>
          ) : (
            <span
              className="min-w-0 flex-1 truncate text-muted-foreground"
              dir={textDirection(topic)}
            >
              {topic ||
                (providerLabel
                  ? gt`${{ provider: providerLabel }} needs an answer`
                  : gt`The agent needs an answer`)}
            </span>
          )}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="gap-0">
          {prompt.questions.length > 1 ? (
            <ComposerBanner.Count>
              {questionIndex + 1}/{prompt.questions.length}
            </ComposerBanner.Count>
          ) : null}
          <ComposerBanner.ToggleIcon expanded={!isCollapsed} />
          {prompt.dismissible && onDismiss !== undefined ? (
            <ComposerBanner.Dismiss
              render={<span role="button" tabIndex={0} />}
              aria-label={gt`Dismiss question without answering`}
              title={gt`Dismiss question without answering`}
              disabled={isResponding}
              data-pending-user-input-dismiss
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
            />
          ) : null}
        </ComposerBanner.Actions>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <OptionsScroll key={activeQuestion.id} enabled={scrollOptions}>
          <ComposerBanner.Body className="ps-11 pe-4 pb-2 wrap-anywhere sm:ps-10.5">
            {notice}
            <div id={questionTextId}>
              <ChatMarkdown
                text={activeQuestion.question}
                cwd={cwd}
                threadRef={threadRef}
                lineBreaks
                className={cn("pt-0.5 text-foreground/85", questionTextAlign)}
              />
            </div>
            {activeQuestion.images !== undefined && activeQuestion.images.length > 0 ? (
              <QuestionImages images={activeQuestion.images} cwd={cwd} threadRef={threadRef} />
            ) : null}
            {activeQuestion.explanation !== undefined &&
            activeQuestion.explanation.trim().length > 0 ? (
              <MarkdownDetails
                key={activeQuestion.id}
                dir={markdownProseDirection(activeQuestion.explanation)}
              >
                <summary>
                  {gt({
                    context: "fold under an agent's question that holds its longer explanation",
                  })`Details`}
                </summary>
                <ChatMarkdown
                  text={activeQuestion.explanation}
                  cwd={cwd}
                  threadRef={threadRef}
                  className="pb-2 text-foreground/85"
                />
              </MarkdownDetails>
            ) : null}
            {/* The options sit in one box, each a row led by its number key. */}
            <div
              ref={optionsRef}
              role="group"
              aria-labelledby={questionTextId}
              className="mt-1.5 flex min-w-0 flex-col rounded-lg border border-border bg-background p-1 empty:hidden"
            >
              {activeQuestion.options.map((option, index) => {
                const optionValue = option.value ?? option.label;
                const isOptimisticallySelected =
                  optimisticSingleSelect?.questionId === activeQuestion.id &&
                  optimisticSingleSelect.optionValue === optionValue;
                const isSelected =
                  isOptimisticallySelected || draftSelectedOptions?.[index] === true;
                const className = cn(
                  questionTextAlign,
                  "group flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
                  isSelected
                    ? "bg-foreground/5 text-foreground"
                    : "text-foreground/85 hover:bg-muted/30",
                  (disabled || isResponding) && "opacity-50 cursor-not-allowed",
                  !disabled && !isResponding && "cursor-pointer",
                );
                // The h-5 slots match the label's line box, so the key and the mark stay on its first line.
                const content = (
                  <>
                    {digitShortcuts && index < 9 ? (
                      <span className="flex h-5 min-w-5 shrink-0 items-center justify-center">
                        <Kbd>{`${shortcutBadgePrefix}${index + 1}`}</Kbd>
                      </span>
                    ) : null}
                    <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                      <span className="text-sm font-medium" dir={textDirection(option.label)}>
                        {option.label}
                      </span>
                      {option.description && option.description !== option.label ? (
                        <span
                          className="text-secondary-label text-2xs"
                          dir={textDirection(option.description)}
                        >
                          {option.description}
                        </span>
                      ) : null}
                    </div>
                    <span className="pointer-events-none flex h-5 shrink-0 items-center">
                      {activeQuestion.multiSelect ? (
                        <CheckboxMark checked={isSelected} variant="contrast" />
                      ) : isSelected ? (
                        <CheckIcon aria-hidden className="size-3.5" />
                      ) : null}
                    </span>
                  </>
                );
                // The preview sits outside the button: it can hold links, and a click on a single-select option advances.
                return (
                  <div key={`${activeQuestion.id}:${optionValue}`}>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      disabled={disabled || isResponding}
                      onClick={() => {
                        handleOptionSelection(activeQuestion.id, optionValue);
                      }}
                      className={className}
                    >
                      {content}
                    </button>
                    {option.preview ? (
                      <ChatMarkdown
                        text={option.preview}
                        cwd={cwd}
                        threadRef={threadRef}
                        lineBreaks
                        className={cn(
                          "pe-2 pb-1.5 text-xs text-foreground/70",
                          digitShortcuts ? "ps-10" : "ps-2.5",
                        )}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          </ComposerBanner.Body>
        </OptionsScroll>
        {children}
      </CollapsiblePanel>
    </Collapsible>
  );
});

/**
 * D-22: the question's images as thumbnails, like the images a tool viewed in the timeline.
 * A click opens the chat image viewer with all images of the row.
 */
function QuestionImages({
  images,
  cwd,
  threadRef,
}: {
  readonly images: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly threadRef: ScopedThreadRef;
}) {
  const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);
  return (
    <>
      <div
        className="mt-1.5 flex flex-wrap items-start gap-2"
        data-image-gallery
        data-pending-user-input-images
      >
        {images.map((path) => {
          const image = resolveViewedImageAsset(path, {
            threadId: threadRef.threadId,
            workspaceRoot: cwd,
          });
          return image ? (
            <ChatMarkdownAssetImage
              key={path}
              environmentId={threadRef.environmentId}
              resource={image.resource}
              alt={image.alt}
              srcFragment={image.srcFragment}
              workspaceRoot={cwd}
              maxHeightRem={10}
              onImageExpand={setPreview}
            />
          ) : null;
        })}
      </div>
      {preview ? <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} /> : null}
    </>
  );
}

function OptionsScroll({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return enabled ? <ComposerBanner.Scroll>{children}</ComposerBanner.Scroll> : children;
}

function isComposerEditorElement(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !isInSideChatPane(target) &&
    target.closest('[data-testid="composer-editor"]') !== null
  );
}

function subscribeToDocumentFocus(doc: Document, onChange: () => void) {
  doc.addEventListener("focusin", onChange);
  doc.addEventListener("focusout", onChange);
  return () => {
    doc.removeEventListener("focusin", onChange);
    doc.removeEventListener("focusout", onChange);
  };
}

// Option+digit, plus Control+digit on macOS; the digit comes from event.code. Numpad is excluded
// (Alt+numpad enters character codes on Windows). On macOS, Option+digit that types printable
// ASCII (UK `#`, German `[`) keeps typing; AZERTY Alt+Digit1 reports `&` off macOS and still picks.
function answerBoxShortcutDigit(event: globalThis.KeyboardEvent): number {
  if (event.metaKey || event.shiftKey) return Number.NaN;
  const isMac = isMacPlatform(navigator.platform);
  const optionDigit = event.altKey && !event.ctrlKey;
  const controlDigit = event.ctrlKey && !event.altKey && isMac;
  if (!optionDigit && !controlDigit) return Number.NaN;
  if (optionDigit && isMac && /^[!-/:-~]$/.test(event.key)) return Number.NaN;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : Number.NaN;
}

// Providers with no topic send "Question" or "Question 2" as the header; that is not a topic.
function questionTopic(header: string): string {
  const topic = header.trim();
  return /^question(\s+\d+)?$/i.test(topic) ? "" : topic;
}
