import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isForwardLoop, rewriteForForward } from "./rewrite.ts";

const FWD = "forward@anamcarabodywork.com";

function msg(headers: string[], body = "Hello\r\n", eol = "\r\n"): Buffer {
  return Buffer.from(headers.join(eol) + eol + eol + body, "latin1");
}

function headersOf(out: Buffer): string {
  const s = out.toString("latin1");
  const end = s.search(/\r?\n\r?\n/);
  return s.slice(0, end);
}

function header(out: Buffer, name: string): string[] {
  return headersOf(out)
    .split(/\r?\n(?![ \t])/)
    .filter((l) => l.toLowerCase().startsWith(name.toLowerCase() + ":"))
    .map((l) => l.slice(name.length + 1).trim());
}

const BASE = [
  "Return-Path: <bounce@example.org>",
  "Message-ID: <abc@example.org>",
  "To: phil@anamcarabodywork.com",
  "Subject: Hi",
];

describe("rewriteForForward", () => {
  it("rewrites a bare From and sets Reply-To", () => {
    const out = rewriteForForward(msg([...BASE, "From: a@example.org"]), FWD);
    assert.deepEqual(header(out, "From"), [
      `"a@example.org via anamcarabodywork.com" <${FWD}>`,
    ]);
    assert.deepEqual(header(out, "Reply-To"), ["a@example.org"]);
    assert.deepEqual(header(out, "Return-Path"), []);
    assert.deepEqual(header(out, "Message-ID"), []);
    assert.deepEqual(header(out, "To"), ["phil@anamcarabodywork.com"]);
    assert.deepEqual(header(out, "X-Forwarded-By"), [FWD]);
  });

  it("keeps a simple display name", () => {
    const out = rewriteForForward(
      msg([...BASE, 'From: "Jane Doe" <jane@example.org>']),
      FWD,
    );
    assert.deepEqual(header(out, "From"), [
      `"Jane Doe via anamcarabodywork.com" <${FWD}>`,
    ]);
    assert.deepEqual(header(out, "Reply-To"), ['"Jane Doe" <jane@example.org>']);
  });

  it("escapes quotes and backslashes in the display name", () => {
    const out = rewriteForForward(
      msg([...BASE, 'From: "Jane \\"JD\\" Doe" <jane@example.org>']),
      FWD,
    );
    assert.deepEqual(header(out, "From"), [
      `"Jane \\"JD\\" Doe via anamcarabodywork.com" <${FWD}>`,
    ]);
  });

  it("falls back to the address for encoded-word names", () => {
    const out = rewriteForForward(
      msg([...BASE, "From: =?UTF-8?B?SsO8cmdlbg==?= <j@example.de>"]),
      FWD,
    );
    assert.deepEqual(header(out, "From"), [
      `"j@example.de via anamcarabodywork.com" <${FWD}>`,
    ]);
    assert.deepEqual(header(out, "Reply-To"), [
      "=?UTF-8?B?SsO8cmdlbg==?= <j@example.de>",
    ]);
  });

  it("matches header names case-insensitively", () => {
    const out = rewriteForForward(
      msg([
        "FROM: a@example.org",
        "message-id: <x@y>",
        "return-path: <b@y>",
        "Subject: s",
      ]),
      FWD,
    );
    assert.equal(header(out, "From").length, 1);
    assert.deepEqual(header(out, "Message-ID"), []);
    assert.deepEqual(header(out, "Return-Path"), []);
  });

  it("keeps an existing Reply-To", () => {
    const out = rewriteForForward(
      msg([...BASE, "From: a@example.org", "Reply-To: list@example.org"]),
      FWD,
    );
    assert.deepEqual(header(out, "Reply-To"), ["list@example.org"]);
  });

  it("removes a folded DKIM-Signature completely", () => {
    const out = rewriteForForward(
      msg([
        "DKIM-Signature: v=1; a=rsa-sha256;",
        "\td=example.org; s=sel;",
        "\tb=abcdef",
        "From: a@example.org",
        "Subject: s",
      ]),
      FWD,
    );
    const h = headersOf(out);
    assert.ok(!/dkim|d=example|b=abcdef/i.test(h), h);
    assert.deepEqual(header(out, "Subject"), ["s"]);
  });

  it("preserves folded headers it keeps", () => {
    const out = rewriteForForward(
      msg(["From: a@example.org", "Subject: long", " continued"]),
      FWD,
    );
    assert.ok(headersOf(out).includes("Subject: long\r\n continued"));
  });

  it("handles LF-only input", () => {
    const out = rewriteForForward(
      msg(["From: a@example.org", "Subject: s"], "Body\n", "\n"),
      FWD,
    );
    const s = out.toString("latin1");
    assert.ok(!s.includes("\r"));
    assert.ok(s.endsWith("\n\nBody\n"));
  });

  it("leaves a From: line in the body untouched", () => {
    const body = "From: someone@else.org\r\nquoted\r\n";
    const out = rewriteForForward(msg([...BASE, "From: a@example.org"], body), FWD);
    assert.ok(out.toString("latin1").endsWith("\r\n\r\n" + body));
  });

  it("copies 8-bit non-UTF-8 body bytes exactly", () => {
    const body = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a, 0xff, 0x00]);
    const raw = Buffer.concat([
      Buffer.from("From: a@example.org\r\nSubject: s\r\n\r\n", "latin1"),
      body,
    ]);
    const out = rewriteForForward(raw, FWD);
    assert.ok(out.subarray(out.length - body.length).equals(body));
  });

  it("preserves non-ASCII header bytes", () => {
    const raw = Buffer.concat([
      Buffer.from("From: a@example.org\r\nSubject: caf", "latin1"),
      Buffer.from([0xc3, 0xa9]),
      Buffer.from("\r\n\r\nx", "latin1"),
    ]);
    const out = rewriteForForward(raw, FWD);
    assert.ok(out.includes(Buffer.from([0x63, 0x61, 0x66, 0xc3, 0xa9])));
  });

  it("removes Sender", () => {
    const out = rewriteForForward(
      msg([...BASE, "Sender: list-bounces@example.org", "From: a@example.org"]),
      FWD,
    );
    assert.deepEqual(header(out, "Sender"), []);
  });

  it("parses a quoted display name containing <", () => {
    const out = rewriteForForward(
      msg([...BASE, 'From: "A <b> C" <real@example.org>']),
      FWD,
    );
    assert.deepEqual(header(out, "From"), [
      `"A <b> C via anamcarabodywork.com" <${FWD}>`,
    ]);
    assert.deepEqual(header(out, "Reply-To"), ['"A <b> C" <real@example.org>']);
  });

  it("uses the forwarding address alone when there is no From", () => {
    const out = rewriteForForward(msg(BASE), FWD);
    assert.deepEqual(header(out, "From"), [FWD]);
    assert.deepEqual(header(out, "Reply-To"), []);
  });
});

describe("isForwardLoop", () => {
  it("is false for ordinary mail", () => {
    assert.equal(isForwardLoop(msg([...BASE, "From: a@example.org"]), FWD), false);
  });

  it("detects our own forwarded output", () => {
    const out = rewriteForForward(msg([...BASE, "From: a@example.org"]), FWD);
    assert.equal(isForwardLoop(out, FWD), true);
  });

  it("ignores X-Forwarded-By from other forwarders", () => {
    assert.equal(
      isForwardLoop(
        msg([...BASE, "From: a@example.org", "X-Forwarded-By: relay.example.net"]),
        FWD,
      ),
      false,
    );
  });

  it("detects mail from the forwarding address", () => {
    assert.equal(
      isForwardLoop(msg([...BASE, `From: Fwd <${FWD.toUpperCase()}>`]), FWD),
      true,
    );
  });
});
