import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { SessionSnapshot } from '../api/types';

export function useSession(sessionId: number) {
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const alive = useRef(true);
  const snapshotRef = useRef<SessionSnapshot | null>(null);
  snapshotRef.current = snapshot;

  const load = useCallback(async (silent = false) => {
    if (!Number.isFinite(sessionId) || sessionId <= 0) {
      setError(new Error('无效的会话编号'));
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const data = await api.getSession(sessionId);
      if (!alive.current) return;
      setSnapshot(data);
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
