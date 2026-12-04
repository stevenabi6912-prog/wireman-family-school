import { useCallback, useEffect, useState } from 'react';
import { fetchKennelSummary } from './kennel';

// Loads the kennel summary once the business is known to be the kennel, and
// again on demand. A failed refresh keeps the last good picture on screen.
export function useKennelSummary(enabled) {
  const [state, setState] = useState({ status: 'idle', data: null, error: null });
  const reload = useCallback(async () => {
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const data = await fetchKennelSummary();
      setState({ status: 'ok', data, error: null });
    } catch (err) {
      setState((s) => ({ status: err?.status === 401 ? 'unauthorized' : 'error', data: s.data, error: err }));
    }
  }, []);
  useEffect(() => { if (enabled) reload(); }, [enabled, reload]);
  return { ...state, reload };
}
