export async function firstUsable<T>(input: {
	primary(signal: AbortSignal): Promise<T>;
	backup(signal: AbortSignal, failure?: unknown): Promise<T>;
	delay: number;
	budget: number;
	signal?: AbortSignal;
}) {
	const controller = new AbortController();
	let hedge: ReturnType<typeof setTimeout>;
	let deadline: ReturnType<typeof setTimeout>;
	let cancel: () => void;
	try {
		return await new Promise<T>((resolve, reject) => {
			cancel = () => reject(input.signal?.reason);
			if (input.signal?.aborted) return cancel();
			input.signal?.addEventListener("abort", cancel, { once: true });
			let failures = 0;
			let started = false;
			const failed = (error: unknown) => {
				if (++failures === 2) reject(error);
			};
			const startBackup = (error?: unknown) => {
				if (started || controller.signal.aborted) return;
				started = true;
				clearTimeout(hedge);
				if (Date.now() >= until) return;
				void input.backup(controller.signal, error).then(resolve, failed);
			};
			const until = Date.now() + input.budget;
			deadline = setTimeout(() => reject(new DOMException("AI deadline reached", "TimeoutError")), input.budget);
			hedge = setTimeout(startBackup, input.delay);
			void input.primary(controller.signal).then(resolve, (error: unknown) => {
				failed(error);
				startBackup(error);
			});
		});
	} finally {
		clearTimeout(hedge!);
		clearTimeout(deadline!);
		input.signal?.removeEventListener("abort", cancel!);
		controller.abort();
	}
}
