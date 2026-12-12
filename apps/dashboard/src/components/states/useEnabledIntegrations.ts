import { useEffect, useState } from 'react';
import type { IntegrationsResponse } from '@aidash/contracts';
import { getJson } from '../../net/api';

export interface EnabledIntegrations {
  data: IntegrationsResponse | null;
  loading: boolean;
  error: string | null;
}

/**
 * Read-only enablement view for the empty states. A tool can be enabled before it
 * has emitted any event, so the snapshot connections alone are not authoritative;
 * this is the same local GET the Settings screen already uses.
 */
export function useEnabledIntegrations(): EnabledIntegrations {
  const [data, setData] = useState<IntegrationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getJson<IntegrationsResponse>('/api/v1/integrations')
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setError(null);
      })
      .catch(() => {
        if (!cancelled) setError('Integration discovery is unavailable.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  return { data, loading, error };
}
