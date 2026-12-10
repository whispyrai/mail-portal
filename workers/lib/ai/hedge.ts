/**
 * The first attempt that succeeds wins. Another attempt starts when the running ones are slow (after `delay`, then
 * three times that) or one fails, up to `attempts` in total, so one slow or rejected answer never decides the result.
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
				if (launched < attempts) hedge = setTimeout(launch, input.delay * (2 * launched - 1));
				void attempt.then(resolve, (failure: unknown) => {
					failures++;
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
