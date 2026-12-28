import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { api } from '../api/client';
import type { SessionSnapshot } from '../api/types';

export function useSession(sessionId: number) {
  const [snapshot, setSnapshotState] = useState<SessionSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const alive = useRef(true);
  const snapshotRef = useRef<SessionSnapshot | null>(null);
  snapshotRef.current = snapshot;

  // Every local write through setSnapshot advances this sequence. A silent (poll/focus)
  // load captures the sequence it started with and is dropped when it resolves if a local
  // mutation happened in the meantime, so an older server snapshot can never roll back
  // state the user has already changed on this device.
  const mutationSeqRef = useRef(0);
  const inFlightRef = useRef<{ promise: Promise<void>; nonSilent: boolean } | null>(null);
  const nonSilentSeqRef = useRef(0);
  const sessionTokenRef = useRef(0);
  const setSnapshot = useCallback<Dispatch<SetStateAction<SessionSnapshot | null>>>((action) => {
    mutationSeqRef.current += 1;
    setSnapshotState(action);
  }, []);

  const load = useCallback((silent = false): Promise<void> => {
    if (!Number.isFinite(sessionId) || sessionId <= 0) {
      setError(new Error('无效的会话编号'));
      setLoading(false);
      return Promise.resolve();
    }
    // 单在途保护：focus 与 visibilitychange 同时触发、或与定时器重叠时只发一个请求。
    const existing = inFlightRef.current;
    if (existing) {
      if (!silent && !existing.nonSilent) {
        existing.nonSilent = true;
        if (alive.current) setLoading(true);
      }
      return existing.promise;
    }
    if (!silent) {
      nonSilentSeqRef.current += 1;
      setLoading(true);
    }
    const startSeq = mutationSeqRef.current;
    const startNonSilentSeq = nonSilentSeqRef.current;
    const sessionToken = sessionTokenRef.current;
    const entry: { promise: Promise<void>; nonSilent: boolean } = { promise: Promise.resolve(), nonSilent: !silent };
    entry.promise = (async () => {
      try {
        const data = await api.getSession(sessionId);
        if (!alive.current || sessionToken !== sessionTokenRef.current) return;
        // A silent refresh that raced with a local mutation or a newer session load is stale.
        if (silent && (mutationSeqRef.current !== startSeq || nonSilentSeqRef.current !== startNonSilentSeq)) return;
        setSnapshotState(data);
        setError(null);
      } catch (e) {
        if (!alive.current || sessionToken !== sessionTokenRef.current) return;
        setError(e);
      } finally {
        if (inFlightRef.current === entry) inFlightRef.current = null;
        if (alive.current && entry.nonSilent) setLoading(false);
      }
    })();
    inFlightRef.current = entry;
    return entry.promise;
  }, [sessionId]);

  useEffect(() => {
    alive.current = true;
    sessionTokenRef.current += 1;
    inFlightRef.current = null;
    setSnapshot(null);
    setError(null);
    setLoading(true);
    void load(false);
    return () => { alive.current = false; };
  }, [load]);

  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible' && snapshotRef.current?.status === 'active') void load(true);
    };
    const timer = window.setInterval(refreshIfVisible, 6000);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [load]);

  return { snapshot, setSnapshot, loading, error, reload: () => load(false), refresh: () => load(true) };
}
