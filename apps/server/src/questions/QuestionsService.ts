import {
  OrchestrationV2AppThreadJson,
  type OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2TurnItemJson,
  type QuestionList,
  type QuestionListItem,
  QuestionsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { forkParked } from "../serverActivation.ts";

/**
 * Lists the open message-mode questions of all threads: `t3_question` questions
 * and provider async questions (Codex). Archived and deleted threads leave the
 * list. Their questions stay pending, so an unarchive brings them back.
 */
export class QuestionsService extends Context.Service<
  QuestionsService,
  {
    readonly list: () => Effect.Effect<QuestionList, QuestionsError>;
    /** The full list at once, then again after each change. */
    readonly subscribe: () => Stream.Stream<QuestionList, QuestionsError>;
  }
>()("t3/questions/QuestionsService") {}

type QuestionRow = {
  readonly request_payload_json: string;
  readonly item_payload_json: string | null;
  readonly thread_payload_json: string;
  readonly project_title: string | null;
};

const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJson),
);
const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const decodeThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);

/** Events that can add, change or remove a list item. */
export const changesQuestionList = (event: OrchestrationV2DomainEvent): boolean => {
  switch (event.type) {
    case "runtime-request.updated":
      return event.payload.kind === "user_input";
    case "turn-item.updated":
      return event.payload.type === "user_input_request";
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    // Title and project changes.
    case "thread.metadata-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      return true;
    default:
      return false;
  }
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  // Each change re-emits the full list, so a slow subscriber needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);

  // Read the sequence now, not when the parked reader starts. The reader then replays
  // every event after it, so no change after this layer exists can be missed, even if
  // a client subscribes and reads the list before the reader runs.
  const afterSequence = yield* eventSink.latestSequence();
  yield* forkParked(
    Stream.runForEach(eventSink.stream({ afterSequence }), (stored) =>
      changesQuestionList(stored.event) ? PubSub.publish(changes, undefined) : Effect.void,
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("question list event stream failed", { cause }),
      ),
    ),
  );

  const toItem = Effect.fnUntraced(function* (row: QuestionRow) {
    if (row.item_payload_json === null) return null;
    const item = yield* decodeItem(row.item_payload_json);
    if (item.type !== "user_input_request") return null;
    const request = yield* decodeRequest(row.request_payload_json);
    const thread = yield* decodeThread(row.thread_payload_json);
    const question: QuestionListItem = {
      requestId: request.id,
      threadId: thread.id,
      threadTitle: thread.title,
      projectId: thread.projectId,
      projectTitle: row.project_title,
      providerInstanceId: thread.providerInstanceId,
      model: thread.modelSelection.model,
      createdAt: request.createdAt,
      updatedAt: item.updatedAt,
      ...(request.origin === undefined ? {} : { origin: request.origin }),
      revision: item.revision ?? 1,
      ...(item.amendNote === undefined ? {} : { amendNote: item.amendNote }),
      questions: item.questions,
      responseMode: "message",
    };
    return question;
  });

  const list: QuestionsService["Service"]["list"] = Effect.fn("QuestionsService.list")(
    function* () {
      const rows = yield* sql<QuestionRow>`
        SELECT
          request.payload_json AS request_payload_json,
          (
            SELECT item.payload_json
            FROM orchestration_v2_projection_turn_items item
            WHERE item.thread_id = request.thread_id
              AND item.node_id = request.node_id
              AND item.type = 'user_input_request'
              AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
            ORDER BY item.updated_at DESC, item.turn_item_id DESC
            LIMIT 1
          ) AS item_payload_json,
          thread.payload_json AS thread_payload_json,
          project.title AS project_title
        FROM orchestration_v2_projection_runtime_requests request
        INNER JOIN orchestration_v2_projection_threads thread
          ON thread.thread_id = request.thread_id
        LEFT JOIN projection_projects project
          ON project.project_id = thread.project_id
        WHERE request.status = 'pending'
          AND request.kind = 'user_input'
          AND json_extract(request.payload_json, '$.responseCapability.type') = 'message'
          AND thread.archived_at IS NULL
          AND thread.deleted_at IS NULL
        ORDER BY request.created_at ASC, request.runtime_request_id ASC
      `;
      const items = yield* Effect.forEach(rows, toItem);
      return { questions: items.filter((item) => item !== null) };
    },
    // Use a reader connection, so the list does not wait on orchestration writes.
    NodeSqliteClient.readOnly,
    Effect.mapError(
      (cause) => new QuestionsError({ message: "Could not list open questions.", cause }),
    ),
  );

  const subscribe: QuestionsService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before the first read, so a change during that read is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
        );
      }),
    );

  return { list, subscribe } satisfies QuestionsService["Service"];
});

export const layer = Layer.effect(QuestionsService, make);
