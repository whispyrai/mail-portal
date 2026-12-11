/**
 * The first successful attempt wins. A slow primary starts one hedge after `delay`.
 * Retry when all running attempts have failed, up to `attempts` in total.
 */
export async function firstUsable<T>(input: {
	primary(signal: AbortSignal): Promise<T>;
	backup(signal: AbortSignal, failure?: unknown): Promise<T>;
	delay: number;
	budget: number;
	attempts?: number;
	signal?: AbortSignal;
}) {
	const controller = new AbortController();
	const attempts = input.attempts ?? 2;
	let hedge: ReturnType<typeof setTimeout>;
	let deadline: ReturnType<typeof setTimeout>;
	let cancel: () => void;
	try {
		return await new Promise<T>((resolve, reject) => {
			cancel = () => reject(input.signal?.reason);
			if (input.signal?.aborted) return cancel();
			input.signal?.addEventListener("abort", cancel, { once: true });
			const until = Date.now() + input.budget;
			let launched = 0;
			let failures = 0;
			const launch = (error?: unknown) => {
				clearTimeout(hedge);
				if (launched === attempts || controller.signal.aborted || (launched && Date.now() >= until)) return;
				const attempt = launched++ ? input.backup(controller.signal, error) : input.primary(controller.signal);
				if (launched === 1 && attempts > 1) hedge = setTimeout(launch, input.delay);
				void attempt.then(resolve, (failure: unknown) => {
					failures++;
					if (failures !== launched) return;
					launch(failure);
					if (failures === launched) reject(failure);
				});
			};
			deadline = setTimeout(() => reject(new DOMException("AI deadline reached", "TimeoutError")), input.budget);
			launch();
		});
	} finally {
		clearTimeout(hedge!);
		clearTimeout(deadline!);
		input.signal?.removeEventListener("abort", cancel!);
		controller.abort();
	}
}
