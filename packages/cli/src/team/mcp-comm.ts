import {
  markDispatchRequestNotified,
  markMailboxNotified,
  readDispatchRequest,
  sendMessage,
  teamEnqueueDispatchRequest,
  teamTransitionDispatchRequest,
} from "./team-ops.js";
import { recordDeliveryOutcome } from "./delivery-log.js";
import type { DispatchOutcome, TeamDispatchRequest } from "./types.js";

export interface TeamNotifierTarget {
  workerName: string;
  workerIndex?: number;
  paneId?: string;
}

export type TeamNotifier = (
  target: TeamNotifierTarget,
  message: string,
  context: { request: TeamDispatchRequest; message_id?: string },
) => DispatchOutcome | Promise<DispatchOutcome>;

export async function queueDirectMailboxMessage(params: {
  teamName: string;
  fromWorker: string;
  toWorker: string;
  toWorkerIndex?: number;
  toPaneId?: string;
  body: string;
  triggerMessage: string;
  cwd: string;
  notify: TeamNotifier;
}): Promise<DispatchOutcome> {
  const message = await sendMessage(params.cwd, params.teamName, params.fromWorker, params.toWorker, params.body);
  const request = await teamEnqueueDispatchRequest(params.cwd, params.teamName, {
    kind: "mailbox",
    to_worker: params.toWorker,
    worker_index: params.toWorkerIndex,
    pane_id: params.toPaneId,
    trigger_message: params.triggerMessage,
    message_id: message.message_id,
  });
  await recordDeliveryOutcome(params.cwd, params.teamName, {
    request_id: request.request_id,
    message_id: message.message_id,
    to_worker: params.toWorker,
    transport: "mailbox",
    status: "queued",
    reason: "mailbox_message_queued",
  });
  const outcome = await params.notify({ workerName: params.toWorker, workerIndex: params.toWorkerIndex, paneId: params.toPaneId }, params.triggerMessage, { request, message_id: message.message_id });
  if (outcome.ok) {
    await markMailboxNotified(params.cwd, params.teamName, params.toWorker, message.message_id);
    if (request.status === "pending") await markDispatchRequestNotified(params.cwd, params.teamName, request.request_id, outcome.reason);
    await recordDeliveryOutcome(params.cwd, params.teamName, {
      request_id: request.request_id,
      message_id: message.message_id,
      to_worker: params.toWorker,
      transport: outcome.transport,
      status: "notified",
      reason: outcome.reason,
    });
  } else {
    if (request.status === "pending" || request.status === "notified") await teamTransitionDispatchRequest(params.cwd, params.teamName, request.request_id, "failed", outcome.reason);
    await recordDeliveryOutcome(params.cwd, params.teamName, {
      request_id: request.request_id,
      message_id: message.message_id,
      to_worker: params.toWorker,
      transport: outcome.transport,
      status: "failed",
      reason: outcome.reason,
    });
  }
  return { ...outcome, request_id: request.request_id, message_id: message.message_id, to_worker: params.toWorker };
}

export async function queueBroadcastMailboxMessage(params: {
  teamName: string;
  fromWorker: string;
  recipients: Array<{ workerName: string; workerIndex: number; paneId?: string }>;
  body: string;
  cwd: string;
  triggerFor: (workerName: string) => string;
  notify: TeamNotifier;
}): Promise<DispatchOutcome[]> {
  return Promise.all(params.recipients.map((recipient) => queueDirectMailboxMessage({
    teamName: params.teamName,
    fromWorker: params.fromWorker,
    toWorker: recipient.workerName,
    toWorkerIndex: recipient.workerIndex,
    toPaneId: recipient.paneId,
    body: params.body,
    triggerMessage: params.triggerFor(recipient.workerName),
    cwd: params.cwd,
    notify: params.notify,
  })));
}

export async function waitForDispatchReceipt(teamName: string, requestId: string, cwd: string, options: { timeoutMs: number; pollMs?: number }): Promise<TeamDispatchRequest | null> {
  const pollMs = Math.max(25, options.pollMs ?? 100);
  const deadline = Date.now() + Math.max(1, options.timeoutMs);
  while (Date.now() <= deadline) {
    const request = await readDispatchRequest(cwd, teamName, requestId);
    if (!request || request.status === "delivered" || request.status === "failed") return request;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return readDispatchRequest(cwd, teamName, requestId);
}
