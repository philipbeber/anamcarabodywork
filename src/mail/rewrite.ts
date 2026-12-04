/**
 * Header rewriting for forwarding inbound SES mail.
 *
 * SES will only send mail whose From address is a verified identity, so a
 * forwarded message must be re-addressed from our own domain. Only the header
 * block is touched: the body is copied byte-for-byte so 8-bit and non-UTF-8
 * content survives. Headers are decoded as latin1, which maps every byte to
 * one code unit and back, so unrecognised bytes round-trip unchanged.
 */

type HeaderField = { name: string; text: string };

/** Headers removed before re-sending: SES rejects or invalidates them. */
const DROP = new Set([
  "return-path",
  "sender",
  "message-id",
  "dkim-signature",
  "from",
]);

export const LOOP_HEADER = "X-Forwarded-By";

function splitMessage(raw: Buffer) {
  const crlf = raw.indexOf("\r\n\r\n");
  const lf = raw.indexOf("\n\n");
  let end: number;
  let sepLen: number;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    end = crlf;
    sepLen = 4;
  } else if (lf !== -1) {
    end = lf;
    sepLen = 2;
  } else {
    // No blank line: the whole message is headers.
    end = raw.length;
    sepLen = 0;
  }
  const head = raw.subarray(0, end).toString("latin1");
  const eol = head.includes("\r\n") || sepLen === 4 ? "\r\n" : "\n";
  return { head, body: raw.subarray(end + sepLen), eol };
}

function parseFields(head: string): HeaderField[] {
  const fields: HeaderField[] = [];
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && fields.length > 0) {
      // Folded continuation of the previous header.
      fields[fields.length - 1].text += "\n" + line;
    } else if (line.length > 0) {
      const colon = line.indexOf(":");
      const name = colon === -1 ? line : line.slice(0, colon);
      fields.push({ name: name.trim().toLowerCase(), text: line });
    }
  }
  return fields;
}

/** The header value with folding removed. */
function unfoldedValue(field: HeaderField): string {
  return field.text
    .slice(field.text.indexOf(":") + 1)
    .replace(/\n(?=[ \t])/g, "")
    .trim();
}

/** Best-effort parse of the first mailbox in a From value. */
function parseMailbox(value: string): { name?: string; address: string } {
  // Display name is either a quoted-string (which may contain "<") or bare text.
  const angle = value.match(/^\s*("(?:[^"\\]|\\.)*"|[^<"]*?)\s*<([^>]+)>/);
  if (angle) {
    let name = angle[1].trim();
    if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
      name = name.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    return { name: name || undefined, address: angle[2].trim() };
  }
  // Bare address, or a list of them: take the first.
  return { address: value.split(",")[0].trim() };
}

/** Printable ASCII that is not an RFC 2047 encoded-word. */
function isSimplePhrase(s: string): boolean {
  return /^[\x20-\x7e]+$/.test(s) && !s.includes("=?");
}

function quote(s: string): string {
  return '"' + s.replace(/[\\"]/g, (c) => "\\" + c) + '"';
}

export function isForwardLoop(raw: Buffer, forwardFrom: string): boolean {
  const fields = parseFields(splitMessage(raw).head);
  const ours = forwardFrom.toLowerCase();
  // Only our own stamp counts: other forwarders may use the same header name.
  if (
    fields.some(
      (f) =>
        f.name === LOOP_HEADER.toLowerCase() &&
        unfoldedValue(f).toLowerCase() === ours,
    )
  )
    return true;
  const from = fields.find((f) => f.name === "from");
  return (
    !!from && parseMailbox(unfoldedValue(from)).address.toLowerCase() === ours
  );
}

export function rewriteForForward(raw: Buffer, forwardFrom: string): Buffer {
  const { head, body, eol } = splitMessage(raw);
  const fields = parseFields(head);
  const from = fields.find((f) => f.name === "from");
  const hasReplyTo = fields.some((f) => f.name === "reply-to");
  const domain = forwardFrom.split("@")[1] ?? forwardFrom;

  const kept = fields
    .filter((f) => !DROP.has(f.name))
    .map((f) => f.text.replace(/\n/g, eol));

  let newFrom = forwardFrom;
  if (from) {
    const value = unfoldedValue(from);
    const { name, address } = parseMailbox(value);
    const label =
      name && isSimplePhrase(name)
        ? name
        : isSimplePhrase(address)
          ? address
          : undefined;
    if (label) newFrom = `${quote(`${label} via ${domain}`)} <${forwardFrom}>`;
    if (!hasReplyTo) kept.push(`Reply-To: ${value}`);
  }
  kept.push(`From: ${newFrom}`, `${LOOP_HEADER}: ${forwardFrom}`);

  return Buffer.concat([
    Buffer.from(kept.join(eol) + eol + eol, "latin1"),
    body,
  ]);
}
