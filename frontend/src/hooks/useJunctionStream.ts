import { useEffect, useRef, useState } from 'react';
import { API_BASE, type JunctionView } from '@/lib/api';

export type Link = 'connecting' | 'live' | 'offline';

/** Backoff before re-opening a stream the browser gave up on (ms). */
const RETRY_MS = [1_000, 2_000, 5_000, 10_000];

/**
 * Live junction snapshot over Server-Sent Events. EventSource retries network drops by itself,
 * but gives up for good on an HTTP error (e.g. a 502 from the hosting proxy while the backend
 * restarts), so in that case we open a fresh stream ourselves with a backoff.
 * We also mark the link offline if no message arrives for 3 s (server sends a 1 s heartbeat).
 */
/** True only when the server answers 404 for this junction; any other answer or failure means "try again". */
async function junctionMissing(junctionId: string): Promise<boolean> {
  try {
    const r = await fetch(`${API_BASE}/junctions/${encodeURIComponent(junctionId)}`);
    return r.status === 404;
  } catch {
    return false;
  }
}

export function useJunctionStream(junctionId: string | null) {
  const [view, setView] = useState<JunctionView | null>(null);
  const [link, setLink] = useState<Link>('connecting');
  const lastMessage = useRef(0);

  useEffect(() => {
    if (!junctionId) return;
    setView(null);
    lastMessage.current = 0; // the watchdog must not judge this stream by the previous junction's heartbeat
    setLink('connecting');

    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let disposed = false;

    const open = () => {
      es = new EventSource(`${API_BASE}/junctions/${encodeURIComponent(junctionId)}/stream`);
      es.addEventListener('snapshot', (e) => {
        attempt = 0;
        lastMessage.current = Date.now();
        setLink('live');
        setView(JSON.parse((e as MessageEvent<string>).data) as JunctionView);
      });
      es.onerror = () => {
        setLink('offline');
        if (es?.readyState === EventSource.CLOSED && !disposed && !retryTimer) {
          es.close();
          retryTimer = setTimeout(async () => {
            // A 404 is not temporary: the junction is gone (e.g. the server's database was reset).
            // Stop here; the console's junction list refresh moves the selection elsewhere.
            const gone = await junctionMissing(junctionId);
            retryTimer = null;
            if (!disposed && !gone) open();
          }, RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)]);
        }
      };
    };
    open();

    const watchdog = setInterval(() => {
      if (lastMessage.current && Date.now() - lastMessage.current > 3_000) setLink('offline');
    }, 1_000);
    return () => {
      disposed = true;
      clearInterval(watchdog);
      if (retryTimer) clearTimeout(retryTimer);
      es?.close();
    };
  }, [junctionId]);

  return { view, link };
}
