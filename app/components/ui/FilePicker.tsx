import { Button } from "@cloudflare/kumo";
import { UploadSimpleIcon } from "@phosphor-icons/react";
import { useRef } from "react";

export function FilePicker({ label, accept, multiple, onFiles }: {
	label: string;
	accept?: string;
	multiple?: boolean;
	onFiles(files: File[]): void;
}) {
	const input = useRef<HTMLInputElement>(null);
	return <div>
		<input hidden ref={input} type="file" accept={accept} multiple={multiple} onChange={(event) => {
			const files = [...(event.currentTarget.files ?? [])];
			event.currentTarget.value = "";
			if (files.length) onFiles(files);
		}} />
		<Button variant="secondary" type="button" icon={<UploadSimpleIcon size={16} />} onClick={() => input.current?.click()}>{label}</Button>
	</div>;
}
