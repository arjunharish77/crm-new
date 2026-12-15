// Communications P1 (p1-1 Task P1-1.1, engineering choice E6): the Group 2 signing primitives now
// live in the shared contracts package (packages/communication-contracts/src/signature.ts) so the
// communications service can use them without importing the CRM graph. This file keeps the old
// import path working: the exports are the very same objects (tests/communication-contracts.test.ts).
export * from "@comm/contracts/signature";
