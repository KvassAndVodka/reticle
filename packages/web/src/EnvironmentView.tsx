import { useEffect, useId, useState, type FormEvent } from 'react';
import {
  DaemonRequestError,
  type DaemonClient,
  type EnvReport,
  type ClaudeAuthMode,
  type EnvTarget,
  type HarnessInfo,
  type Rule,
  type RuleName,
} from './daemon-client';
import { visible } from './visible';

const STATUS_LABELS: Record<EnvTarget['status'], string> = {
  present: 'Shared',
  missing: 'Not created',
  blocked: 'Not shared: your own file is there',
};

const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'The request failed');

/** What a target is. For a file, also its whole content. */
function TargetDetails({ target }: { target: EnvTarget }) {
  return (
    <>
      <p className="meta">
        {target.harness ?? 'All Harnesses'} ·{' '}
        {target.kind === 'file' ? 'File' : `Link to ${visible(target.source)}`}
      </p>
      {target.kind === 'file' && (
        <details>
          <summary>Show content</summary>
          <pre>{visible(target.content)}</pre>
        </details>
      )}
    </>
  );
}

function ConsentForm({
  targets,
  isDeclined,
  isBusy,
  onAccept,
  onDecline,
}: {
  targets: EnvTarget[];
  isDeclined: boolean;
  isBusy: boolean;
  onAccept: (accept: string[], skip: string[]) => void;
  onDecline: () => void;
}) {
  /** Only the rows that the user changed. A row starts selected, unless the user skipped it before. */
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const rows = targets.filter(({ status }) => status === 'missing');
  const isSelected = ({ path, handled }: EnvTarget) => choices[path] ?? !handled;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const pathsOf = (selected: boolean) =>
      rows.filter((row) => isSelected(row) === selected).map(({ path }) => path);
    onAccept(pathsOf(true), pathsOf(false));
  }

  return (
    <form aria-label="Consent" onSubmit={handleSubmit}>
      <h3>{isDeclined ? 'You declined sharing' : 'Share one environment with every Harness'}</h3>
      <p>
        Reticle can share the skills and instructions in <code>~/.agents</code> with your Harnesses. It creates only
        what you select here. It never replaces or deletes your files.
      </p>
      {rows.length === 0 ? (
        <p>There is nothing to create now.</p>
      ) : (
        <ul aria-label="Planned links and files">
          {rows.map((row) => (
            <li key={row.path}>
              <label>
                <input
                  type="checkbox"
                  checked={isSelected(row)}
                  onChange={(e) => setChoices({ ...choices, [row.path]: e.target.checked })}
                />
                <code>{visible(row.path)}</code>
              </label>
              <TargetDetails target={row} />
            </li>
          ))}
        </ul>
      )}
      <p>
        <strong>After you accept, Reticle links new skills on its own:</strong> each skill that you add to{' '}
        <code>~/.agents/skills</code> is linked when Reticle starts or syncs. A link that you skip here or delete later
        does not come back.
      </p>
      <div className="environment-actions">
        <button type="submit" className="primary" disabled={isBusy}>
          Accept selected
        </button>
        {!isDeclined && (
          <button type="button" disabled={isBusy} onClick={onDecline}>
            Decline / Skip for now
          </button>
        )}
      </div>
    </form>
  );
}

const AUTH_MODES: Array<{ mode: ClaudeAuthMode; label: string; description: string }> = [
  {
    mode: 'subscription',
    label: 'Subscription',
    description: 'Uses your own Claude Code sign-in from the terminal. Claude Code does not get ANTHROPIC_API_KEY.',
  },
  {
    mode: 'api-key',
    label: 'API key',
    description: "Uses ANTHROPIC_API_KEY from the daemon's environment. You pay for each token.",
  },
];

/** The daemon says only whether there is a key. The key itself never gets here. */
function AuthSettings({
  client,
  harness: { id, name },
  auth,
  onHarness,
}: {
  client: DaemonClient;
  harness: HarnessInfo;
  auth: NonNullable<HarnessInfo['auth']>;
  onHarness: (harness: HarnessInfo) => void;
}) {
  const title = `${name} authentication`;
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  async function handleChange(authMode: ClaudeAuthMode) {
    // Not `disabled` instead: that would drop the keyboard focus.
    if (isSaving) return;
    setIsSaving(true);
    setError(null);
    try {
      onHarness(await client.updateHarness(id, { authMode }));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      <div role="radiogroup" aria-label={title} className="auth-modes">
        {AUTH_MODES.map(({ mode, label, description }) => (
          <div key={mode}>
            <label>
              <input
                type="radio"
                name={`auth-${id}`}
                aria-describedby={`auth-${id}-${mode}`}
                checked={auth.mode === mode}
                onChange={() => void handleChange(mode)}
              />
              {label}
            </label>
            <p id={`auth-${id}-${mode}`} className="meta">
              {description}
            </p>
          </div>
        ))}
      </div>
      <p>
        <code>ANTHROPIC_API_KEY</code>: {auth.hasApiKeyEnv ? 'set' : 'not set'} in the daemon's environment
      </p>
      <p className="meta">A change applies to the next Session that you create or resume.</p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}

function RuleEditor({
  client,
  name,
  label,
  isActive,
  report,
  onSaved,
}: {
  client: DaemonClient;
  name: RuleName;
  label: string;
  isActive: boolean;
  /** The file is loaded again when this changes: a sync can create it. */
  report?: EnvReport;
  onSaved: () => void;
}) {
  const id = useId();
  /** `rule` is the version that the draft started from. */
  const [edit, setEdit] = useState<{ rule: Rule; draft: string }>();
  /** The newer version on disk, after the daemon refused to save over it. */
  const [onDisk, setOnDisk] = useState<Rule>();
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const rule = edit?.rule;
  const isDirty = edit !== undefined && edit.draft !== edit.rule.content;

  useEffect(() => {
    if (!isActive) return;
    let active = true;
    client
      .getRule(name)
      .then((loaded) => {
        if (!active) return;
        // Never over a draft. Saving that one then reports the conflict.
        setEdit((current) =>
          current && current.draft !== current.rule.content ? current : { rule: loaded, draft: loaded.content },
        );
        setError(null);
      })
      .catch((err) => {
        if (active) setError(messageOf(err));
      });
    return () => {
      active = false;
    };
  }, [client, name, isActive, report]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!edit) return;
    setIsSaving(true);
    setError(null);
    try {
      const saved = await client.saveRule(name, edit.draft, edit.rule.revision);
      // Keep anything typed while the request was in flight.
      setEdit((current) => current && { ...current, rule: saved });
      onSaved();
    } catch (err) {
      setError(messageOf(err));
      if (err instanceof DaemonRequestError && err.status === 409) {
        await client.getRule(name).then(setOnDisk, (loadError) => setError(messageOf(loadError)));
      }
    } finally {
      setIsSaving(false);
    }
  }

  function resolveConflict(draft: string) {
    if (!onDisk) return;
    setEdit({ rule: onDisk, draft });
    setOnDisk(undefined);
    setError(null);
  }

  return (
    <form className="rule" onSubmit={handleSave}>
      <h3>
        <label htmlFor={id}>{label}</label>
      </h3>
      <p className="meta">
        {rule && visible(rule.path)}
        {rule && !rule.exists && ' · Does not exist yet'}
        {isDirty && ' · Not saved'}
      </p>
      {rule?.updateAvailable && (
        <div className="diff-warning" role="note">
          <p>
            Reticle now ships version {rule.shippedVersion} of this skill. Your file stays as it is: copy what you want
            from the shipped text.
          </p>
          <details>
            <summary>Show shipped text</summary>
            <pre>{rule.shippedContent}</pre>
          </details>
        </div>
      )}
      <textarea
        id={id}
        rows={12}
        spellCheck={false}
        disabled={!edit}
        value={edit?.draft ?? ''}
        onChange={(e) => {
          const draft = e.target.value;
          setEdit((current) => current && { ...current, draft });
        }}
      />
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {onDisk && edit && (
        <div className="diff-warning">
          <p>{onDisk.exists ? 'On disk now:' : 'The file is no longer on disk.'}</p>
          {onDisk.exists && <pre>{visible(onDisk.content)}</pre>}
          <div className="environment-actions">
            <button type="button" onClick={() => resolveConflict(edit.draft)}>
              Keep my draft
            </button>
            <button type="button" className="danger" onClick={() => resolveConflict(onDisk.content)}>
              Discard my draft
            </button>
          </div>
        </div>
      )}
      <button type="submit" aria-label={`Save ${label}`} disabled={!isDirty || isSaving || onDisk !== undefined}>
        Save
      </button>
    </form>
  );
}

/**
 * The skills, instructions and MCP servers that all Harnesses share, and the consent to link them.
 * Render it all the time, also while it is closed: it holds the drafts of the rules.
 */
export function EnvironmentView({
  client,
  isOpen,
  report,
  loadError,
  harnesses,
  onHarness,
  onReport,
  onReload,
  onClose,
}: {
  client: DaemonClient;
  isOpen: boolean;
  /** Unset until it is loaded. */
  report?: EnvReport;
  loadError: string | null;
  harnesses: HarnessInfo[];
  /** A setting of this Harness changed. */
  onHarness: (harness: HarnessInfo) => void;
  onReport: (report: EnvReport) => void;
  onReload: () => void;
  onClose: () => void;
}) {
  const [isBusy, setIsBusy] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const error = requestError ?? loadError;
  const consent = report?.consent ?? null;

  /** Resolves with whether it worked. */
  async function run(request: Promise<EnvReport>): Promise<boolean> {
    setIsBusy(true);
    setRequestError(null);
    try {
      onReport(await request);
      return true;
    } catch (err) {
      setRequestError(messageOf(err));
      // The list on screen can be the reason, when it is out of date.
      onReload();
      return false;
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <section className="environment" aria-label="Environment" hidden={!isOpen}>
      <header>
        <h2>Environment</h2>
        {consent === 'accepted' && (
          <button type="button" disabled={isBusy} onClick={() => void run(client.syncEnv())}>
            Sync now
          </button>
        )}
        <button type="button" onClick={onClose}>
          Back to Sessions
        </button>
      </header>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!report && !error && <p className="meta">Loading the environment…</p>}
      {report && consent !== 'accepted' && (
        <ConsentForm
          targets={report.targets}
          isDeclined={consent === 'declined'}
          isBusy={isBusy}
          onAccept={(accept, skip) => void run(client.submitEnvConsent({ accept, skip }))}
          onDecline={async () => {
            if (await run(client.submitEnvConsent({ decline: true }))) onClose();
          }}
        />
      )}
      {report && consent === 'accepted' && (
        <section aria-label="Sync status">
          <h3>Links and files</h3>
          <ul>
            {report.targets.map((target) => (
              <li key={target.path}>
                <div className="environment-row">
                  <code>{visible(target.path)}</code>
                  <span className={`status environment-${target.status}`}>{STATUS_LABELS[target.status]}</span>
                  {target.status === 'missing' && (
                    <button
                      type="button"
                      aria-label={`Create ${visible(target.path)}`}
                      disabled={isBusy}
                      onClick={() => void run(client.syncEnv([target.path]))}
                    >
                      Create
                    </button>
                  )}
                </div>
                <TargetDetails target={target} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {harnesses.map(
        (harness) =>
          harness.auth && (
            <AuthSettings
              key={harness.id}
              client={client}
              harness={harness}
              auth={harness.auth}
              onHarness={onHarness}
            />
          ),
      )}
      {report && report.warnings.length > 0 && (
        <section aria-label="Warnings" className="diff-warning">
          <h3>Warnings</h3>
          <ul>
            {report.warnings.map((warning, index) => (
              <li key={index}>{visible(warning)}</li>
            ))}
          </ul>
        </section>
      )}
      {report && report.suggestions.length > 0 && (
        <section aria-label="Suggestions">
          <h3>To do by hand</h3>
          <ul>
            {report.suggestions.map(({ message, snippet }) => (
              <li key={message}>
                <p>{visible(message)}</p>
                <pre>{visible(snippet)}</pre>
              </li>
            ))}
          </ul>
        </section>
      )}
      {report && (
        <section aria-label="MCP servers">
          <h3>MCP servers</h3>
          <p className="meta">
            From ~/.agents/mcp.json. Every Session gets them when it starts. This does not depend on your consent,
            because Reticle writes nothing to disk for it.
          </p>
          {report.mcpServers.length === 0 ? (
            <p>None.</p>
          ) : (
            <ul>
              {report.mcpServers.map(({ name, transport }) => (
                <li key={name}>
                  {visible(name)} <span className="badge">{transport}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <div hidden={consent === null}>
        {(
          [
            ['instructions', 'Shared Instructions (AGENTS.md)'],
            ['reticle-plan', 'Plan Skill (reticle-plan)'],
          ] as const
        ).map(([name, label]) => (
          <RuleEditor
            key={name}
            client={client}
            name={name}
            label={label}
            isActive={isOpen && consent !== null}
            report={report}
            onSaved={onReload}
          />
        ))}
      </div>
    </section>
  );
}
