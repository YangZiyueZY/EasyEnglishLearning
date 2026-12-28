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
  const setSnapshot = useCallback<Dispatch<SetStateAction<SessionSnapshot | null>>>((action) => {
    mutationSeqRef.current += 1;
    setSnapshotState(action);
  }, []);

  const load = useCallback(async (silent = false) => {
    if (!Number.isFinite(sessionId) || sessionId <= 0) {
      setError(new Error('无效的会话编号'));
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    const startSeq = mutationSeqRef.current;
    try {
      const data = await api.getSession(sessionId);
      if (!alive.current) return;
      // A silent refresh that raced with a local mutation is stale; keep the local state
      // and let the next poll/refresh reconcile with the server.
      if (silent && mutationSeqRef.current !== startSeq) return;
      setSnapshotState(data);
      setError(null);
    } catch (e) {
      if (!alive.current) return;
      setError(e);
    } finally {
      if (alive.current && !silent) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    alive.current = true;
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
