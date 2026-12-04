import { useEffect, useState } from "react";

type ReadOutcome<Value> =
  | { status: "ready"; value: Value }
  | { status: "failed"; error: unknown };

// The query object identifies one selection or retry, including a return to an earlier value.
export function useDebouncedRead<Query extends object, Value>(
  query: Query | null,
  delayMs: number,
  read: (query: Query, signal: AbortSignal) => Promise<Value>,
) {
  const [state, setState] = useState<{
    latest?: Value;
    settled?: { query: Query; outcome: ReadOutcome<Value> };
  }>({});

  useEffect(() => {
    if (query === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const value = await read(query, signal);
        if (signal.aborted) return;
        setState({ latest: value, settled: { query, outcome: { status: "ready", value } } });
      } catch (error) {
        if (signal.aborted) return;
        setState((previous) => ({
          ...previous,
          settled: { query, outcome: { status: "failed", error } },
        }));
      }
    }, delayMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, delayMs, read]);

  return {
    current: state.settled?.query === query ? state.settled.outcome : undefined,
    latest: state.latest,
  };
}
