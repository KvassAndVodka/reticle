import { memo, useEffect, useState } from 'react';
import type { CheckpointDecision, CheckpointHistoryEntry, DaemonClient } from './daemon-client';
import { PermissionView } from './PermissionView';
import { PlanView } from './PlanView';
import { visible } from './visible';

const DECISION_LABELS: Record<CheckpointDecision, string> = {
  approved: 'Approved',
  revised: 'Changes requested',
  rejected: 'Rejected',
  expired: 'Expired without a decision',
};

const Time = ({ iso }: { iso: string }) => <time dateTime={iso}>{new Date(iso).toLocaleString()}</time>;

function Entry({ entry }: { entry: CheckpointHistoryEntry }) {
  const [isOpen, setIsOpen] = useState(false);
  const { kind, decision, createdAt, decidedAt } = entry;
  const title = kind === 'plan' ? 'Plan' : visible(entry.title);

  return (
    <li className="history-entry">
      <header>
        <h3>{title}</h3>
        <button
          type="button"
          aria-expanded={isOpen}
          aria-label={`${isOpen ? 'Hide' : 'Show'} ${title}`}
          onClick={() => setIsOpen(!isOpen)}
        >
          {isOpen ? 'Hide' : 'Show'}
        </button>
      </header>
      <p className="meta">
        Asked <Time iso={createdAt} />
      </p>
      <p className={`meta decision-${decision}`}>
        {decision ? DECISION_LABELS[decision] : 'Waiting for you'}
        {decidedAt && (
          <>
            {' '}
            <Time iso={decidedAt} />
          </>
        )}
      </p>
      {isOpen &&
        (entry.kind === 'plan' ? <PlanView plan={entry.plan} /> : <PermissionView checkpoint={entry} />)}
    </li>
  );
}

/** The Checkpoints of a Session, oldest first. Render with the Session's id as `key`. */
export const HistoryView = memo(function HistoryView({
  client,
  sessionId,
  version,
}: {
  client: DaemonClient;
  sessionId: string;
  /** Loads the history again when it changes. */
  version: string;
}) {
  const [entries, setEntries] = useState<CheckpointHistoryEntry[]>();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    client
      .getSessionHistory(sessionId)
      .then(({ checkpoints }) => {
        if (!active) return;
        setEntries(checkpoints);
        setError(null);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load history');
      });
    return () => {
      active = false;
    };
  }, [client, sessionId, version]);

  return (
    <section className="history" aria-label="History">
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!entries && !error && <p className="meta">Loading history…</p>}
      {entries?.length === 0 && <p className="meta">No Plans or permission requests yet.</p>}
      <ul>
        {entries?.map((entry) => (
          <Entry key={entry.id} entry={entry} />
        ))}
      </ul>
    </section>
  );
});
