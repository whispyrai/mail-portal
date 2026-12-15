import { Button } from "@cloudflare/kumo";
import { ArrowLeftIcon } from "@phosphor-icons/react";

export function BackButton({ onClick, label }: { onClick(): void; label: string }) {
	return <Button variant="ghost" shape="square" size="base" icon={<ArrowLeftIcon size={18} className="rtl:-scale-x-100" />} onClick={onClick} aria-label={label} className="shrink-0" />;
}
