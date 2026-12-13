import { WifiOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { EmptyState } from '../../components/ui';
import { findHost, hostAddressLabel, readLastHost } from '../../net/hostProbe';
import { requestReconnect } from '../../net/stream';
import './offline.css';

type SearchState = 'idle' | 'searching' | 'missing';

/**
 * Shown when the app shell is cached but the host is not answering. Retry reopens the
 * live stream; the network search only probes GET /api/v1/health and then reconnects
 * to the address that answered.
 */
export function OfflineStart() {
  const origin = window.location.origin;
  const stored = readLastHost();
  const lastHost = stored ?? origin;
  const [search, setSearch] = useState<SearchState>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const searchAbort = useRef<AbortController | null>(null);

  useEffect(() => () => searchAbort.current?.abort(), []);

  function retry(): void {
    searchAbort.current?.abort();
    searchAbort.current = null;
    setSearch('idle');
    setMessage(null);
    requestReconnect();
  }

  async function findOnNetwork(): Promise<void> {
    if (search === 'searching') return;
    searchAbort.current?.abort();
    const controller = new AbortController();
    searchAbort.current = controller;
    setSearch('searching');
    setMessage('Scanning the local network for the host…');
    try {
      const found = await findHost(lastHost, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!found) {
        setSearch('missing');
        setMessage('No AI Dashboard host answered. Start the host service and retry.');
        return;
      }
      setSearch('idle');
      if (found === origin) {
        setMessage('The host answered. Reconnecting…');
        requestReconnect();
        return;
      }
      setMessage(`Found the host at ${hostAddressLabel(found)}. Opening it…`);
      window.location.assign(found);
    } catch {
      if (controller.signal.aborted) return;
      setSearch('missing');
      setMessage('No AI Dashboard host answered. Start the host service and retry.');
    } finally {
      if (searchAbort.current === controller) searchAbort.current = null;
    }
  }

  return (
    <div className="offline-start">
      <EmptyState
        icon={<WifiOff size={22} />}
        title="Host unreachable"
        description={(
          <>
            The AI Dashboard host service is not answering. Last known host:{' '}
            <strong className="offline-host">{hostAddressLabel(lastHost)}</strong>
          </>
        )}
        action={(
          <>
            <button className="btn btn-primary" type="button" onClick={retry}>
              Retry
            </button>
            <button
              className="btn"
              type="button"
              onClick={() => void findOnNetwork()}
              disabled={search === 'searching'}
            >
              {search === 'searching' ? 'Searching…' : 'Find host on this network'}
            </button>
          </>
        )}
      />
      {message ? (
        <p className="offline-status" data-tone={search === 'missing' ? 'warning' : 'muted'} role="status" aria-live="polite">
          {message}
        </p>
      ) : null}
    </div>
  );
}
