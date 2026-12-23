/**
 * The product's vocabulary: every noun a person meets in navigation, its sections, and the verbs and statuses said on
 * rows. A navigation label is built from these and nothing else (one-vocabulary.test.ts checks every surface).
 */
export const CONCEPTS = [
	"Inbox", "Sent", "Drafts", "Done", "Junk", "Trash",
	"Conversation", "Mailbox", "Shared Mailbox", "Teammates", "Brief",
	"Search", "Compose", "Keyboard Shortcuts",
	"Settings", "Rules", "Team", "Company Notes", "Quizzes",
] as const;

/** Tabs inside a concept's page. */
export const SECTIONS = ["You", "Notifications", "People", "Health", "Files"] as const;

/** What a person does, worded once. */
export const VERBS = [
	"Done", "Move to Inbox", "Mark read", "Mark unread", "Mark read or unread", "Mark All Read", "Move to Trash",
	"Reply", "Reply all", "Forward", "Block sender", "Report phishing", "Compose",
] as const;

/** What a row may say about its message, never a place. */
export const STATUSES = ["Sending", "Draft", "Unread"] as const;

/** Words that named a place twice or hid one; none may be drawn again. */
export const RETIRED = ["Archive", "Spam", "Snooze", "Snoozed", "Outbox", "Suspicious", "All Inboxes", "Waiting on Them", "New Senders", "Everything Else", "Bring back now", "Search or do anything"] as const;

/** A message with no subject is shown with these words, and sent with none. */
export const NO_SUBJECT = "No subject";

/** The one way back from an open conversation to its list. */
export const BACK_TO_LIST = "Back to the list";
/** What a link that leads nowhere says, on its page and in the error boundary. */
export const NOT_FOUND_DESCRIPTION = "This link does not lead to any mail.";
