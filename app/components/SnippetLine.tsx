import type { ReactNode } from "react";
import { rtlClause } from "~/lib/mail-body";
import { BidiText } from "~/components/ui/BidiText";

// The opening words never give way; the clause gives way only once the words after it, which take what is left, are gone.
const PART = ["max-w-full shrink-0", "min-w-0", "min-w-0 flex-1"];

/**
 * A preview line, cut at its end. An English line with an Arabic clause is cut part by part, the last part first, so
 * the clause keeps its first words; one cut across the whole line would keep the clause's last words instead.
 * `className` carries the display (flex, or hidden at a size).
 */
export function SnippetLine({ text, highlight = (part) => part, className }: { text: string; highlight?: (text: string) => ReactNode; className: string }) {
	const clause = rtlClause(text);
	if (!clause) {
		return (
			<span className={`min-w-0 overflow-hidden ${className}`}>
				{/* Only as wide as its words, so an Arabic preview sits right after the subject instead of across the row. */}
				<BidiText as="span" text={text} highlight={highlight} className="min-w-0 truncate" />
			</span>
		);
	}
	const parts = [text.slice(0, clause.start), text.slice(clause.start, clause.end), text.slice(clause.end)];
	return (
		<span dir="ltr" className={`min-w-0 overflow-hidden ${className}`}>
			{parts.map((part, index) => part && (
				<span key={index} dir={index === 1 ? "rtl" : "ltr"} className={`overflow-hidden text-ellipsis whitespace-pre ${PART[index]}`}>
					{highlight(part.replace(/\s+/g, " "))}
				</span>
			))}
		</span>
	);
}
