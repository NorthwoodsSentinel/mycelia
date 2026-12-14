// Dispatch reply check (NOR-843; openspec/changes/dispatch-reply-check).
//
// A dispatch is a request whose stored body's first line is exactly
// `NOR129-DISPATCH v1`. Its sender allows one response and reads only a
// response whose first line begins `NOR129-RESULT v1 ` and names the request.
// Before this check the node stored any response, so one in ordinary sentences
// spent the only slot and locked the readable one out (26 of 84 answered
// dispatches, measured 2026-12-14).
//
// This file is a pure function so the route can refuse BEFORE its batch: a
// refusal leaves the responses table, the request, the claim and the response
// counters as they were. (The middleware in front of the route has already
// done what it does for any authenticated request: rate limit, last seen.) It deliberately checks two things only, the marker and the request
// id. The rest of the result format (dispatch id, payload hash, state,
// checkpoint) belongs to the sender's parser; a full copy here would be a
// third implementation to keep in step (NOR-839).

export const DISPATCH_HEADER = "NOR129-DISPATCH v1";
export const RESULT_MARKER = "NOR129-RESULT v1 ";

export type DispatchReplyVerdict =
  | { ok: true }
  | {
      ok: false;
      code:
        | "DISPATCH_REPLY_NOT_A_RESULT"
        | "DISPATCH_REPLY_FOR_ANOTHER_REQUEST";
      message: string;
    };

const SLOT_FREE =
  "No response was stored, the request's response slot is still free and your claim is still active.";

/** True when the stored request body's first line is exactly the dispatch header. */
export function isDispatchBody(requestBody: string): boolean {
  return (
    requestBody === DISPATCH_HEADER ||
    requestBody.startsWith(`${DISPATCH_HEADER}\n`)
  );
}

/**
 * Decide whether `responseBody` may be stored as a response to the request
 * `requestId` whose stored body is `requestBody`. A request that is not a
 * dispatch accepts anything this function is asked about.
 */
export function checkDispatchReply(
  requestBody: string,
  requestId: string,
  responseBody: string,
): DispatchReplyVerdict {
  if (!isDispatchBody(requestBody)) return { ok: true };

  if (!responseBody.startsWith(RESULT_MARKER)) {
    return {
      ok: false,
      code: "DISPATCH_REPLY_NOT_A_RESULT",
      message:
        `This request is a NOR129 dispatch. Its sender reads only a response whose first line begins "${RESULT_MARKER.trimEnd()}" ` +
        `and it accepts one response. ${SLOT_FREE}`,
    };
  }

  const lineEnd = responseBody.indexOf("\n");
  const firstLine =
    lineEnd === -1 ? responseBody : responseBody.slice(0, lineEnd);
  if (!firstLine.split(" ").includes(`request=${requestId}`)) {
    return {
      ok: false,
      code: "DISPATCH_REPLY_FOR_ANOTHER_REQUEST",
      message:
        `This request is a NOR129 dispatch: its sender reads only a response whose first line begins "${RESULT_MARKER}" ` +
        `and carries "request=${requestId}". This response is a result whose first line does not carry that field, ` +
        `so it is a result for another request. ${SLOT_FREE}`,
    };
  }

  return { ok: true };
}
