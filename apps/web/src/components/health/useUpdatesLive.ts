import { useEffect, useRef, useState } from 'react';

/**
 * Subscribes to GET /api/os-updates/live and calls onChange (debounced) when a
 * machine's updates, runs or online state change, so pages reload right away
 * instead of on their next poll. Pass agentId to only hear about one machine.
 * Returns whether the stream is connected (callers keep a slower poll as fallback).
 */
export function useUpdatesLive(onChange: () => void, opts: { agentId?: string; debounceMs?: number } = {}): boolean {
  const [live, setLive] = useState(false);
  const cb = useRef(onChange);
  cb.current = onChange;
  const { agentId, debounceMs = 400 } = opts;
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const es = new EventSource('/api/os-updates/live');
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false); // EventSource reconnects by itself
    es.onmessage = (e) => {
      let evt: { agentId?: string };
      try { evt = JSON.parse(e.data); } catch { return; }
      if (!evt?.agentId) return; // ping
      if (agentId && evt.agentId !== agentId) return;
      if (timer) return;
      timer = setTimeout(() => { timer = null; cb.current(); }, debounceMs);
    };
    return () => { es.close(); if (timer) clearTimeout(timer); setLive(false); };
  }, [agentId, debounceMs]);
  return live;
}
