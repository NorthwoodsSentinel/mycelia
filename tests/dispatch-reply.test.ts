// tests/dispatch-reply.test.ts
//
// Unit tests for the dispatch reply check (NOR-843), the pure function the
// reply route calls before it stores anything. Each case states which side of
// the two definitions it sits on: what a dispatch is (the request body's first
// line is exactly the header) and what a result for a request is (the
// response's first line begins with the marker and carries `request=<id>`).

import { describe, it, expect } from "vitest";
import {
  DISPATCH_HEADER,
  RESULT_MARKER,
  checkDispatchReply,
  isDispatchBody,
} from "../src/lib/dispatch-reply";

const ID = "11111111-0000-4000-8000-000000000001";
const OTHER = "11111111-0000-4000-8000-000000000002";
const DISPATCH = `${DISPATCH_HEADER}\nID: EXAMPLE-1\nTO: someone\n\nPlease do the thing.`;
const result = (requestId: string) =>
  `${RESULT_MARKER}id=EXAMPLE-1 request=${requestId} payload_sha256=${"0".repeat(64)} state=COMPLETE\n\nCHECKPOINT: EXAMPLE-1`;
const PROSE = "Received and read in full. No work started.";

describe("isDispatchBody", () => {
  it("is true when the first line is exactly the header", () => {
    expect(isDispatchBody(DISPATCH)).toBe(true);
  });

  it("is true for the header alone, with nothing after it", () => {
    expect(isDispatchBody(DISPATCH_HEADER)).toBe(true);
  });

  it("is false when the header has trailing characters on its line", () => {
    expect(isDispatchBody(`${DISPATCH_HEADER} \nID: X`)).toBe(false);
    expect(isDispatchBody(`${DISPATCH_HEADER}.1\nID: X`)).toBe(false);
  });

  it("is false when a carriage return precedes the line feed", () => {
    expect(isDispatchBody(`${DISPATCH_HEADER}\r\nID: X`)).toBe(false);
  });

  it("is false when anything precedes the header", () => {
    expect(isDispatchBody(` ${DISPATCH_HEADER}\nID: X`)).toBe(false);
    expect(isDispatchBody(`\n${DISPATCH_HEADER}\nID: X`)).toBe(false);
  });

  it("is false when the header is only quoted on a later line", () => {
    expect(
      isDispatchBody(
        `A question about the format.\n\n${DISPATCH_HEADER}\nID: X`,
      ),
    ).toBe(false);
  });

  it("is false for an empty body", () => {
    expect(isDispatchBody("")).toBe(false);
  });
});

describe("checkDispatchReply on a request that is not a dispatch", () => {
  it("accepts prose", () => {
    expect(checkDispatchReply("An ordinary request body.", ID, PROSE)).toEqual({
      ok: true,
    });
  });

  it("accepts prose when the request quotes the header lower down", () => {
    expect(
      checkDispatchReply(`Look at this:\n${DISPATCH_HEADER}`, ID, PROSE),
    ).toEqual({ ok: true });
  });

  it("accepts a result naming another request (the rule is about dispatches only)", () => {
    expect(
      checkDispatchReply("An ordinary request body.", ID, result(OTHER)),
    ).toEqual({ ok: true });
  });
});

describe("checkDispatchReply on a dispatch", () => {
  it("accepts a result for this request", () => {
    expect(checkDispatchReply(DISPATCH, ID, result(ID))).toEqual({ ok: true });
  });

  it("accepts a result that is a single line with no line feed", () => {
    expect(
      checkDispatchReply(DISPATCH, ID, `${RESULT_MARKER}id=E request=${ID}`),
    ).toEqual({ ok: true });
  });

  it("accepts the request field in any position on the first line", () => {
    expect(
      checkDispatchReply(
        DISPATCH,
        ID,
        `${RESULT_MARKER}request=${ID} id=E state=COMPLETE\nmore`,
      ),
    ).toEqual({
      ok: true,
    });
  });

  it("accepts a result on a dispatch whose envelope is damaged", () => {
    expect(checkDispatchReply(DISPATCH_HEADER, ID, result(ID))).toEqual({
      ok: true,
    });
    expect(
      checkDispatchReply(
        `${DISPATCH_HEADER}\nnot an envelope at all`,
        ID,
        result(ID),
      ),
    ).toEqual({ ok: true });
  });

  it("refuses prose, and says the slot is still free", () => {
    const v = checkDispatchReply(DISPATCH, ID, PROSE);
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.code).toBe("DISPATCH_REPLY_NOT_A_RESULT");
    expect(v.message).toContain("NOR129-RESULT v1");
    expect(v.message).toContain("still free");
  });

  it("refuses prose on a dispatch whose envelope is damaged", () => {
    const v = checkDispatchReply(DISPATCH_HEADER, ID, PROSE);
    expect(v.ok).toBe(false);
  });

  it("refuses the marker without its trailing space", () => {
    const v = checkDispatchReply(
      DISPATCH,
      ID,
      `NOR129-RESULT v1\nrequest=${ID}`,
    );
    expect(v).toMatchObject({ ok: false, code: "DISPATCH_REPLY_NOT_A_RESULT" });
  });

  it("refuses a result that does not start the body", () => {
    expect(checkDispatchReply(DISPATCH, ID, ` ${result(ID)}`)).toMatchObject({
      ok: false,
      code: "DISPATCH_REPLY_NOT_A_RESULT",
    });
    expect(
      checkDispatchReply(DISPATCH, ID, `Here is the result:\n${result(ID)}`),
    ).toMatchObject({
      ok: false,
      code: "DISPATCH_REPLY_NOT_A_RESULT",
    });
  });

  it("refuses a result naming another request, and names this one", () => {
    const v = checkDispatchReply(DISPATCH, ID, result(OTHER));
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.code).toBe("DISPATCH_REPLY_FOR_ANOTHER_REQUEST");
    expect(v.message).toContain("NOR129 dispatch");
    expect(v.message).toContain("still free");
    expect(v.message).toContain(`request=${ID}`);
  });

  it("refuses a result with no request field", () => {
    expect(
      checkDispatchReply(
        DISPATCH,
        ID,
        `${RESULT_MARKER}id=E state=COMPLETE\nbody`,
      ),
    ).toMatchObject({
      ok: false,
      code: "DISPATCH_REPLY_FOR_ANOTHER_REQUEST",
    });
  });

  it("refuses when this request's id is only a prefix or a suffix of the named one", () => {
    expect(
      checkDispatchReply(
        DISPATCH,
        ID,
        `${RESULT_MARKER}id=E request=${ID}-extra state=COMPLETE`,
      ),
    ).toMatchObject({
      ok: false,
      code: "DISPATCH_REPLY_FOR_ANOTHER_REQUEST",
    });
    expect(
      checkDispatchReply(
        DISPATCH,
        ID,
        `${RESULT_MARKER}id=E xrequest=${ID} state=COMPLETE`,
      ),
    ).toMatchObject({
      ok: false,
      code: "DISPATCH_REPLY_FOR_ANOTHER_REQUEST",
    });
  });

  it("refuses when the request field appears only below the first line", () => {
    expect(
      checkDispatchReply(
        DISPATCH,
        ID,
        `${RESULT_MARKER}id=E state=COMPLETE\nrequest=${ID}`,
      ),
    ).toMatchObject({
      ok: false,
      code: "DISPATCH_REPLY_FOR_ANOTHER_REQUEST",
    });
  });

  it("refuses when the request field is joined to its neighbour by a tab", () => {
    expect(
      checkDispatchReply(DISPATCH, ID, `${RESULT_MARKER}id=E\trequest=${ID}`),
    ).toMatchObject({
      ok: false,
      code: "DISPATCH_REPLY_FOR_ANOTHER_REQUEST",
    });
  });
});
