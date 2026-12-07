import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useJunctionStream } from '@/hooks/useJunctionStream';

/** Minimal EventSource stand-in that records every stream the hook opens. */
class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners: Record<string, ((e: MessageEvent<string>) => void)[]> = {};
  constructor(public url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent<string>) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
  snapshot(data: object) {
    this.readyState = FakeEventSource.OPEN;
    for (const fn of this.listeners.snapshot ?? []) fn({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
  /** What the browser does on a non-200 response: close for good, then fire error. */
  failHttp() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
  /** A network drop: the browser keeps CONNECTING and retries by itself. */
  dropNetwork() {
    this.readyState = FakeEventSource.CONNECTING;
    this.onerror?.();
  }
}

const latest = () => FakeEventSource.all[FakeEventSource.all.length - 1]!;

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.all = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Regression (4fc7c9a): after a 502 the browser closed the stream for good and the console
// stayed "Offline" until a manual reload.
describe('useJunctionStream reconnects after the browser gives up', () => {
  it('reopens a closed stream with backoff and goes live again', () => {
    const { result } = renderHook(() => useJunctionStream('junction-a'));
    expect(FakeEventSource.all).toHaveLength(1);

    act(() => latest().failHttp());
    expect(result.current.link).toBe('offline');
    expect(FakeEventSource.all[0]!.closed).toBe(true);

    act(() => vi.advanceTimersByTime(999));
    expect(FakeEventSource.all).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeEventSource.all).toHaveLength(2);

    // Second failure waits longer (2 s).
    act(() => latest().failHttp());
    act(() => vi.advanceTimersByTime(1_999));
    expect(FakeEventSource.all).toHaveLength(2);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeEventSource.all).toHaveLength(3);

    act(() => latest().snapshot({ junctionId: 'junction-a', version: 7 }));
    expect(result.current.link).toBe('live');
    expect(result.current.view?.version).toBe(7);

    // A snapshot resets the backoff to 1 s.
    act(() => latest().failHttp());
    act(() => vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.all).toHaveLength(4);
  });

  it('leaves network drops to the browser instead of opening a second stream', () => {
    renderHook(() => useJunctionStream('junction-a'));
    act(() => latest().dropNetwork());
    act(() => vi.advanceTimersByTime(30_000));
    expect(FakeEventSource.all).toHaveLength(1);
    expect(FakeEventSource.all[0]!.closed).toBe(false);
  });

  it('does not reopen after unmount', () => {
    const { unmount } = renderHook(() => useJunctionStream('junction-a'));
    act(() => latest().failHttp());
    unmount();
    act(() => vi.advanceTimersByTime(30_000));
    expect(FakeEventSource.all).toHaveLength(1);
  });

  // Regression (235a5e8): the 3 s watchdog judged a new junction by the old one's heartbeat.
  it('starts a switched junction as connecting, not offline', () => {
    const { result, rerender } = renderHook(({ id }) => useJunctionStream(id), { initialProps: { id: 'junction-a' } });
    act(() => latest().snapshot({ junctionId: 'junction-a', version: 1 }));
    act(() => vi.advanceTimersByTime(2_500));
    rerender({ id: 'junction-b' });
    act(() => vi.advanceTimersByTime(1_500));
    expect(result.current.link).toBe('connecting');
    expect(FakeEventSource.all[0]!.closed).toBe(true);
    expect(latest().url).toContain('/junctions/junction-b/stream');
  });
});
