// Communications contracts shared by the CRM and the communications service (P1_PLAN E1/E6).
// Rule: nothing here imports the CRM (`@/...`), Next.js, React, pg, ioredis, bullmq or an AWS SDK;
// tests/communication-contracts.test.ts and the eslint override enforce it.
export * from "./envelopes";
export * from "./errors";
export * from "./internal-api";
export * from "./signature";
export * from "./version";
export * from "./workloads";
