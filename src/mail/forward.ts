import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { isForwardLoop, rewriteForForward } from "./rewrite.ts";

/**
 * SES receipt-rule Lambda: forwards each inbound message (already written to
 * S3 under `raw/<messageId>` by the preceding S3 action) to FORWARD_TO.
 *
 * Replay a stored message by invoking this function with
 *   {"Records":[{"ses":{"mail":{"messageId":"<id>"}}}]}
 * (`receipt` is optional for that reason).
 */

type SesRecord = {
  ses: {
    mail: { messageId: string };
    receipt?: { virusVerdict?: { status?: string } };
  };
};

// SESv2 SendEmail limit (40 MB, including encoding overhead), less a margin.
const MAX_SEND_BYTES = 40 * 1024 * 1024 - 64 * 1024;

// Exported so tests can stub `send`.
export const s3 = new S3Client({});
export const ses = new SESv2Client({});

/** Plain-text notice for a message that cannot be forwarded. */
function notify(from: string, to: string, subject: string, text: string) {
  return ses.send(
    new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } },
      },
    }),
  );
}

export async function handler(event: { Records: SesRecord[] }) {
  const forwardTo = process.env.FORWARD_TO!;
  const forwardFrom = process.env.FORWARD_FROM!;
  const bucket = process.env.MAIL_BUCKET!;

  for (const record of event.Records) {
    const { messageId } = record.ses.mail;
    const key = `raw/${messageId}`;
    const where = `It is stored at s3://${bucket}/${key} (us-west-2) for 30 days.`;

    if (record.ses.receipt?.virusVerdict?.status === "FAIL") {
      console.warn("dropping virus-flagged message", { key });
      continue;
    }

    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const raw = Buffer.from(await obj.Body!.transformToByteArray());

    if (isForwardLoop(raw, forwardFrom)) {
      console.warn("dropping forwarding loop", { key });
      continue;
    }

    const out = rewriteForForward(raw, forwardFrom);
    if (out.length > MAX_SEND_BYTES) {
      console.warn("message too large to forward", { key, bytes: out.length });
      await notify(
        forwardFrom,
        forwardTo,
        "A message was too large to forward",
        `A ${out.length}-byte message could not be forwarded.\n${where}`,
      );
      continue;
    }

    try {
      await ses.send(
        new SendEmailCommand({
          FromEmailAddress: forwardFrom,
          Destination: { ToAddresses: [forwardTo] },
          Content: { Raw: { Data: out } },
        }),
      );
    } catch (err) {
      // A rejection is permanent (e.g. blocked attachment type): retrying won't
      // help, so tell the recipient instead. Other errors propagate: Lambda
      // retries async invocations, then the event lands in the DLQ for replay.
      if ((err as Error).name !== "MessageRejected") throw err;
      console.warn("SES rejected message", { key, error: (err as Error).message });
      await notify(
        forwardFrom,
        forwardTo,
        "A message could not be forwarded",
        `SES rejected a message: ${(err as Error).message}\n${where}`,
      );
      continue;
    }
    console.log("forwarded", { key });
  }
}
