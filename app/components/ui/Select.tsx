import { Button, Combobox } from "@cloudflare/kumo";
import { CaretDownIcon, CheckIcon } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { Sheet, useIsPhone } from "./Sheet";

export type SelectOption<V extends string> = { value: V; label: string; detail?: string };

type SelectProps<V extends string> = {
	value: V;
	onChange(next: V): void;
	options: SelectOption<V>[];
	/** Visible label; without one, pass aria-label. */
	label?: string;
	"aria-label"?: string;
	size?: "sm" | "base";
	disabled?: boolean;
	className?: string;
	empty?: string;
	/** Where the desktop list opens; it still flips when there is no room. */
	side?: "top" | "bottom";
};

/**
 * The house select (law 3.2), never a native <select>. On desktop a button that opens a searchable list
 * (search shows from 8 options); on a phone a bottom sheet of the options, with no keyboard (law 7.7).
 */
export function Select<V extends string>(props: SelectProps<V>) {
	const phone = useIsPhone();
	const { label, "aria-label": ariaLabel, className } = props;
	return (
		// Kumo keeps a text row for even a hidden label; with no visible one the label leaves the flow.
		<div className={`min-w-0 ${label ? "" : "[&>div>label]:sr-only"} ${className ?? ""}`}>
			{phone ? <PhoneSelect {...props} /> : <DesktopSelect {...props} label={label} />}
		</div>
	);
}

function DesktopSelect<V extends string>({ value, onChange, options, label, "aria-label": ariaLabel, size = "base", disabled, empty = "Nothing matches", side }: SelectProps<V>) {
	const selected = options.find((option) => option.value === value) ?? null;
	return (
		<Combobox
			items={options}
			value={selected}
			onValueChange={(next) => next && onChange((next as SelectOption<V>).value)}
			itemToStringLabel={(option) => (option as SelectOption<V>).label}
			isItemEqualToValue={(a, b) => (a as SelectOption<V>).value === (b as SelectOption<V>).value}
			label={label ?? (ariaLabel && <span className="sr-only">{ariaLabel}</span>)}
			size={size}
			disabled={disabled}
			// Without a search box nothing is typed, so every option stays listed (never filtered by the chosen one's name).
			filter={options.length > 7 ? undefined : null}
		>
			<Combobox.TriggerValue className="w-full min-w-0 text-start" />
			<Combobox.Content side={side}>
				{options.length > 7 && <Combobox.Input placeholder="Search" aria-label="Search options" />}
				<Combobox.Empty>{empty}</Combobox.Empty>
				<Combobox.List>
					{(option: SelectOption<V>) => (
						<Combobox.Item key={option.value} value={option}>
							<span className="block truncate">{option.label}</span>
							{option.detail && <span className="block truncate text-xs text-kumo-subtle">{option.detail}</span>}
						</Combobox.Item>
					)}
				</Combobox.List>
			</Combobox.Content>
		</Combobox>
	);
}

function PhoneSelect<V extends string>({ value, onChange, options, label, "aria-label": ariaLabel, size = "base", disabled }: SelectProps<V>) {
	const [open, setOpen] = useState(false);
	const selected = options.find((option) => option.value === value);
	const title = label ?? ariaLabel ?? "Choose";
	const trigger: ReactNode = (
		<Button variant="secondary" size={size} disabled={disabled} onClick={() => setOpen(true)} className="w-full justify-between">
			<span className="truncate">{selected?.label}</span>
			<CaretDownIcon size={14} aria-hidden="true" className="text-kumo-subtle" />
		</Button>
	);
	return (
		<>
			{label ? (
				<label className="grid gap-2 text-base font-medium text-kumo-default">
					{label}
					{trigger}
				</label>
			) : trigger}
			<Sheet open={open} onOpenChange={setOpen} title={title}>
				<ul className="grid">
					{options.map((option) => (
						<li key={option.value}>
							<button
								type="button"
								aria-pressed={option.value === value}
								onClick={() => {
									onChange(option.value);
									setOpen(false);
								}}
								className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-start text-base text-kumo-default hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
							>
								<span className="min-w-0 flex-1">
									<span className="block truncate">{option.label}</span>
									{option.detail && <span className="block truncate text-sm text-kumo-subtle">{option.detail}</span>}
								</span>
								{option.value === value && <CheckIcon size={16} aria-hidden="true" />}
							</button>
						</li>
					))}
				</ul>
			</Sheet>
		</>
	);
}
