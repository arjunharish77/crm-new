"use client";

import "./crm.css";
import type { ComponentType } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { FeeTableBlock } from "./fee-table";
import { InterviewBlock } from "./interview";
import { JourneyBlock } from "./journey";
import { PaymentsBlock, PayLinkBlock, PayReturnBlock } from "./payments";
import { EligibilityBlock, ProgrammeDetailsBlock, ProgrammeListBlock } from "./programmes";
import { AccountButtonBlock, SignInBlock } from "./sign-in";
import { SignInLinkBlock, StaffOpenBlock } from "./staff";
import { EnquiryFormBlock, StartFormBlock } from "./start";
import { SubmissionFormBlock } from "./submission-form";
import { DocumentsBlock, MessagesBlock, MySubmissionsBlock, ProfileBlock, SubmissionStatusBlock } from "./submissions";

// The blocks that show the workspace's or the person's own data. Each gets its node; the page's data comes from
// usePortalSite(). In the builder and the preview they show sample content.
export type CrmBlock = ComponentType<{ node: PortalNode }>;
export const CRM_BLOCKS: Record<string, CrmBlock> = {
  programmeList: ProgrammeListBlock, programmeDetails: ProgrammeDetailsBlock, eligibilityCheck: EligibilityBlock, feeTable: FeeTableBlock, enquiryForm: EnquiryFormBlock, startForm: StartFormBlock,
  signIn: SignInBlock, accountButton: AccountButtonBlock, mySubmissions: MySubmissionsBlock, journey: JourneyBlock, submissionForm: SubmissionFormBlock, submissionStatus: SubmissionStatusBlock, documents: DocumentsBlock, payments: PaymentsBlock, interview: InterviewBlock, messages: MessagesBlock, profile: ProfileBlock,
  // Pages every portal has by itself (render.ts); not in the builder's list.
  payReturn: PayReturnBlock, payLink: PayLinkBlock, signInLink: SignInLinkBlock, staffOpen: StaffOpenBlock,
};
