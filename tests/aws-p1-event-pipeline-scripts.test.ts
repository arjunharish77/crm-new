import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fakeVps } from "./helpers/shell-stubs";

// deploy/aws/p1/*.sh run on the owner's laptop against AWS. Here `aws` is a stub that keeps state in
// files, so the scripts' guards, stop-on-failure and read-back verification are exercised offline.
const DIR = "deploy/aws/p1";
const RETIRED = ["01-sns-topic-policy.sh", "02-sqs-sns-failure-dlq.sh", "03-sqs-main-queue.sh", "04-sqs-processing-dlq.sh", "05-sns-subscription.sh"];
const SCRIPTS = [`${DIR}/lib.sh`, `${DIR}/verify-event-pipeline.sh`, ...RETIRED.map((name) => `${DIR}/retired/${name}`)];
const MUTATING = /set-topic-attributes|set-queue-attributes|create-queue|subscribe |set-subscription-attributes/;

// State: $ROOT/state/topic-policy (JSON string), $ROOT/state/q-<name> (attributes JSON), $ROOT/state/sub (attributes JSON).
function setup(opts: { account?: string; failOn?: string; existing?: string[] } = {}) {
  // The retired scripts source ../lib.sh, so the library is also placed one level up.
  const vps = fakeVps(SCRIPTS, { "lib.sh": readFileSync(`${DIR}/lib.sh`, "utf8") });
  const existing = (opts.existing ?? ["unnatify-ses-events-dlq"]).map((q) => `mkdir -p "$S"; echo '{}' > "$S/q-${q}";`).join(" ");
  vps.stub("aws", `
S='${vps.root}/state'; mkdir -p "$S"
[ -f "$S/.init" ] || { ${existing} touch "$S/.init"; }
args="$*"
${opts.failOn ? `case "$args" in *'${opts.failOn}'*) echo "simulated AWS error" >&2; exit 255;; esac` : ""}
fileof() { prev=""; for a in "$@"; do [ "$prev" = "$1" ] && { echo "\${a#file://}"; return; }; prev="$a"; done; }
argafter() { want="$1"; shift; prev=""; for a in "$@"; do [ "$prev" = "$want" ] && { echo "$a"; return; }; prev="$a"; done; }
case "$args" in
  "sts get-caller-identity"*) echo "${opts.account ?? "433464105528"}" ;;
  "sns get-topic-attributes"*"Attributes.TopicArn"*) echo "arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events" ;;
  "sns get-topic-attributes"*"Attributes.Policy"*) python3 -c 'import json,sys; print(json.dumps(open(sys.argv[1]).read()))' "$S/topic-policy" ;;
  "sns set-topic-attributes"*) cp "$(argafter --attribute-value "$@" | sed 's#^file://##')" "$S/topic-policy" ;;
  "sqs get-queue-url"*) q="$(argafter --queue-name "$@")"; [ -f "$S/q-$q" ] || exit 255; echo "https://sqs.ap-south-1.amazonaws.com/433464105528/$q" ;;
  "sqs create-queue"*) q="$(argafter --queue-name "$@")"; cp "$(argafter --attributes "$@" | sed 's#^file://##')" "$S/q-$q"; echo "https://sqs/$q" ;;
  "sqs set-queue-attributes"*) q="$(argafter --queue-url "$@")"; q="\${q##*/}"; cp "$(argafter --attributes "$@" | sed 's#^file://##')" "$S/q-$q" ;;
  "sqs get-queue-attributes"*) q="$(argafter --queue-url "$@")"; q="\${q##*/}"; python3 -c 'import json,sys; print(json.dumps({"Attributes": json.load(open(sys.argv[1]))}))' "$S/q-$q" ;;
  "sns list-subscriptions-by-topic"*) [ -f "$S/sub" ] && echo '"arn:sub"' || echo null ;;
  "sns subscribe"*) python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); a.update({"Endpoint": sys.argv[2], "PendingConfirmation": "false"}); json.dump(a, open(sys.argv[3], "w"))' "$(argafter --attributes "$@" | sed 's#^file://##')" "$(argafter --notification-endpoint "$@")" "$S/sub"; echo arn:sub ;;
  "sns set-subscription-attributes"*) python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); a[sys.argv[2]]=sys.argv[3]; json.dump(a, open(sys.argv[1], "w"))' "$S/sub" "$(argafter --attribute-name "$@")" "$(argafter --attribute-value "$@")" ;;
  "sns get-subscription-attributes"*) python3 -c 'import json,sys; print(json.dumps({"Attributes": json.load(open(sys.argv[1]))}))' "$S/sub" ;;
esac
exit 0`);
  return vps;
}
const env = { AWS_PROFILE: "unnatify-production", AWS_REGION: "ap-south-1" };
// The retired provisioning scripts run only with this deliberate acknowledgement.
const ack = { ...env, UNNATIFY_RUN_RETIRED_AWS_SCRIPT: "yes-overwrite-verified-production" };

// Each script starts several python3 and stub processes; generous timeout for loaded CI machines.
describe("deploy/aws/p1 event pipeline scripts", { timeout: 30_000 }, () => {
  it.each(SCRIPTS.filter((s) => !s.endsWith("lib.sh")).map((s) => s.split("/").pop()!))("%s stops before any change in the wrong account", (script) => {
    const vps = setup({ account: "183631350701" });
    const result = vps.run(script, [], ack);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("wrong AWS account '183631350701'");
    expect(vps.calls().some((call) => MUTATING.test(call))).toBe(false);
  });

  it("refuses the default profile, another region, and AWS key variables in the shell", () => {
    for (const bad of [{ AWS_PROFILE: "default" }, { AWS_REGION: "us-east-1" }, { AWS_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00" }] as Array<Record<string, string>>) {
      const vps = setup();
      const result = vps.run("01-sns-topic-policy.sh", [], { ...ack, ...bad });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/STOP:/);
      expect(vps.calls().some((call) => call.startsWith("aws sts"))).toBe(false);
    }
  });

  it("runs all five steps in order, then the read-only check passes", () => {
    const vps = setup();
    for (const script of ["01-sns-topic-policy.sh", "02-sqs-sns-failure-dlq.sh", "03-sqs-main-queue.sh", "04-sqs-processing-dlq.sh", "05-sns-subscription.sh"]) {
      const result = vps.run(script, [], ack);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("verified:");
    }
    const before = vps.calls().length;
    const check = vps.run("verify-event-pipeline.sh", [], env);
    expect(check.status).toBe(0);
    expect(check.stdout).toContain("ok: event pipeline verified");
    expect(vps.calls().slice(before).some((call) => MUTATING.test(call))).toBe(false);
  });

  it("is safe to re-run: existing queues and the subscription are updated, not duplicated", () => {
    const vps = setup();
    for (const script of ["02-sqs-sns-failure-dlq.sh", "03-sqs-main-queue.sh", "05-sns-subscription.sh"]) vps.run(script, [], ack);
    for (const script of ["02-sqs-sns-failure-dlq.sh", "03-sqs-main-queue.sh", "05-sns-subscription.sh"]) {
      const result = vps.run(script, [], ack);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("existed");
    }
    expect(vps.calls().filter((call) => call.startsWith("aws sqs create-queue"))).toHaveLength(2);
    expect(vps.calls().filter((call) => call.startsWith("aws sns subscribe"))).toHaveLength(1);
  });

  it("stops on a failed AWS command and does not continue to later commands", () => {
    const vps = setup({ failOn: "set-topic-attributes" });
    const result = vps.run("01-sns-topic-policy.sh", [], ack);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("ok: topic policy set");
    expect(vps.calls().some((call) => call.includes("Attributes.Policy"))).toBe(false);
  });

  it("refuses to create the main queue before the processing DLQ exists, and the subscription before its queues", () => {
    const vps = setup({ existing: [] });
    expect(vps.run("03-sqs-main-queue.sh", [], ack).status).not.toBe(0);
    expect(vps.run("05-sns-subscription.sh", [], ack).status).not.toBe(0);
    expect(vps.calls().some((call) => MUTATING.test(call))).toBe(false);
  });

  it("writes the extensible SES source restriction, the redrive-allow policy and raw delivery off", () => {
    const vps = setup();
    for (const script of ["01-sns-topic-policy.sh", "02-sqs-sns-failure-dlq.sh", "03-sqs-main-queue.sh", "04-sqs-processing-dlq.sh", "05-sns-subscription.sh"]) vps.run(script, [], ack);
    const read = (name: string) => readFileSync(`${vps.root}/state/${name}`, "utf8");
    const topic = JSON.parse(read("topic-policy"));
    const ses = topic.Statement.find((s: { Sid: string }) => s.Sid === "AllowSesConfigSets");
    expect(ses.Condition.ArnLike["aws:SourceArn"]).toEqual([
      "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-platform-*",
      "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*",
    ]);
    expect(JSON.stringify(topic)).not.toContain('"AWS":"*"');
    expect(JSON.parse(JSON.parse(read("q-unnatify-ses-events-dlq")).RedriveAllowPolicy)).toEqual({
      redrivePermission: "byQueue", sourceQueueArns: ["arn:aws:sqs:ap-south-1:433464105528:unnatify-ses-events-queue"],
    });
    expect(JSON.parse(read("sub")).RawMessageDelivery).toBe("false");
  });
  it.each(RETIRED)("retired %s refuses to run without the deliberate acknowledgement, before any AWS call", (script) => {
    const vps = setup();
    const result = vps.run(script, [], env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("STOP: retired script");
    expect(vps.calls()).toEqual([]);
  });

  // The policies below are the shapes of the hand-built production resources (verified 2026-12-13):
  // other statement names, a platform-only SES source, and mixed condition-key case.
  function seedProduction(vps: ReturnType<typeof setup>, topicPolicy: unknown) {
    const state = `${vps.root}/state`;
    const topic = "arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events";
    const q = (arn: string, fromTopic: boolean) => JSON.stringify({ Version: "2012-10-17", Statement: [
      { Sid: "__owner_statement", Effect: "Allow", Principal: { AWS: "arn:aws:iam::433464105528:root" }, Action: "SQS:*", Resource: arn },
      ...(fromTopic ? [{ Sid: "topic-to-queue", Effect: "Allow", Principal: { Service: "sns.amazonaws.com" }, Action: "SQS:SendMessage", Resource: arn, Condition: { ArnLike: { "AWS:SourceArn": topic } } }] : []),
    ] });
    const arn = (name: string) => `arn:aws:sqs:ap-south-1:433464105528:${name}`;
    mkdirSync(state, { recursive: true });
    writeFileSync(`${state}/.init`, "");
    writeFileSync(`${state}/topic-policy`, JSON.stringify(topicPolicy));
    writeFileSync(`${state}/q-unnatify-ses-events-queue`, JSON.stringify({ MessageRetentionPeriod: "604800", VisibilityTimeout: "120", ReceiveMessageWaitTimeSeconds: "20", SqsManagedSseEnabled: "true", MaximumMessageSize: "1048576", RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn("unnatify-ses-events-dlq"), maxReceiveCount: 5 }), Policy: q(arn("unnatify-ses-events-queue"), true) }));
    writeFileSync(`${state}/q-unnatify-ses-events-dlq`, JSON.stringify({ MessageRetentionPeriod: "1209600", VisibilityTimeout: "60", SqsManagedSseEnabled: "true", RedriveAllowPolicy: JSON.stringify({ redrivePermission: "byQueue", sourceQueueArns: [arn("unnatify-ses-events-queue")] }), Policy: q(arn("unnatify-ses-events-dlq"), false) }));
    writeFileSync(`${state}/q-unnatify-prod-ses-sns-dlq`, JSON.stringify({ MessageRetentionPeriod: "1209600", VisibilityTimeout: "30", SqsManagedSseEnabled: "true", Policy: q(arn("unnatify-prod-ses-sns-dlq"), true) }));
    writeFileSync(`${state}/sub`, JSON.stringify({ RawMessageDelivery: "false", PendingConfirmation: "false", Endpoint: arn("unnatify-ses-events-queue"), RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn("unnatify-prod-ses-sns-dlq") }) }));
  }
  const productionTopicPolicy = { Version: "2012-10-17", Statement: [
    { Sid: "OwnerManage", Effect: "Allow", Principal: { AWS: "arn:aws:iam::433464105528:root" }, Action: ["SNS:GetTopicAttributes", "SNS:Publish"], Resource: "arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events" },
    { Sid: "AllowSesPlatformConfigSets", Effect: "Allow", Principal: { Service: "ses.amazonaws.com" }, Action: "SNS:Publish", Resource: "arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events",
      Condition: { StringEquals: { "aws:SourceAccount": "433464105528" }, ArnLike: { "aws:SourceArn": "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-platform-*" } } },
  ] };

  it("passes on the hand-built production shapes, without changing anything", () => {
    const vps = setup();
    seedProduction(vps, productionTopicPolicy);
    const result = vps.run("verify-event-pipeline.sh", [], env);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("approved configuration sets: unnatify-prod-platform-*");
    expect(vps.calls().some((call) => MUTATING.test(call))).toBe(false);
  });

  it.each([
    ["a management statement for any principal", { ...productionTopicPolicy, Statement: [{ ...productionTopicPolicy.Statement[0], Principal: { AWS: "*" } }, productionTopicPolicy.Statement[1]] }],
    ["SES allowed from every configuration set", { ...productionTopicPolicy, Statement: [productionTopicPolicy.Statement[0], { ...productionTopicPolicy.Statement[1], Condition: { StringEquals: { "aws:SourceAccount": "433464105528" }, ArnLike: { "aws:SourceArn": "arn:aws:ses:ap-south-1:433464105528:configuration-set/*" } } }] }],
    ["SES without a source account", { ...productionTopicPolicy, Statement: [productionTopicPolicy.Statement[0], { ...productionTopicPolicy.Statement[1], Condition: { ArnLike: { "aws:SourceArn": "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-platform-*" } } }] }],
    ["another account's principal", { ...productionTopicPolicy, Statement: [{ ...productionTopicPolicy.Statement[0], Principal: { AWS: "arn:aws:iam::183631350701:root" } }, productionTopicPolicy.Statement[1]] }],
  ])("fails closed on a topic policy with %s", (_label, policy) => {
    const vps = setup();
    seedProduction(vps, policy);
    const result = vps.run("verify-event-pipeline.sh", [], env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("STOP: verification failed");
  });
});
