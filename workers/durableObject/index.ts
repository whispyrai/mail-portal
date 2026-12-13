import { MailboxAutomation } from "./mailbox-automation.ts";

/** The mailbox Durable Object. Its methods live in the layer files, one seam each, chained from mailbox-reads.ts to mailbox-automation.ts. */
export class MailboxDO extends MailboxAutomation {
  declare __DURABLE_OBJECT_BRAND: never;
}
