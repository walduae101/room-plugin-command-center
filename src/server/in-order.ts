const lastWork = new Map<string, Promise<unknown>>();

/** Runs work with the same key one after the other. What went wrong before does not stop the next. */
export function inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
  const mine = (lastWork.get(key) ?? Promise.resolve()).then(work, work);
  const done = mine.then(
    () => undefined,
    () => undefined,
  );
  lastWork.set(key, done);
  void done.then(() => {
    if (lastWork.get(key) === done) lastWork.delete(key);
  });
  return mine;
}
