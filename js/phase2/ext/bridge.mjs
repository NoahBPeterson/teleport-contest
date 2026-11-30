// bridge.mjs — run asynchronous extension code inside the transpiled engine
// (phase2/extensions/API.md §1 "Sequential Execution").
//
// The engine is a stack of C generators (js/generated-y); it stops only by
// yielding. Module callbacks are ordinary async JavaScript. To wait for one,
// the engine yields { nhYield: 'await', promise }: Y.trampoline (js/yield-rt.js)
// awaits the promise and resumes the engine with its result. The whole C stack
// stays suspended meanwhile, so the game is paused at a well-defined point.
//
// A callback in turn calls operations that run C code (pline, des.*). Those
// must run on the engine's stack, not on the callback's promise chain: each
// such operation queues a job (cjob) that the waiting engine frame runs with
// yield*, so a --More-- inside it parks for a key like any native prompt.

/** Wait for a promise from inside an engine generator; rethrows its rejection here. */
export function* awaitPromise(promise) {
    const r = yield { nhYield: 'await', promise: promise.then((value) => ({ value }), (error) => ({ error })) };
    if ('error' in r) throw r.error;
    return r.value;
}

/** Frames of the module code now running, innermost last (a job may reach another hook). */
const frames = [];

/**
 * Run start() (module code that may return a promise) to completion on the
 * engine's stack, running the C jobs it queues as they arrive.
 * @param {() => any} start
 */
export function* runModule(start) {
    const frame = { jobs: [], done: null, wake: null };
    frames.push(frame);
    try {
        Promise.resolve().then(start).then((value) => ({ value }), (error) => ({ error }))
            .then((r) => { frame.done = r; frame.wake?.(); });
        for (;;) {
            const job = frame.jobs.shift();
            if (job) {
                try { job.resolve(yield* job.run()); } catch (e) {
                    if (e?.__bootExit !== undefined) throw e; // the game ended (exit()); not the module's error
                    job.reject(e);
                }
                continue;
            }
            if (frame.done) {
                if ('error' in frame.done) throw frame.done.error;
                return frame.done.value;
            }
            yield* awaitPromise(new Promise((wake) => { frame.wake = wake; }));
            frame.wake = null;
        }
    } finally {
        frames.pop();
    }
}

/**
 * Queue C work for the innermost running module frame; resolves with its result.
 * @param {() => Generator} run  a generator function calling transpiled C
 */
export const cjob = (run) => new Promise((resolve, reject) => {
    const frame = frames.at(-1);
    if (!frame) throw new Error('extension operation called outside a running callback');
    frame.jobs.push({ run, resolve, reject });
    frame.wake?.();
});
