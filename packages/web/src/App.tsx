import { useEffect, useReducer, useRef, useState, type FormEvent } from 'react';
import './App.css';
import {
  DaemonRequestError,
  type DaemonClient,
  type DaemonEvent,
  type SessionInfo,
  type SessionStatus,
} from './daemon-client';
import { PlanView } from './PlanView';

export interface AppProps {
  client: DaemonClient;
}

const STATUS_LABELS: Record<SessionStatus, string> = {
  initializing: 'Initializing',
  planning: 'Planning',
  running: 'Running',
  waiting: 'Waiting at Checkpoint',
  idle: 'Idle',
  errored: 'Errored',
};

interface SessionView {
  info: SessionInfo;
  output: string;
  error: string | null;
  draft: string;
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
}

type Action =
  | DaemonEvent
  | { type: 'listed'; sessions: SessionInfo[] }
  | { type: 'created'; session: SessionInfo; userSwitchesAtStart: number }
  | { type: 'focus'; sessionId: string }
  | { type: 'focusStep'; step: 1 | -1 }
  | { type: 'draft'; sessionId: string; draft: string }
  | { type: 'promptSending'; sessionId: string }
  | { type: 'promptSent'; sessionId: string; text: string }
  | { type: 'decided'; sessionId: string; checkpointId: string | null }
  | { type: 'confirmForceClose'; sessionId: string; confirm: boolean };

const initialState: State = { sessions: [], focusedId: null, closedIds: [], userSwitches: 0 };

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
    .map((info) => ({ info, output: '', error: null, draft: '', decidedId: null, confirmForceClose: false }));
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
      return patch(addSessions(state, [action.session]), action.session.id, () => ({
        info: action.session,
      }));

    case 'created': {
      const { session, userSwitchesAtStart } = action;
      if (state.closedIds.includes(session.id)) return state;
      // Events can be ahead of this response, except while they still say `initializing`.
      const next = patch(addSessions(state, [session]), session.id, ({ info }) =>
        info.status === 'initializing' ? { info: session } : {},
      );
      return state.userSwitches === userSwitchesAtStart ? { ...next, focusedId: session.id } : next;
    }

    case 'session:chunk':
      return patch(state, action.sessionId, ({ output }) => ({ output: output + action.text }));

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
      return { ...state, focusedId: action.sessionId, userSwitches: state.userSwitches + 1 };

    case 'focusStep': {
      const { sessions, focusedId } = state;
      if (sessions.length < 2) return state;
      const index = sessions.findIndex(({ info }) => info.id === focusedId);
      const next = sessions[(index + action.step + sessions.length) % sessions.length];
      return { ...state, focusedId: next.info.id, userSwitches: state.userSwitches + 1 };
    }

    case 'draft':
      return patch(state, action.sessionId, () => ({ draft: action.draft }));

    case 'promptSending':
      return patch(state, action.sessionId, () => ({ error: null }));

    case 'promptSent':
      // Keep anything typed while the request was in flight.
      return patch(state, action.sessionId, ({ draft }) => (draft === action.text ? { draft: '' } : {}));

    case 'decided':
      return patch(state, action.sessionId, () => ({ decidedId: action.checkpointId }));

    case 'confirmForceClose':
      return patch(state, action.sessionId, () => ({ confirmForceClose: action.confirm }));
  }
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export function App({ client }: AppProps) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [newName, setNewName] = useState('');
  const [skipPlan, setSkipPlan] = useState(false);
  const [creating, setCreating] = useState(false);
  /** Errors that belong to no Session: loading the list, or creating a Session. */
  const [appError, setAppError] = useState<string | null>(null);
  const promptRef = useRef<HTMLInputElement>(null);
  const newNameRef = useRef<HTMLInputElement>(null);

  const { sessions, focusedId, closedIds, userSwitches } = state;
  const focused = sessions.find(({ info }) => info.id === focusedId);
  const checkpoint = focused?.info.checkpoint;
  const undecided = checkpoint !== undefined && checkpoint.id !== focused?.decidedId;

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
    const unsubscribe = client.subscribe(dispatch);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [client]);

  // No dependency list: the shortcut must always act on the Checkpoint that is on screen.
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (!e.altKey) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        dispatch({ type: 'focusStep', step: e.key === 'ArrowDown' ? 1 : -1 });
      }
      // macOS types "å" for Option+A.
      if (['a', 'å'].includes(e.key.toLowerCase()) && !e.ctrlKey && !e.metaKey && undecided) {
        e.preventDefault();
        // A held key must not approve a Plan that arrives while it is down.
        if (!e.repeat) void decide('approve');
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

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
        name: newName.trim() || undefined,
        skipPlan: skipPlan || undefined,
      });
      dispatch({ type: 'created', session, userSwitchesAtStart: userSwitches });
      setSkipPlan(false);
      setNewName((current) => (current === newName ? '' : current));
    } catch (err) {
      setAppError(errorText(err, 'Failed to start Session'));
    } finally {
      setCreating(false);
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

  const canSend = (focused?.info.status === 'idle' || undecided) && focused?.draft.trim() !== '';

  /** Approve the Plan on screen, or send it back with the draft as feedback. */
  async function decide(decision: 'approve' | 'revise') {
    if (!focused || !checkpoint) return;
    const sessionId = focused.info.id;
    const checkpointId = checkpoint.id;
    const feedback = focused.draft;
    dispatch({ type: 'promptSending', sessionId });
    dispatch({ type: 'decided', sessionId, checkpointId });
    try {
      if (decision === 'approve') {
        await client.resolveCheckpoint(sessionId, { checkpointId, decision });
      } else {
        await client.resolveCheckpoint(sessionId, { checkpointId, decision, feedback });
        dispatch({ type: 'promptSent', sessionId, text: feedback });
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

  async function handleSubmitPrompt(e: FormEvent) {
    e.preventDefault();
    if (!focused || !canSend) return;
    if (checkpoint) return decide('revise');
    const sessionId = focused.info.id;
    const text = focused.draft;
    dispatch({ type: 'promptSending', sessionId });
    try {
      await client.sendPrompt(sessionId, text);
      dispatch({ type: 'promptSent', sessionId, text });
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
              const isFocused = info.id === focusedId;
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
                      <span className={`status status-${info.status}`}>{STATUS_LABELS[info.status]}</span>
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
      </aside>

      <main>
        {focused ? (
          <>
            <header>
              <h2>{focused.info.name}</h2>
              <span data-testid="session-status" className={`status status-${focused.info.status}`}>
                {STATUS_LABELS[focused.info.status]}
              </span>
            </header>
            <pre data-testid="session-output" className="output">
              {focused.output}
            </pre>
            {/* Keyed, so that a revised Plan starts scrolled to its top. */}
            {checkpoint?.kind === 'plan' && <PlanView key={checkpoint.id} plan={checkpoint.plan} />}
            {focused.error && (
              <p role="alert" className="error">
                {focused.error}
              </p>
            )}
            {/* Not keyed by Session: the input keeps DOM focus when the user switches. */}
            <form className="prompt" onSubmit={handleSubmitPrompt}>
              <input
                ref={promptRef}
                aria-label={checkpoint ? 'Feedback on the Plan' : 'Prompt'}
                placeholder={checkpoint ? 'Say what to change...' : 'Send a prompt...'}
                value={focused.draft}
                onChange={(e) =>
                  dispatch({ type: 'draft', sessionId: focused.info.id, draft: e.target.value })
                }
              />
              <button type="submit" disabled={!canSend}>
                {checkpoint ? 'Request changes' : 'Send'}
              </button>
              {checkpoint && (
                <button
                  type="button"
                  className="primary"
                  aria-keyshortcuts="Alt+A"
                  title="Alt+A"
                  disabled={!undecided}
                  onClick={() => {
                    // This button goes away with the Checkpoint; do not strand keyboard users.
                    promptRef.current?.focus();
                    void decide('approve');
                  }}
                >
                  Approve Plan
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
