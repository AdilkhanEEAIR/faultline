// Connection to `faultline serve`: one WebSocket that delivers a snapshot and
// then incremental events, reduced here into React state.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FaultRequest, LiveEvent, LiveSnapshot } from '@faultline/core';

export type Connection = 'connecting' | 'open' | 'closed';

type ServerMessage = LiveEvent | { type: 'error'; message: string };

const MAX_SAMPLES = 1200;
const MAX_LOG = 400;

function reduce(state: LiveSnapshot | null, ev: LiveEvent): LiveSnapshot | null {
  if (ev.type === 'snapshot') {
    return ev.snapshot;
  }
  if (state === null) {
    return null;
  }
  switch (ev.type) {
    case 'sample':
      return { ...state, samples: [...state.samples, ev.sample].slice(-MAX_SAMPLES) };
    case 'components':
      return { ...state, components: ev.components };
    case 'log':
      return { ...state, log: [...state.log, ...ev.entries].slice(-MAX_LOG) };
    case 'marker':
      return { ...state, markers: [...state.markers, ev.marker].slice(-100) };
    case 'result':
      return { ...state, results: [...state.results, ev.result] };
    case 'campaign':
      return { ...state, campaign: ev.campaign };
    case 'busy':
      return { ...state, busy: ev.busy };
    default:
      return state;
  }
}

export interface Live {
  state: LiveSnapshot | null;
  connection: Connection;
  error: string | null;
  clearError: () => void;
  inject: (fault: FaultRequest) => void;
  runCampaign: (hangMs: number) => void;
}

export function useLive(): Live {
  const [state, setState] = useState<LiveSnapshot | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [error, setError] = useState<string | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const connect = (): void => {
      const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const socket = new WebSocket(`${scheme}://${window.location.host}/ws`);
      socketRef.current = socket;
      setConnection('connecting');
      socket.onopen = () => setConnection('open');
      socket.onmessage = (event) => {
        const msg = JSON.parse(String(event.data)) as ServerMessage;
        if (msg.type === 'error') {
          setError(msg.message);
        } else {
          setState((prev) => reduce(prev, msg));
        }
      };
      socket.onclose = () => {
        setConnection('closed');
        if (!stopped) {
          retry = setTimeout(connect, 1500);
        }
      };
    };
    connect();
    // The first paint does not wait for the socket: the same snapshot is
    // available over plain HTTP.
    fetch('/api/snapshot')
      .then((res) => (res.ok ? (res.json() as Promise<LiveSnapshot>) : null))
      .then((snapshot) => {
        if (snapshot !== null && !stopped) {
          setState((prev) => prev ?? snapshot);
        }
      })
      .catch(() => undefined);
    return () => {
      stopped = true;
      clearTimeout(retry);
      socketRef.current?.close();
    };
  }, []);

  const send = useCallback((value: unknown) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(value));
    } else {
      setError('not connected to the FaultLine server');
    }
  }, []);

  return {
    state,
    connection,
    error,
    clearError: useCallback(() => setError(null), []),
    inject: useCallback((fault: FaultRequest) => send({ type: 'inject', fault }), [send]),
    runCampaign: useCallback((hangMs: number) => send({ type: 'campaign', hang_ms: hangMs }), [send]),
  };
}
