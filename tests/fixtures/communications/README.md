# Communications test fixtures

SQS message bodies as the P1 event worker receives them (SNS raw message delivery is **off**, so each body
is the SNS JSON envelope). Account, topic and IDs match production names; every value is synthetic.

| File | What it is | Expected worker behaviour (P1-3.3) |
|---|---|---|
| `sns-ses-topic-validation-notification.json` | The plain-text notification SES publishes when a configuration-set event destination is created or validated: `Message` is the sentence `Successfully validated SNS topic for Amazon SES event publishing.`, **not** JSON. Observed in production on 2026-12-13. | After the envelope checks (expected `TopicArn`, account, region, signature), recognise it as a known infrastructure notification, record a sanitised diagnostic, and **delete** it. Never parse it as an SES event, never treat it as a failure. |

Rules for every fixture-driven test:
- `Signature` values here are placeholders. Signature tests generate their own test certificate and sign
  the envelope; other tests stub the verifier explicitly.
- The worker never follows a URL from a message. `UnsubscribeURL` and `SubscribeURL` are never requested.
  The only fetch is the signing certificate, and only from the pinned host `sns.ap-south-1.amazonaws.com`
  (cached).
- Real event fixtures (SEND, DELIVERY, BOUNCE permanent, COMPLAINT abuse) were planned for P1-3.4 but
  were not added as files: the event tests build synthetic SES events in code (for example the
  `sesEvent()` helper in `tests/communications-service/events/normalize.test.ts`). If redacted
  production samples are added later, replace recipient addresses and keep message IDs synthetic.
