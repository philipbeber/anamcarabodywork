// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  app(input) {
    return {
      name: "anamcarabodywork",
      removal: input?.stage === "production" ? "retain" : "remove",
      protect: ["production"].includes(input?.stage),
      home: "aws",
    };
  },
  async run() {
    // Verified SES addresses created outside SST often have no configuration set. SST's
    // `Email.get()` still expects one and fails Pulumi with "Expected an ID" for the config set.
    // Use a Secret for the From address + explicit SES permissions instead.
    const outboundSender = new sst.Secret(
      "OutboundSender"
    );
    const contactInbox = new sst.Secret("ContactInbox");

    new sst.aws.Nextjs("MyWeb", {
      domain:
        $app.stage === "production"
          ? {
              name: "anamcarabodywork.com",
              redirects: ["www.anamcarabodywork.com"],
            }
          : undefined,
      link: [outboundSender, contactInbox],
      permissions: [
        {
          actions: ["ses:SendEmail", "ses:SendRawEmail"],
          resources: ["*"],
        },
      ],
    });

    if ($app.stage === "production") mailForwarding();
  },
});

/**
 * Inbound mail: SES (us-west-2) receives mail for MAIL_RECIPIENTS, stores it in
 * S3, and a Lambda re-sends it to the ForwardTo secret. us-west-2 because SES
 * allows one active receipt rule set per region and us-east-1's belongs to
 * another app. See docs/architecture.md "Inbound mail forwarding".
 */
function mailForwarding() {
  const DOMAIN = "anamcarabodywork.com";
  // Every address that should keep receiving mail; anything else bounces.
  const MAIL_RECIPIENTS = [`phil@${DOMAIN}`];
  const FORWARD_FROM = `forward@${DOMAIN}`;
  // MX cutover is opt-in so identities can verify first (two-phase deploy).
  // The record is retained on delete, so later deploys without the flag leave
  // DNS untouched.
  const CUTOVER = process.env.MAIL_CUTOVER === "1";

  const west = new aws.Provider("UsWest2", { region: "us-west-2" });
  const westOpts = { provider: west };
  const forwardTo = new sst.Secret("ForwardTo");
  const zone = aws.route53.getZoneOutput({ name: DOMAIN });
  const account = aws.getCallerIdentityOutput({}).accountId;

  const domainIdentity = new aws.sesv2.EmailIdentity(
    "MailDomainIdentity",
    { emailIdentity: DOMAIN },
    westOpts,
  );
  for (let i = 0; i < 3; i++) {
    const token = domainIdentity.dkimSigningAttributes.tokens.apply(
      (t) => t![i],
    );
    new aws.route53.Record(`MailDkim${i}`, {
      zoneId: zone.zoneId,
      name: $interpolate`${token}._domainkey.${DOMAIN}`,
      type: "CNAME",
      ttl: 1800,
      records: [$interpolate`${token}.dkim.amazonses.com`],
    });
  }
  // us-west-2 SES is in the sandbox: the recipient must be verified too.
  // Creating this sends a verification email that must be clicked.
  new aws.sesv2.EmailIdentity(
    "MailForwardToIdentity",
    { emailIdentity: forwardTo.value },
    westOpts,
  );

  const bucket = new sst.aws.Bucket(
    "InboundMail",
    {
      lifecycle: [{ id: "expire-raw", prefix: "raw/", expiresIn: "30 days" }],
      policy: [
        {
          actions: ["s3:PutObject"],
          principals: [{ type: "service", identifiers: ["ses.amazonaws.com"] }],
          paths: ["raw/*"],
          conditions: [
            { test: "StringEquals", variable: "aws:SourceAccount", values: [account] },
          ],
        },
      ],
    },
    westOpts,
  );

  const dlq = new aws.sqs.Queue(
    "MailForwarderDlq",
    { messageRetentionSeconds: 14 * 24 * 3600 },
    westOpts,
  );

  const forwarder = new sst.aws.Function(
    "MailForwarder",
    {
      handler: "src/mail/forward.handler",
      timeout: "60 seconds",
      link: [bucket],
      // link grants S3 read access; the name is passed as an env var so the
      // Next.js type check does not depend on regenerated sst-env.d.ts.
      environment: { FORWARD_TO: forwardTo.value, FORWARD_FROM, MAIL_BUCKET: bucket.name },
      permissions: [
        {
          actions: ["ses:SendEmail", "ses:SendRawEmail"],
          resources: [$interpolate`arn:aws:ses:us-west-2:${account}:identity/*`],
        },
        { actions: ["sqs:SendMessage"], resources: [dlq.arn] },
      ],
    },
    westOpts,
  );

  // After Lambda's async retries are exhausted, park the event for replay.
  new aws.lambda.FunctionEventInvokeConfig(
    "MailForwarderInvokeConfig",
    {
      functionName: forwarder.name,
      maximumRetryAttempts: 2,
      destinationConfig: { onFailure: { destination: dlq.arn } },
    },
    westOpts,
  );

  const sesInvoke = new aws.lambda.Permission(
    "MailForwarderSesInvoke",
    {
      action: "lambda:InvokeFunction",
      function: forwarder.name,
      principal: "ses.amazonaws.com",
      sourceAccount: account,
    },
    westOpts,
  );

  const ruleSet = new aws.ses.ReceiptRuleSet(
    "MailRuleSet",
    { ruleSetName: "anamcarabodywork-inbound" },
    westOpts,
  );
  new aws.ses.ActiveReceiptRuleSet(
    "MailActiveRuleSet",
    { ruleSetName: ruleSet.ruleSetName },
    westOpts,
  );
  new aws.ses.ReceiptRule(
    "MailForwardRule",
    {
      ruleSetName: ruleSet.ruleSetName,
      recipients: MAIL_RECIPIENTS,
      enabled: true,
      scanEnabled: true,
      s3Actions: [{ bucketName: bucket.name, objectKeyPrefix: "raw/", position: 1 }],
      lambdaActions: [
        { functionArn: forwarder.arn, invocationType: "Event", position: 2 },
      ],
    },
    { ...westOpts, dependsOn: [bucket, sesInvoke] },
  );

  if (CUTOVER) {
    // Replaces the hand-made Google MX records. Rollback: docs/architecture.md.
    new aws.route53.Record("MailMx", {
      zoneId: zone.zoneId,
      name: DOMAIN,
      type: "MX",
      ttl: 300,
      records: ["10 inbound-smtp.us-west-2.amazonaws.com"],
      allowOverwrite: true,
    }, { retainOnDelete: true });
  }
}
