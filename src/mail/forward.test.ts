import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { handler, s3, ses } from "./forward.ts";

const FWD = "forward@anamcarabodywork.com";
const TO = "me@example.com";

type Sent = { FromEmailAddress?: string; Destination?: { ToAddresses?: string[] }; Content?: {
  Raw?: { Data: Uint8Array };
  Simple?: { Subject: { Data: string }; Body: { Text: { Data: string } } };
} };

let sent: Sent[];
let fetched: string[];

function stubS3(raw: Buffer) {
  mock.method(s3, "send", async (cmd: { input: { Key: string } }) => {
    fetched.push(cmd.input.Key);
    return { Body: { transformToByteArray: async () => new Uint8Array(raw) } };
  });
}

function stubSes(impl?: (n: number) => void) {
  mock.method(ses, "send", async (cmd: { input: Sent }) => {
    impl?.(sent.length);
    sent.push(cmd.input);
    return {};
  });
}

function event(opts: { virus?: string; receipt?: boolean } = {}) {
  const rec: { ses: { mail: { messageId: string }; receipt?: object } } = {
    ses: { mail: { messageId: "m1" } },
  };
  if (opts.receipt !== false) {
    rec.ses.receipt = { virusVerdict: { status: opts.virus ?? "PASS" } };
  }
  return { Records: [rec] } as Parameters<typeof handler>[0];
}

const MSG = Buffer.from("From: a@example.org\r\nSubject: s\r\n\r\nHi\r\n");

beforeEach(() => {
  sent = [];
  fetched = [];
  process.env.FORWARD_TO = TO;
  process.env.FORWARD_FROM = FWD;
  process.env.MAIL_BUCKET = "bucket";
});
afterEach(() => mock.restoreAll());

describe("handler", () => {
  it("forwards the rewritten raw message", async () => {
    stubS3(MSG);
    stubSes();
    await handler(event());
    assert.deepEqual(fetched, ["raw/m1"]);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].Destination?.ToAddresses, [TO]);
    assert.equal(sent[0].FromEmailAddress, FWD);
    const raw = Buffer.from(sent[0].Content!.Raw!.Data).toString("latin1");
    assert.match(raw, /^Reply-To: a@example.org$/m);
    assert.match(raw, new RegExp(`^X-Forwarded-By: ${FWD}$`, "m"));
  });

  it("works for a replay event without receipt", async () => {
    stubS3(MSG);
    stubSes();
    await handler(event({ receipt: false }));
    assert.equal(sent.length, 1);
    assert.ok(sent[0].Content?.Raw);
  });

  it("skips virus-flagged mail without fetching it", async () => {
    stubS3(MSG);
    stubSes();
    await handler(event({ virus: "FAIL" }));
    assert.deepEqual(fetched, []);
    assert.equal(sent.length, 0);
  });

  it("skips forwarding loops", async () => {
    stubS3(Buffer.from(`From: x@example.org\r\nX-Forwarded-By: ${FWD}\r\n\r\nHi`));
    stubSes();
    await handler(event());
    assert.equal(sent.length, 0);
  });

  it("sends a notice instead of an oversize message", async () => {
    const big = Buffer.concat([MSG, Buffer.alloc(40 * 1024 * 1024 - 32 * 1024, 0x61)]);
    stubS3(big);
    stubSes();
    await handler(event());
    assert.equal(sent.length, 1);
    assert.equal(sent[0].Content?.Raw, undefined);
    assert.deepEqual(sent[0].Destination?.ToAddresses, [TO]);
    assert.match(sent[0].Content!.Simple!.Body.Text.Data, /s3:\/\/bucket\/raw\/m1/);
  });

  it("sends a notice when SES rejects the message", async () => {
    stubS3(MSG);
    stubSes((n) => {
      if (n === 0) {
        sent.push({});
        throw Object.assign(new Error("Illegal attachment"), { name: "MessageRejected" });
      }
    });
    await handler(event());
    const notice = sent[1];
    assert.deepEqual(notice.Destination?.ToAddresses, [TO]);
    assert.match(notice.Content!.Simple!.Body.Text.Data, /Illegal attachment/);
    assert.match(notice.Content!.Simple!.Body.Text.Data, /raw\/m1/);
  });

  it("rethrows transient SES errors so Lambda retries", async () => {
    stubS3(MSG);
    stubSes(() => {
      throw Object.assign(new Error("slow down"), { name: "TooManyRequestsException" });
    });
    await assert.rejects(handler(event()), /slow down/);
  });

  it("rethrows S3 errors", async () => {
    mock.method(s3, "send", async () => {
      throw new Error("NoSuchKey");
    });
    stubSes();
    await assert.rejects(handler(event()), /NoSuchKey/);
    assert.equal(sent.length, 0);
  });
});
