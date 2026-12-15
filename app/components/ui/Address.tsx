import { Fragment } from "react";

/** An address shown whole: it may wrap after the @ or a dot, never inside a word unless one word alone is wider than the line. */
export function Address({ address, className = "" }: { address: string; className?: string }) {
	return <span dir="ltr" className={`break-words ${className}`}>
		{address.split(/(?<=[@.])/).map((part, index) => <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>)}
	</span>;
}
