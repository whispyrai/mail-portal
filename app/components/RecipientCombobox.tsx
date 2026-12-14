import { Tooltip } from "@cloudflare/kumo";
import { Popover } from "@cloudflare/kumo/primitives/popover";
import { XIcon } from "@phosphor-icons/react";
import {
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type ChangeEvent,
	type ClipboardEvent,
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import {
	isValidRecipientAddress,
	normalizedAddress,
	parseRecipientText,
	RECIPIENT_FIELDS,
	type RecipientField,
	type RecipientFieldValues,
} from "../../shared/recipient-addresses.ts";
import {
	applyRecipientComboboxKeyEvent,
	filterRecipientSuggestions,
	mergeRecipients,
	recipientName,
	serializeRecipients,
	splitFinishedRecipients,
} from "../lib/recipient-input.ts";
import { useRecipientSuggestions } from "../queries/recipient-suggestions.ts";
import { BidiText } from "~/components/ui/BidiText";

const FIELD_LABELS: Record<RecipientField, string> = {
	to: "To",
	cc: "Cc",
	bcc: "Bcc",
};

export type RecipientComboboxProps = {
	id: string;
	label: string;
	field: RecipientField;
	mailboxId: string;
	/** Comma-separated addresses: the recipients this field already holds. */
	value: string;
	recipients: RecipientFieldValues;
	onChange: (value: string) => void;
	placeholder?: string;
	disabled?: boolean;
	autoFocus?: boolean;
	required?: boolean;
	limit?: number;
	className?: string;
	/** An address to fix (Fix and resend): its chip starts selected and marked. */
	highlight?: string;
	/** Controls that sit at the field's end (Cc, Bcc). */
	end?: ReactNode;
};

/**
 * One recipient field. Every finished address is a chip showing exactly what
 * will be sent, so a writer can see at a glance who gets the message. Typing
 * Enter, Tab, a comma, a semicolon or a space after a full address turns the
 * text into a chip, and so does leaving the field; pasted lists split into one
 * chip per address. Text that is not an address stays a chip too, marked for
 * fixing, so nothing typed is ever dropped silently.
 */
export default function RecipientCombobox({
	id,
	label,
	field,
	mailboxId,
	value,
	recipients,
	onChange,
	placeholder,
	disabled,
	autoFocus,
	required,
	limit = 10,
	className = "",
	highlight,
	end,
}: RecipientComboboxProps) {
	const generatedId = useId().replace(/:/g, "");
	const listboxId = `${id}-${generatedId}-suggestions`;
	const statusId = `${id}-${generatedId}-status`;
	const problemId = `${id}-${generatedId}-problem`;
	const inputRef = useRef<HTMLInputElement>(null);
	const fieldRef = useRef<HTMLDivElement>(null);
	const chips = useMemo(() => parseRecipientText(value), [value]);
	const marked = highlight ? normalizedAddress(highlight) : null;
	const invalidChips = chips.filter((address) => !isValidRecipientAddress(address) || normalizedAddress(address) === marked);
	const [draft, setDraft] = useState("");
	const [focused, setFocused] = useState(false);
	const [selectedChip, setSelectedChip] = useState(() =>
		highlight ? chips.findIndex((address) => normalizedAddress(address) === normalizedAddress(highlight)) : -1,
	);
	const [activeIndex, setActiveIndex] = useState(-1);
	const [announcement, setAnnouncement] = useState("");
	// Said on screen, not only to screen readers: why an address did not appear.
	const [notice, setNotice] = useState("");
	const [dismissed, setDismissed] = useState(false);
	const token = draft.trim().toLowerCase();
	const query = useRecipientSuggestions(
		mailboxId,
		token,
		focused,
		limit,
		`${mailboxId}:${field}`,
	);
	const suggestions = useMemo(
		() => filterRecipientSuggestions(query.data ?? [], {
			...recipients,
			mailboxAddress: mailboxId,
		}),
		[query.data, recipients, mailboxId],
	);
	// Results for exactly what is typed now; until they land the last ones stay up, so the list never flickers.
	const fresh = focused && query.ready && query.debouncedToken === token && !query.isFetching;
	// Suggestions answer what is being typed: nothing shows before the first letter, and no list says "no one".
	const expanded =
		focused &&
		!disabled &&
		!dismissed &&
		token.length > 0 &&
		suggestions.length > 0;
	// A list that just appeared or changed under the pointer never takes the click meant for the field it pushed down.
	const shownAtRef = useRef(0);
	const pickArmedRef = useRef(false);
	useEffect(() => {
		if (expanded) shownAtRef.current = Date.now();
	}, [expanded, suggestions]);
	const activeSuggestion = activeIndex >= 0 ? suggestions[activeIndex] : undefined;
	// A half-typed name picks its best match on Enter. Once there is an "@" the
	// writer is typing an address, which is taken exactly as typed.
	const preselectsSuggestion = token.length > 0 && !token.includes("@");

	useEffect(() => {
		setActiveIndex(-1);
		setAnnouncement("");
		setDismissed(false);
		setDraft("");
		setNotice("");
		setSelectedChip(-1);
	}, [mailboxId, field]);

	useEffect(() => {
		setDismissed(false);
	}, [token]);

	useEffect(() => {
		// Enter picks the best match only once the matches are for what is typed now.
		setActiveIndex(expanded && fresh && preselectsSuggestion ? 0 : -1);
	}, [expanded, fresh, preselectsSuggestion, suggestions.length, token]);

	useEffect(() => {
		if (!fresh || token.length === 0) return;
		setAnnouncement(
			suggestions.length === 0 || query.isError
				? "Type the full address."
				: `${suggestions.length} recipient suggestion${suggestions.length === 1 ? "" : "s"} available.`,
		);
	}, [fresh, query.isError, suggestions.length, token.length]);

	function focusInput() {
		window.requestAnimationFrame(() => inputRef.current?.focus());
	}

	/**
	 * `flush` commits before the current event finishes, for the one path that
	 * sends in the same keystroke: Cmd/Ctrl+Enter reads the form right after.
	 */
	function addRecipients(text: string, flush = false) {
		setDraft("");
		setSelectedChip(-1);
		setActiveIndex(-1);
		// An address already in another field stays there: each address is
		// sent once, so a second chip would show a recipient the headers lack.
		const elsewhere = new Map<string, string>();
		for (const other of RECIPIENT_FIELDS) {
			if (other === field) continue;
			for (const address of parseRecipientText(recipients[other])) {
				elsewhere.set(normalizedAddress(address), FIELD_LABELS[other]);
			}
		}
		const additions = parseRecipientText(text);
		const duplicate = additions.find((address) =>
			elsewhere.has(normalizedAddress(address)),
		);
		const duplicateNotice = duplicate
			? `${duplicate} is already in ${elsewhere.get(normalizedAddress(duplicate))}.`
			: "";
		setNotice(duplicateNotice);
		const fresh = additions.filter(
			(address) => !elsewhere.has(normalizedAddress(address)),
		);
		if (fresh.length === 0) {
			if (duplicateNotice) setAnnouncement(duplicateNotice);
			return;
		}
		const next = mergeRecipients(chips, fresh);
		const apply = () => onChange(serializeRecipients(next));
		if (flush) flushSync(apply);
		else apply();
		setAnnouncement(
			next.length > chips.length
				? `${next.slice(chips.length).join(", ")} added to ${label}.`
				: `Already in ${label}.`,
		);
	}

	function removeChip(index: number) {
		const address = chips[index];
		if (address === undefined) return;
		onChange(serializeRecipients(chips.filter((_, position) => position !== index)));
		setSelectedChip(-1);
		setAnnouncement(`${address} removed from ${label}.`);
		focusInput();
	}

	function editChip(index: number) {
		const address = chips[index];
		if (address === undefined) return;
		const remaining = chips.filter((_, position) => position !== index);
		onChange(
			serializeRecipients(mergeRecipients(remaining, parseRecipientText(draft))),
		);
		setDraft(address);
		setSelectedChip(-1);
		setAnnouncement(`Editing ${address}.`);
		focusInput();
	}

	// The first field containing the failed address opens directly in edit mode.
	const editingFailure = useRef<string | null>(null);
	useEffect(() => {
		if (!marked || editingFailure.current === marked) return;
		const index = chips.findIndex((address) => normalizedAddress(address) === marked);
		if (index < 0) return;
		editingFailure.current = marked;
		editChip(index);
		// Selected from its end back to its start, so a narrow field shows where the address begins, never "ounce-test@…".
		window.requestAnimationFrame(() => {
			const input = inputRef.current;
			input?.setSelectionRange(0, input.value.length, "backward");
			if (input) input.scrollLeft = 0;
		});
	}, [chips, marked]);

	function handleChange(event: ChangeEvent<HTMLInputElement>) {
		const text = event.target.value;
		setSelectedChip(-1);
		setNotice("");
		const { finished, pending } = splitFinishedRecipients(text);
		if (finished.trim()) {
			addRecipients(finished);
			setDraft(pending);
			return;
		}
		if (/\s$/.test(text) && isValidRecipientAddress(text.trim())) {
			addRecipients(text);
			return;
		}
		setDraft(text);
	}

	function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
		const pasted = event.clipboardData.getData("text/plain");
		const addresses = parseRecipientText(pasted);
		const isList = addresses.length > 1 || /[,;\r\n<]/.test(pasted);
		if (!isList && !(addresses.length === 1 && isValidRecipientAddress(addresses[0]!))) {
			return;
		}
		event.preventDefault();
		// Commit exactly what the field would hold after the paste, so pasting
		// over a selection replaces it rather than keeping it as a recipient.
		const input = event.currentTarget;
		const start = input.selectionStart ?? draft.length;
		const end = input.selectionEnd ?? start;
		addRecipients(`${draft.slice(0, start)}${pasted}${draft.slice(end)}`);
	}

	function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (event.nativeEvent.isComposing) return;
		// Cmd/Ctrl+Enter always sends. It commits exactly what was typed, before
		// the send reads the form, and never quietly picks a suggestion instead.
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			if (draft.trim()) addRecipients(draft, true);
			return;
		}
		const action = applyRecipientComboboxKeyEvent(
			event,
			activeIndex,
			expanded ? suggestions.length : 0,
			expanded,
		);
		if (action.kind === "close") {
			setDismissed(true);
			setActiveIndex(-1);
			setAnnouncement("Recipient suggestions closed.");
			return;
		}
		if (action.kind === "move") {
			setActiveIndex(action.index);
			setAnnouncement(`${suggestions[action.index]?.address ?? ""}, option ${action.index + 1} of ${suggestions.length}.`);
			return;
		}
		if (action.kind === "accept") {
			const selected = suggestions[action.index];
			if (selected) addRecipients(selected.address);
			return;
		}

		const input = event.currentTarget;
		const caretAtStart = input.selectionStart === 0 && input.selectionEnd === 0;
		switch (event.key) {
			case "Enter":
				// Never an implicit form submit: Enter finishes the address.
				event.preventDefault();
				if (draft.trim()) addRecipients(draft);
				return;
			case "Tab":
				if (draft.trim()) addRecipients(draft);
				return;
			case "Backspace":
			case "Delete":
				if (selectedChip >= 0) {
					event.preventDefault();
					removeChip(selectedChip);
				} else if (event.key === "Backspace" && caretAtStart && chips.length > 0) {
					// First press marks the last chip, the second removes it, so one
					// stray key never drops a recipient unnoticed.
					event.preventDefault();
					setSelectedChip(chips.length - 1);
					setAnnouncement(`${chips.at(-1)} selected. Press Backspace again to remove it.`);
				}
				return;
			case "ArrowLeft":
				if (selectedChip > 0 || (selectedChip < 0 && caretAtStart && chips.length > 0)) {
					event.preventDefault();
					const next = selectedChip < 0 ? chips.length - 1 : selectedChip - 1;
					setSelectedChip(next);
					setAnnouncement(`${chips[next]} selected.`);
				}
				return;
			case "ArrowRight":
				if (selectedChip >= 0) {
					event.preventDefault();
					const next = selectedChip + 1 < chips.length ? selectedChip + 1 : -1;
					setSelectedChip(next);
					if (next >= 0) setAnnouncement(`${chips[next]} selected.`);
				}
				return;
			case "Escape":
				if (selectedChip >= 0) {
					event.preventDefault();
					event.stopPropagation();
					setSelectedChip(-1);
				}
				return;
			default:
				if (selectedChip >= 0 && event.key.length === 1) setSelectedChip(-1);
		}
	}

	// Chip buttons keep focus in the input, so using them never commits or
	// loses what is being typed.
	const keepInputFocus = (event: MouseEvent) => event.preventDefault();

	return (
		<div className={`relative min-w-0 ${className}`}>
			<div
				ref={fieldRef}
				onMouseDown={(event) => {
					if (event.target !== event.currentTarget) return;
					event.preventDefault();
					inputRef.current?.focus();
				}}
				className={`flex w-full cursor-text flex-wrap items-center gap-1.5 rounded-md border bg-kumo-control px-2 py-1.5 focus-within:ring-2 focus-within:ring-kumo-ring ${invalidChips.length > 0 ? "border-kumo-danger" : "border-kumo-line"} ${disabled ? "cursor-not-allowed opacity-50" : ""}`}
			>
				<label htmlFor={id} className="shrink-0 pe-1 text-sm text-kumo-subtle">
					{label}
				</label>
				<div role="list" aria-label={`${label} recipients`} className="contents">
					{chips.map((address, index) => {
						const invalid = !isValidRecipientAddress(address) || normalizedAddress(address) === marked;
						const selected = index === selectedChip;
						const name = recipientName(address);
						return (
							<span
								key={`${address}-${index}`}
								role="listitem"
								data-recipient-chip={address}
								data-invalid={invalid || undefined}
								className={`inline-flex min-h-8 max-w-full items-center gap-0.5 rounded-full border ps-2.5 pe-0.5 text-sm ${
									invalid
										? "border-kumo-danger bg-kumo-danger-tint text-kumo-danger"
										: "border-kumo-line bg-kumo-fill text-kumo-default"
								} ${selected ? "ring-2 ring-kumo-brand" : ""}`}
							>
<Tooltip content={invalid ? `Click to fix ${address}` : `Edit ${address}`} asChild>
								<button
									type="button"
									tabIndex={-1}
									disabled={disabled}
									onMouseDown={keepInputFocus}
									onClick={() => editChip(index)}
									className="min-w-0 truncate text-start"
								>
									{invalid && <span className="sr-only">Fix this address: </span>}
									{name ? (
										<>
											<BidiText as="span" text={name} className="font-medium" />{" "}
											<span dir="ltr" className="text-kumo-subtle">{address}</span>
										</>
									) : (
										<span dir="ltr">{address}</span>
									)}
								</button>
								</Tooltip>
								<button
									type="button"
									tabIndex={-1}
									disabled={disabled}
									onMouseDown={keepInputFocus}
									onClick={() => removeChip(index)}
									aria-label={`Remove ${address}`}
									className="flex size-7 shrink-0 items-center justify-center rounded-full text-kumo-subtle hover:bg-kumo-fill-hover hover:text-kumo-default"
								>
									<XIcon size={12} weight="bold" />
								</button>
							</span>
						);
					})}
				</div>
				<input
					ref={inputRef}
					id={id}
					type="text"
					role="combobox"
					aria-label={label}
					aria-autocomplete="list"
					aria-controls={listboxId}
					aria-expanded={expanded}
					aria-activedescendant={activeSuggestion ? `${listboxId}-option-${activeIndex}` : undefined}
					aria-describedby={invalidChips.length > 0 ? `${statusId} ${problemId}` : statusId}
					aria-required={required || undefined}
					aria-invalid={invalidChips.length > 0 || undefined}
					value={draft}
					placeholder={chips.length === 0 ? placeholder : undefined}
					disabled={disabled}
					autoFocus={autoFocus}
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
					inputMode="email"
					onChange={handleChange}
					onPaste={handlePaste}
					onFocus={() => {
						setFocused(true);
						setDismissed(false);
					}}
					onBlur={() => {
						if (draft.trim()) addRecipients(draft);
						setFocused(false);
						setActiveIndex(-1);
						setSelectedChip(-1);
					}}
					onKeyDown={handleKeyDown}
					// An address being edited takes the room it needs, a row of its own if it must, so its start never scrolls away.
					style={draft ? { minWidth: `min(9rem, ${draft.length + 2}ch)` } : undefined}
					// Narrow until something is typed, so adding a recipient never opens a new row and moves the fields below.
					className={`min-h-8 flex-1 bg-transparent px-1 text-base text-kumo-default sm:text-sm outline-none placeholder:text-kumo-subtle disabled:cursor-not-allowed ${
						draft || chips.length === 0 ? "min-w-[5rem]" : "min-w-8"
					}`}
				/>
				{end && <span className="ms-auto flex shrink-0 items-center">{end}</span>}
			</div>
			{notice && (
				<p role="status" aria-live="polite" className="mt-1 text-xs text-kumo-subtle">
					{notice}
				</p>
			)}
			{invalidChips.length > 0 && (
				<p id={problemId} className="mt-1 text-xs font-medium text-kumo-danger">
					{invalidChips.length === 1
						? `Check ${invalidChips[0]}: click it to fix it.`
						: `Check ${invalidChips.length} addresses: click one to fix it.`}
				</p>
			)}

			{/* The list floats in the overlay layer under its field: nothing below it moves, and focus stays in the field. Open follows the field alone. */}
			<Popover.Root open={expanded} modal={false}>
				<Popover.Portal>
					<Popover.Positioner anchor={fieldRef} side="bottom" align="start" sideOffset={4} className="w-(--anchor-width)">
						<Popover.Popup
							id={listboxId}
							role="listbox"
							aria-label={`${label} suggestions`}
							initialFocus={false}
							finalFocus={false}
							className="max-h-44 overflow-y-auto rounded-lg border border-kumo-line bg-kumo-elevated p-1 shadow-sm"
						>
							{suggestions.map((suggestion, index) => (
								<button
									key={suggestion.address}
									id={`${listboxId}-option-${index}`}
									type="button"
									role="option"
									aria-selected={index === activeIndex}
									tabIndex={-1}
									onMouseDown={(event) => {
										keepInputFocus(event);
										pickArmedRef.current = Date.now() - shownAtRef.current > 350;
									}}
									onMouseMove={() => setActiveIndex(index)}
									onClick={() => {
										if (pickArmedRef.current) addRecipients(suggestion.address);
										pickArmedRef.current = false;
									}}
									className={`flex w-full min-w-0 flex-col items-start rounded-md px-3 py-1.5 text-start text-sm text-kumo-default ${index === activeIndex ? "bg-kumo-fill" : "hover:bg-kumo-tint"}`}
								>
									{recipientName(suggestion.address) && (
										<BidiText as="span" text={recipientName(suggestion.address)!} className="max-w-full truncate font-medium" />
									)}
									<span dir="ltr" className={`max-w-full truncate ${recipientName(suggestion.address) ? "text-xs text-kumo-subtle" : "font-medium"}`}>{suggestion.address}</span>
								</button>
							))}
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
			<p id={statusId} className="sr-only" role="status" aria-live="polite" aria-atomic="true">
				{announcement}
			</p>
		</div>
	);
}
