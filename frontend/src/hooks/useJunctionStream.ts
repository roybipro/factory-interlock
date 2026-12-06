import { useEffect, useRef, useState } from 'react';
import { API_BASE, type JunctionView } from '@/lib/api';

export type Link = 'connecting' | 'live' | 'offline';

/**
 * Live junction snapshot over Server-Sent Events. EventSource reconnects by itself;
 * we additionally mark the link offline if no message arrives for 3 s (server sends a 1 s heartbeat).
 */
export function useJunctionStream(junctionId: string | null) {
  const [view, setView] = useState<JunctionView | null>(null);
  const [link, setLink] = useState<Link>('connecting');
  const lastMessage = useRef(0);

  useEffect(() => {
    if (!junctionId) return;
    setView(null);
    lastMessage.current = 0; // the watchdog must not judge this stream by the previous junction's heartbeat
    setLink('connecting');
    const es = new EventSource(`${API_BASE}/junctions/${encodeURIComponent(junctionId)}/stream`);
    es.addEventListener('snapshot', (e) => {
      lastMessage.current = Date.now();
      setLink('live');
      setView(JSON.parse((e as MessageEvent<string>).data) as JunctionView);
    });
    es.onerror = () => setLink('offline');
    const watchdog = setInterval(() => {
      if (lastMessage.current && Date.now() - lastMessage.current > 3_000) setLink('offline');
    }, 1_000);
    return () => {
      clearInterval(watchdog);
      es.close();
    };
  }, [junctionId]);

  return { view, link };
}
