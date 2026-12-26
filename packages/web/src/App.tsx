import { useCallback, useEffect, useReducer, useRef, useState, type FormEvent } from 'react';
import './App.css';
import {
  DaemonRequestError,
  type DaemonClient,
  type DaemonEvent,
  type EnvReport,
  type HarnessInfo,
  type SessionInfo,
  type SessionStatus,
} from './daemon-client';
import { DiffView, type Attachment } from './DiffView';
import { EnvironmentView } from './EnvironmentView';
import { HistoryView } from './HistoryView';
import { PermissionView } from './PermissionView';
import { PlanView } from './PlanView';
import { visible } from './visible';

export interface AppProps {
  client: DaemonClient;
}

const STATUS_LABELS: Record<SessionStatus, string> = {
  initializing: 'Initializing',
  planning: 'Planning',
  running: 'Running',
  waiting: 'Waiting at Checkpoint',
  idle: 'Idle',
  disconnected: 'Disconnected',
  errored: 'Errored',
};

const statusLabel = ({ status, interrupting }: SessionInfo) =>
  interrupting ? 'Interrupting…' : STATUS_LABELS[status];

const ACTIVE_STATUSES: SessionStatus[] = ['planning', 'running', 'waiting'];

/** Longer than a double press, so that it cannot approve a queued request unread. */
const APPROVE_GUARD_MS = 500;

/** Long enough to pass a Session with Alt+Arrow without starting its Harness. */
const RESUME_DELAY_MS = 300;

interface SessionView {
  info: SessionInfo;
  output: string;
  error: string | null;
  draft: string;
  /** The last text that an attachment put in `draft`. While they are equal, the user wrote nothing. */
  prefill: string;
  /** Sent with the next prompt or Interjection. */
  attachments: Attachment[];
  /** Counts the times this Session went idle. */
  turnsEnded: number;
  /** The Checkpoint already decided here, so a repeated key cannot decide it twice. */
  decidedId: string | null;
  /** The daemon refused to close because work would be lost; ask before forcing. */
  confirmForceClose: boolean;
}

interface State {
  /** In creation order. */
  sessions: SessionView[];
  focusedId: string | null;
  /** Keeps a stale list or create response from bringing back a closed Session. */
  closedIds: string[];
  /** Counts focus changes made by the user, so a new Session can tell if one happened. */
  userSwitches: number;
  /** The Environment is on screen instead of the focused Session. */
  envOpen: boolean;
}

type Action =
  | DaemonEvent
  | { type: 'listed'; sessions: SessionInfo[] }
  | { type: 'created'; session: SessionInfo; userSwitchesAtStart: number }
  | { type: 'focus'; sessionId: string }
  | { type: 'focusStep'; step: 1 | -1 }
  | { type: 'showEnv'; open: boolean }
  | { type: 'draft'; sessionId: string; draft: string }
  | { type: 'promptSending'; sessionId: string }
  | { type: 'promptSent'; sessionId: string; draft: string; attachments: Attachment[] }
  | { type: 'attach'; sessionId: string; attachment: Attachment }
  | { type: 'detach'; sessionId: string; attachment: Attachment }
  | { type: 'decided'; sessionId: string; checkpointId: string | null }
  | { type: 'confirmForceClose'; sessionId: string; confirm: boolean };

const initialState: State = {
  sessions: [],
  focusedId: null,
  closedIds: [],
  userSwitches: 0,
  envOpen: false,
};

function patch(state: State, sessionId: string, change: (view: SessionView) => Partial<SessionView>): State {
  return {
    ...state,
    sessions: state.sessions.map((view) =>
      view.info.id === sessionId ? { ...view, ...change(view) } : view,
    ),
  };
}

/** Add Sessions that are neither known nor closed. */
function addSessions(state: State, infos: SessionInfo[]): State {
  const known = new Set([...state.closedIds, ...state.sessions.map(({ info }) => info.id)]);
  const added = infos
    .filter(({ id }) => !known.has(id))
    .map((info) => ({
      info,
      output: '',
      error: null,
      draft: '',
      prefill: '',
      attachments: [],
      turnsEnded: 0,
      decidedId: null,
      confirmForceClose: false,
    }));
  const sessions = [...state.sessions, ...added].sort(
    (a, b) => Date.parse(a.info.createdAt) - Date.parse(b.info.createdAt),
  );
  // With nothing focused, show the newest Session.
  return { ...state, sessions, focusedId: state.focusedId ?? sessions.at(-1)?.info.id ?? null };
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'listed':
      // Status events that arrived first are fresher than this list.
      return addSessions(state, action.sessions);

    case 'session:status':
      return patch(addSessions(state, [action.session]), action.session.id, ({ info, turnsEnded }) => ({
        info: action.session,
        turnsEnded: turnsEnded + (action.session.status === 'idle' && info.status !== 'idle' ? 1 : 0),
      }));

    case 'created': {
      const { session, userSwitchesAtStart } = action;
      if (state.closedIds.includes(session.id)) return state;
      // Events can be ahead of this response, except while they still say `initializing`.
      const next = patch(addSessions(state, [session]), session.id, ({ info }) =>
        info.status === 'initializing' ? { info: session } : {},
      );
      return state.userSwitches === userSwitchesAtStart
        ? { ...next, focusedId: session.id, envOpen: false }
        : next;
    }

    case 'session:chunk':
      return patch(state, action.sessionId, ({ output }) => ({ output: output + action.text }));

    case 'session:reset':
      return patch(state, action.sessionId, () => ({ output: '', error: null }));

    case 'session:error':
      return patch(state, action.sessionId, () => ({ error: action.message }));

    case 'session:closed': {
      const { sessionId } = action;
      // Both the event and the response to our own request report a closed Session.
      if (state.closedIds.includes(sessionId)) return state;
      const index = state.sessions.findIndex(({ info }) => info.id === sessionId);
      const sessions = state.sessions.filter(({ info }) => info.id !== sessionId);
      const neighbor = sessions[Math.min(index, sessions.length - 1)];
      return {
        ...state,
        sessions,
        closedIds: [...state.closedIds, sessionId],
        focusedId: state.focusedId === sessionId ? (neighbor?.info.id ?? null) : state.focusedId,
      };
    }

    case 'focus':
      return {
        ...state,
        focusedId: action.sessionId,
        userSwitches: state.userSwitches + 1,
        envOpen: false,
      };

    case 'focusStep': {
      const { sessions, focusedId, envOpen } = state;
      // From the Environment, also a single Session is somewhere to go.
      if (sessions.length < (envOpen ? 1 : 2)) return state;
      const index = sessions.findIndex(({ info }) => info.id === focusedId);
      const next = sessions[(index + action.step + sessions.length) % sessions.length];
      return { ...state, focusedId: next.info.id, userSwitches: state.userSwitches + 1, envOpen: false };
    }

    case 'showEnv':
      return { ...state, envOpen: action.open, userSwitches: state.userSwitches + 1 };

    case 'draft':
      return patch(state, action.sessionId, () => ({ draft: action.draft }));

    case 'promptSending':
      return patch(state, action.sessionId, () => ({ error: null }));

    case 'promptSent':
      // Keep anything typed or attached while the request was in flight.
      return patch(state, action.sessionId, ({ draft, attachments }) => ({
        draft: draft === action.draft ? '' : draft,
        attachments: attachments.filter((each) => !action.attachments.includes(each)),
      }));

    case 'attach':
      return patch(state, action.sessionId, ({ draft, prefill, attachments }) => {
        const { attachment } = action;
        const { path, lines, hunk, comment } = attachment;
        const isDuplicate = attachments.some(
          (each) =>
            each.path === path && each.lines === lines && each.hunk === hunk && each.comment === comment,
        );
        const text =
          comment === undefined
            ? `Explain ${visible(path)}:${lines} — do not edit files`
            : 'Address these review comments';
        return {
          attachments: isDuplicate ? attachments : [...attachments, attachment],
          ...((draft.trim() === '' || draft === prefill) && { draft: text, prefill: text }),
        };
      });

    case 'detach':
      return patch(state, action.sessionId, ({ draft, prefill, attachments }) => {
        const left = attachments.filter((each) => each !== action.attachment);
        // Text that the user did not write makes no sense without an attachment.
        return { attachments: left, draft: left.length === 0 && draft === prefill ? '' : draft };
      });

    case 'decided':
      return patch(state, action.sessionId, () => ({ decidedId: action.checkpointId }));

    case 'confirmForceClose':
      return patch(state, action.sessionId, () => ({ confirmForceClose: action.confirm }));
  }
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/** The exact text that goes to the Harness. Without attachments, that is the draft as typed. */
function composeMessage(draft: string, attachments: Attachment[]): string {
  const runs = attachments.flatMap(({ hunk }) => hunk.match(/`+/g) ?? []);
  // Longer than any run of backticks in a hunk, so that no hunk can end its own block.
  const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  const blocks = attachments.map(({ path, lines, hunk, comment }) =>
    [
      `${path}:${lines}`,
      ...(comment === undefined ? [] : [`Comment: ${comment}`]),
      `${fence}diff\n${hunk}\n${fence}`,
    ].join('\n'),
  );
  return [draft, ...blocks].join('\n\n');
}

export function App({ client }: AppProps) {
  const [state, dispatch] = useReducer(reducer, initialState);
  /** Only the user changes this. It stays the same when the focus moves to another Session. */
  const [tab, setTab] = useState<'Output' | 'Changes' | 'History'>('Output');
  const [newName, setNewName] = useState('');
  /** Kept after a Session starts: the next one is often in the same repository. */
  const [repoPath, setRepoPath] = useState('');
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);
  /** Unset until the user picks one. */
  const [harnessId, setHarnessId] = useState<string>();
  const harness =
    harnesses.find(({ id }) => id === harnessId) ?? harnesses.find(({ available }) => available) ?? harnesses[0];
  const [skipPlan, setSkipPlan] = useState(false);
  const [creating, setCreating] = useState(false);
  /** Errors that belong to no Session: loading the list, or creating a Session. */
  const [appError, setAppError] = useState<string | null>(null);
  const promptRef = useRef<HTMLInputElement>(null);
  const newNameRef = useRef<HTMLInputElement>(null);
  const lastResumedId = useRef<string>(null);

  const [env, setEnv] = useState<EnvReport>();
  const [envError, setEnvError] = useState<string | null>(null);

  const { sessions, focusedId, closedIds, userSwitches, envOpen } = state;
  /** The Session on screen. Unset behind the Environment, so that no shortcut can act on it there. */
  const focused = envOpen ? undefined : sessions.find(({ info }) => info.id === focusedId);
  const checkpoint = focused?.info.checkpoint;
  const checkpointId = checkpoint?.id;
  /** Nothing goes on by itself after this Plan is approved. */
  const turnEnded = checkpoint?.kind === 'plan' && checkpoint.turnEnded;
  const undecided = checkpointId !== undefined && checkpointId !== focused?.decidedId;
  /** The Checkpoint that has been on screen for `APPROVE_GUARD_MS`. */
  const [readableId, setReadableId] = useState<string>();
  const canApprove = undecided && (checkpoint?.kind === 'plan' || checkpointId === readableId);
  const canReject = undecided && checkpoint?.kind === 'permission';
  const isActive = focused !== undefined && ACTIVE_STATUSES.includes(focused.info.status);
  const anyActive = sessions.some(({ info }) => ACTIVE_STATUSES.includes(info.status));
  const canType = isActive || focused?.info.status === 'idle';
  const canSend =
    canType &&
    !focused?.info.interrupting &&
    focused?.draft.trim() !== '' &&
    // A Plan takes one answer; anything else can always be interrupted.
    (checkpoint?.kind !== 'plan' || undecided);
  // At a Plan, the prompt box takes feedback on the Plan instead.
  const canAttach = canType && checkpoint?.kind !== 'plan';
  const isDisconnected = focused?.info.status === 'disconnected';
  // A Session stays disconnected when the request to resume it did not reach the daemon.
  const canResume = focused?.info.status === 'errored' || (isDisconnected && focused.error !== null);

  const resume = useCallback(
    async (sessionId: string) => {
      lastResumedId.current = sessionId;
      dispatch({ type: 'promptSending', sessionId });
      try {
        await client.resumeSession(sessionId);
      } catch (err) {
        dispatch({ type: 'session:error', sessionId, message: errorText(err, 'Failed to resume Session') });
      }
    },
    [client],
  );

  useEffect(() => {
    if (focusedId === null || !isDisconnected) return;
    const timer = setTimeout(() => void resume(focusedId), RESUME_DELAY_MS);
    return () => clearTimeout(timer);
  }, [focusedId, isDisconnected, resume]);

  useEffect(() => {
    // The prompt box was disabled during the resume, and a disabled input drops the keyboard focus.
    if (canType && lastResumedId.current === focusedId && document.activeElement === document.body) {
      promptRef.current?.focus();
    }
  }, [canType, focusedId]);

  const handleAttach = useCallback(
    (attachment: Attachment) => {
      if (focusedId === null) return;
      dispatch({ type: 'attach', sessionId: focusedId, attachment });
      // After a comment, the user goes on with the review.
      if (attachment.comment === undefined) promptRef.current?.focus();
    },
    [focusedId],
  );

  const loadEnv = useCallback(async () => {
    try {
      const report = await client.getEnv();
      setEnv(report);
      setEnvError(null);
      return report;
    } catch (err) {
      setEnvError(errorText(err, 'Failed to load the environment'));
    }
  }, [client]);

  const loadHarnesses = useCallback(async () => {
    try {
      setHarnesses(await client.listHarnesses());
    } catch (err) {
      setAppError(errorText(err, 'Failed to load Harnesses'));
    }
  }, [client]);

  useEffect(() => {
    let active = true;
    client
      .listSessions()
      .then((listed) => {
        if (active) dispatch({ type: 'listed', sessions: listed });
      })
      .catch((err) => {
        if (active) setAppError(errorText(err, 'Failed to load Sessions'));
      });
    // The first run: ask for consent.
    void loadEnv().then((report) => {
      if (active && report?.consent === null) dispatch({ type: 'showEnv', open: true });
    });
    void loadHarnesses();
    const unsubscribe = client.subscribe(dispatch);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [client, loadEnv, loadHarnesses]);

  useEffect(() => {
    if (!envOpen) return;
    return () => {
      // The Environment closed with the focus still in it; do not strand keyboard users.
      const { activeElement } = document;
      if (activeElement === document.body || activeElement?.closest('[hidden]')) {
        (promptRef.current ?? newNameRef.current)?.focus();
      }
    };
  }, [envOpen]);

  useEffect(() => {
    const timer = setTimeout(() => setReadableId(checkpointId), APPROVE_GUARD_MS);
    return () => {
      clearTimeout(timer);
      setReadableId(undefined);
    };
  }, [checkpointId]);

  // No dependency list: the shortcuts must always act on the Checkpoint that is on screen.
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // While an input method composes text, Escape belongs to it.
      if (e.key === 'Escape' && isActive && !e.repeat && !e.isComposing) {
        e.preventDefault();
        void interject();
      }
      if (!e.altKey) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        dispatch({ type: 'focusStep', step: e.key === 'ArrowDown' ? 1 : -1 });
      }
      // macOS types "å" for Option+A.
      if (['a', 'å'].includes(e.key.toLowerCase()) && !e.ctrlKey && !e.metaKey && undecided) {
        e.preventDefault();
        // A held key must not approve a Checkpoint that arrives while it is down.
        if (!e.repeat && canApprove) void decide('approve');
      }
      // macOS types "®" for Option+R.
      if (['r', '®'].includes(e.key.toLowerCase()) && !e.ctrlKey && !e.metaKey && canReject) {
        e.preventDefault();
        if (!e.repeat) void decide('reject');
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  useEffect(() => {
    if (!anyActive) return;
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
      // Older browsers ask only when this is set.
      e.returnValue = '';
    }
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [anyActive]);

  useEffect(() => {
    // A closed row takes its focused button with it; do not strand keyboard users.
    if (closedIds.length > 0 && document.activeElement === document.body) {
      (promptRef.current ?? newNameRef.current)?.focus();
    }
  }, [closedIds]);

  async function handleNewSession(e: FormEvent) {
    e.preventDefault();
    setAppError(null);
    setCreating(true);
    try {
      const session = await client.createSession({
        harness: harness?.id,
        name: newName.trim() || undefined,
        repoPath: repoPath.trim() || undefined,
        skipPlan: skipPlan || undefined,
      });
      dispatch({ type: 'created', session, userSwitchesAtStart: userSwitches });
      setSkipPlan(false);
      setNewName((current) => (current === newName ? '' : current));
    } catch (err) {
      setAppError(errorText(err, 'Failed to start Session'));
    } finally {
      setCreating(false);
      // The user can have installed the missing Harness since the last load.
      if (harness?.available === false) void loadHarnesses();
    }
  }

  async function handleClose(sessionId: string, force: boolean) {
    dispatch({ type: 'confirmForceClose', sessionId, confirm: false });
    try {
      await client.closeSession(sessionId, { force });
      dispatch({ type: 'session:closed', sessionId });
    } catch (err) {
      if (!force && err instanceof DaemonRequestError && err.status === 409) {
        dispatch({ type: 'confirmForceClose', sessionId, confirm: true });
      } else {
        dispatch({ type: 'session:error', sessionId, message: errorText(err, 'Failed to close Session') });
      }
    }
  }

  /** Decide the Checkpoint on screen. `revise` sends a Plan back with the draft as feedback. */
  async function decide(decision: 'approve' | 'reject' | 'revise') {
    if (!focused || checkpointId === undefined) return;
    const sessionId = focused.info.id;
    const feedback = focused.draft;
    dispatch({ type: 'promptSending', sessionId });
    dispatch({ type: 'decided', sessionId, checkpointId });
    try {
      if (decision !== 'revise') {
        await client.resolveCheckpoint(sessionId, { checkpointId, decision });
      } else {
        await client.resolveCheckpoint(sessionId, { checkpointId, decision, feedback });
        dispatch({ type: 'promptSent', sessionId, draft: feedback, attachments: [] });
      }
    } catch (err) {
      dispatch({ type: 'decided', sessionId, checkpointId: null });
      dispatch({
        type: 'session:error',
        sessionId,
        message: errorText(err, 'Failed to resolve the Checkpoint'),
      });
    }
  }

  /** Stop the focused Session's turn. With `text`, that is its next prompt. */
  async function interject(text?: string) {
    if (!focused) return;
    const { draft, attachments } = focused;
    const sessionId = focused.info.id;
    dispatch({ type: 'promptSending', sessionId });
    try {
      await client.interject(sessionId, text);
      if (text !== undefined) dispatch({ type: 'promptSent', sessionId, draft, attachments });
    } catch (err) {
      dispatch({ type: 'session:error', sessionId, message: errorText(err, 'Failed to interject') });
    }
  }

  async function handleSubmitPrompt(e: FormEvent) {
    e.preventDefault();
    if (!focused || !canSend) return;
    if (checkpoint?.kind === 'plan') return decide('revise');
    const { draft, attachments } = focused;
    const text = composeMessage(draft, attachments);
    if (isActive) return interject(text);
    const sessionId = focused.info.id;
    dispatch({ type: 'promptSending', sessionId });
    try {
      await client.sendPrompt(sessionId, text);
      dispatch({ type: 'promptSent', sessionId, draft, attachments });
    } catch (err) {
      dispatch({ type: 'session:error', sessionId, message: errorText(err, 'Failed to send prompt') });
    }
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <h1>Reticle</h1>
        <form className="new-session" onSubmit={handleNewSession}>
          <input
            ref={newNameRef}
            aria-label="Session name (optional)"
            placeholder="Name (optional)"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <button type="submit" disabled={creating}>
            New Session
          </button>
          <input
            className="repo-path"
            aria-label="Repository path (optional)"
            placeholder="Repository path (optional)"
            spellCheck={false}
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
          />
          {harness && (
            <select
              aria-label="Harness"
              aria-describedby={harness.available ? undefined : 'harness-install'}
              value={harness.id}
              onChange={(e) => setHarnessId(e.target.value)}
            >
              {harnesses.map(({ id, name, available }) => (
                <option key={id} value={id} disabled={!available}>
                  {available ? name : `${name} (not installed)`}
                </option>
              ))}
            </select>
          )}
          {harness?.available === false && (
            <p id="harness-install" className="meta">
              {harness.name} is not installed.
              {harness.installHint && (
                <>
                  {' '}
                  Run <code>{harness.installHint}</code>
                </>
              )}
            </p>
          )}
          <label>
            <input type="checkbox" checked={skipPlan} onChange={(e) => setSkipPlan(e.target.checked)} />
            Skip plan
          </label>
        </form>
        {appError && (
          <p role="alert" className="error">
            {appError}
          </p>
        )}
        <nav aria-label="Sessions">
          <ul>
            {sessions.map(({ info, error, confirmForceClose }) => {
              const isFocused = info.id === focused?.info.id;
              return (
                <li key={info.id} className="session-row">
                  <button
                    type="button"
                    className="session-select"
                    aria-current={isFocused ? 'true' : undefined}
                    onClick={() => dispatch({ type: 'focus', sessionId: info.id })}
                  >
                    <strong>{info.name}</strong>
                    <span className="session-state">
                      <span className={`status status-${info.status}`}>{statusLabel(info)}</span>
                      {info.status === 'idle' && info.planMode && <span className="badge">Plan mode</span>}
                    </span>
                    <span className="meta">{info.harness}</span>
                    <span className="meta">{info.branch}</span>
                  </button>
                  <button
                    type="button"
                    className="session-close"
                    aria-label={`Close ${info.name}`}
                    disabled={info.status === 'initializing'}
                    onClick={() => handleClose(info.id, false)}
                  >
                    Close
                  </button>
                  {confirmForceClose && (
                    <div className="session-confirm">
                      <p role="status">Uncommitted changes or .env files will be lost.</p>
                      <button type="button" className="danger" onClick={() => handleClose(info.id, true)}>
                        Discard changes and close
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          dispatch({ type: 'confirmForceClose', sessionId: info.id, confirm: false })
                        }
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {/* The main pane shows the focused Session's error. */}
                  {error && !isFocused && <p className="error">{error}</p>}
                </li>
              );
            })}
          </ul>
        </nav>
        {sessions.length > 1 && (
          <p className="hint">
            <kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd> switches Sessions
          </p>
        )}
        <button
          type="button"
          className="environment-open"
          aria-current={envOpen ? 'true' : undefined}
          onClick={() => {
            dispatch({ type: 'showEnv', open: true });
            void loadEnv();
            void loadHarnesses();
          }}
        >
          Environment
          {env && env.warnings.length > 0 && (
            <span className="badge">
              {env.warnings.length} {env.warnings.length === 1 ? 'warning' : 'warnings'}
            </span>
          )}
        </button>
      </aside>

      <main>
        <EnvironmentView
          client={client}
          isOpen={envOpen}
          report={env}
          loadError={envError}
          harnesses={harnesses}
          onHarness={(updated) =>
            setHarnesses((current) => current.map((each) => (each.id === updated.id ? updated : each)))
          }
          onReport={setEnv}
          onReload={loadEnv}
          onClose={() => dispatch({ type: 'showEnv', open: false })}
        />
        {envOpen ? null : focused ? (
          <>
            <header>
              <h2>{focused.info.name}</h2>
              <span data-testid="session-status" className={`status status-${focused.info.status}`}>
                {statusLabel(focused.info)}
              </span>
              {canResume && (
                <button type="button" onClick={() => void resume(focused.info.id)}>
                  Resume
                </button>
              )}
            </header>
            <div className="tabs" role="tablist" aria-label="Session view">
              {(['Output', 'Changes', 'History'] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={tab === name}
                  onClick={() => setTab(name)}
                >
                  {name}
                </button>
              ))}
            </div>
            {/* Only this pane changes with the tab: a Checkpoint must stay on screen, because Alt+A
                approves it. */}
            {tab === 'Output' ? (
              <pre data-testid="session-output" className="output">
                {focused.output}
              </pre>
            ) : tab === 'History' ? (
              <HistoryView
                key={focused.info.id}
                client={client}
                sessionId={focused.info.id}
                // Every new Checkpoint and every decision changes one of these.
                version={`${focused.info.status} ${checkpointId}`}
              />
            ) : (
              <DiffView
                key={focused.info.id}
                client={client}
                sessionId={focused.info.id}
                worktreePath={focused.info.worktreePath}
                isReady={focused.info.status !== 'initializing'}
                turnsEnded={focused.turnsEnded}
                canAttach={canAttach}
                onAttach={handleAttach}
              />
            )}
            {/* Keyed, so that a revised Plan starts scrolled to its top. */}
            {checkpoint?.kind === 'plan' && <PlanView key={checkpoint.id} plan={checkpoint.plan} />}
            {checkpoint?.kind === 'permission' && <PermissionView key={checkpoint.id} checkpoint={checkpoint} />}
            {focused.error && (
              <p role="alert" className="error">
                {focused.error}
              </p>
            )}
            {focused.attachments.length > 0 && (
              <div className="attachments">
                <ul aria-label="Attachments">
                  {focused.attachments.map((attachment, index) => {
                    const { path, lines, comment } = attachment;
                    const label = `${visible(path)}:${lines}`;
                    return (
                      <li key={index}>
                        <span>
                          {label}
                          {comment !== undefined && ` — ${visible(comment)}`}
                        </span>
                        <button
                          type="button"
                          aria-label={`Remove ${label}`}
                          onClick={() => {
                            promptRef.current?.focus();
                            dispatch({ type: 'detach', sessionId: focused.info.id, attachment });
                          }}
                        >
                          ×
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {checkpoint?.kind === 'plan' ? (
                  <p className="meta">Not sent with feedback on the Plan. Kept for the next prompt.</p>
                ) : (
                  <details>
                    <summary>Preview message</summary>
                    <pre data-testid="message-preview">
                      {visible(composeMessage(focused.draft, focused.attachments))}
                    </pre>
                  </details>
                )}
              </div>
            )}
            {turnEnded && (
              <p id="turn-ended" className="turn-ended">
                The Harness has ended its turn. After you approve, send a prompt to start the work.
              </p>
            )}
            {/* Not keyed by Session: the input keeps DOM focus when the user switches. */}
            <form className="prompt" onSubmit={handleSubmitPrompt}>
              <input
                ref={promptRef}
                aria-label={checkpoint?.kind === 'plan' ? 'Feedback on the Plan' : 'Prompt'}
                placeholder={
                  checkpoint?.kind === 'plan'
                    ? 'Say what to change...'
                    : isActive
                      ? 'Stop this turn and say what to do instead...'
                      : 'Send a prompt...'
                }
                disabled={!canType}
                value={focused.draft}
                onChange={(e) =>
                  dispatch({ type: 'draft', sessionId: focused.info.id, draft: e.target.value })
                }
                onKeyDown={(e) => {
                  // Enter on a diff line moves the focus here; holding it must not send the prompt.
                  if (e.key === 'Enter' && e.repeat) e.preventDefault();
                }}
              />
              <button type="submit" disabled={!canSend}>
                {checkpoint?.kind === 'plan' ? 'Request changes' : isActive ? 'Interject' : 'Send'}
              </button>
              {/* These buttons go away after a click; do not strand keyboard users. */}
              {isActive && (
                <button
                  type="button"
                  aria-keyshortcuts="Escape"
                  title="Escape"
                  onClick={() => {
                    promptRef.current?.focus();
                    void interject();
                  }}
                >
                  Interrupt
                </button>
              )}
              {checkpoint?.kind === 'permission' && (
                <button
                  type="button"
                  className="danger"
                  aria-keyshortcuts="Alt+R"
                  title="Alt+R"
                  disabled={!canReject}
                  onClick={() => {
                    promptRef.current?.focus();
                    void decide('reject');
                  }}
                >
                  Reject
                </button>
              )}
              {checkpoint && (
                <button
                  type="button"
                  className="primary"
                  aria-describedby={turnEnded ? 'turn-ended' : undefined}
                  aria-keyshortcuts="Alt+A"
                  title="Alt+A"
                  disabled={!canApprove}
                  onClick={() => {
                    promptRef.current?.focus();
                    void decide('approve');
                  }}
                >
                  {checkpoint.kind === 'plan' ? 'Approve Plan' : 'Approve'}
                </button>
              )}
            </form>
          </>
        ) : (
          <p className="empty">No Sessions yet. Start one with New Session.</p>
        )}
      </main>
    </div>
  );
}
