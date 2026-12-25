import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { createBrowserDaemonClient, type DaemonEvent, type SessionInfo } from './daemon-client';

function makeSession(n: number, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: `sess-${n}`,
    name: `Task ${n}`,
    harness: 'fake',
    repoPath: '/tmp/repo',
    branch: `reticle/task-${n}`,
    worktreePath: `/tmp/worktrees/repo-${n}`,
    status: 'idle',
    acpSessionId: `fake-session-${n}`,
    createdAt: `2026-12-22T00:00:0${n}.000Z`,
    ...overrides,
  };
}

const [one, two, three] = [makeSession(1), makeSession(2), makeSession(3)];

class StubWebSocket extends EventTarget {
  static latest: StubWebSocket;
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    StubWebSocket.latest = this;
  }
  close() {}
}

function emit(event: DaemonEvent) {
  act(() => {
    StubWebSocket.latest.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  });
}

const emitStatus = (status: SessionInfo['status'], base = one) =>
  emit({ type: 'session:status', session: { ...base, status } });

describe('Reticle App against a stubbed HTTP + WebSocket daemon', () => {
  let existing: SessionInfo[];
  let promptStatus: number;
  /** Answers POST /api/sessions. */
  let create: () => Response | Promise<Response>;
  /** Answers DELETE /api/sessions/:id. */
  let close: (url: string) => Response;
  const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions' && init?.method === 'POST') return create();
    if (url === '/api/sessions') return Response.json({ sessions: existing });
    if (init?.method === 'DELETE') return close(url);
    if (url.endsWith('/prompt')) return Response.json({}, { status: promptStatus });
    return Response.json({}, { status: 404 });
  });

  beforeEach(() => {
    existing = [];
    promptStatus = 202;
    create = () => Response.json({ session: one }, { status: 201 });
    close = () => new Response(null, { status: 204 });
    fetchStub.mockClear();
    vi.stubGlobal('fetch', fetchStub);
    vi.stubGlobal('WebSocket', StubWebSocket);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const status = () => screen.getByTestId('session-status');
  const output = () => screen.getByTestId('session-output');
  const promptInput = () => screen.getByLabelText('Prompt');
  const sendButton = () => screen.getByRole('button', { name: 'Send' });
  const newSessionButton = () => screen.getByRole('button', { name: 'New Session' });
  const rows = () => within(screen.getByRole('navigation', { name: 'Sessions' })).queryAllByRole('listitem');
  const row = (session: SessionInfo) => rows().find((el) => within(el).queryByText(session.name))!;
  const focusedName = () => screen.getByRole('heading', { level: 2 }).textContent;
  const closeButton = (session: SessionInfo) =>
    screen.getByRole('button', { name: `Close ${session.name}` });
  const discardButton = () => screen.queryByRole('button', { name: 'Discard changes and close' });

  /** Render with `sessions` listed by the daemon. The newest one gets focus. */
  async function renderWith(...sessions: SessionInfo[]) {
    existing = sessions;
    const user = userEvent.setup();
    render(<App client={createBrowserDaemonClient()} />);
    await waitFor(() => expect(rows()).toHaveLength(sessions.length));
    return user;
  }

  it('starts a named Session, sends a prompt, and renders running -> streamed output -> idle', async () => {
    const user = await renderWith();
    expect(StubWebSocket.latest.url).toBe(`ws://${window.location.host}/ws`);

    const nameInput = screen.getByLabelText('Session name (optional)');
    await user.type(nameInput, 'Task 1');
    await user.click(newSessionButton());
    expect(fetchStub).toHaveBeenLastCalledWith(
      '/api/sessions',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'Task 1' }) }),
    );
    expect(await screen.findByTestId('session-status')).toHaveTextContent('Idle');
    expect(nameInput).toHaveValue('');
    expect(newSessionButton()).toBeEnabled();
    expect(sendButton()).toBeDisabled();

    await user.type(promptInput(), 'hello ui');
    await user.click(sendButton());
    expect(fetchStub).toHaveBeenLastCalledWith(
      '/api/sessions/sess-1/prompt',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ text: 'hello ui' }) }),
    );
    expect(promptInput()).toHaveValue('');

    emitStatus('running');
    expect(status()).toHaveTextContent('Running');
    await user.type(promptInput(), 'next');
    expect(sendButton()).toBeDisabled();

    emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'Echo: ' });
    emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'hello ui' });
    expect(output()).toHaveTextContent('Echo: hello ui');

    emitStatus('idle');
    expect(status()).toHaveTextContent('Idle');
    expect(sendButton()).toBeEnabled();
  });

  it('shows the daemon error message when a Session fails to start', async () => {
    const user = await renderWith();
    create = () => Response.json({ error: 'Harness failed to start' }, { status: 502 });
    await user.click(newSessionButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Harness failed to start');
  });

  it('keeps the prompt text when the daemon rejects it', async () => {
    promptStatus = 409;
    const user = await renderWith(one);
    await user.type(promptInput(), 'do not lose me');
    await user.click(sendButton());

    expect(await screen.findByRole('alert')).toHaveTextContent('409');
    expect(promptInput()).toHaveValue('do not lose me');
  });

  it('lists every Session with its name, Harness, branch and live status', async () => {
    await renderWith(one, two);
    expect(rows()[0]).toHaveTextContent(/Task 1.*Idle.*fake.*reticle\/task-1/);
    expect(rows()[1]).toHaveTextContent(/Task 2.*Idle.*fake.*reticle\/task-2/);

    emitStatus('waiting');
    expect(row(one)).toHaveTextContent('Waiting at Checkpoint');
    expect(row(two)).toHaveTextContent('Idle');
  });

  it('never moves focus because of background events', async () => {
    await renderWith(one, two);
    emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'other output' });
    emit({ type: 'session:error', sessionId: 'sess-1', message: 'other error' });
    emitStatus('errored');
    emitStatus('initializing', three);

    expect(rows()).toHaveLength(3);
    expect(focusedName()).toBe('Task 2');
    expect(output()).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).toBeNull();
    // The background error is still visible, on its own row.
    expect(row(one)).toHaveTextContent('other error');
  });

  it('switches focus with Alt+Arrow keys while typing, and keeps each draft and output', async () => {
    const user = await renderWith(one, two, three);
    const current = () =>
      screen.getAllByRole('button', { current: true }).map((el) => el.querySelector('strong')?.textContent);
    const input = promptInput();
    await user.type(input, 'draft three');
    emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'output one' });

    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(current()).toEqual(['Task 1']);
    expect(output()).toHaveTextContent('output one');
    expect(promptInput()).toBe(input);
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    await user.keyboard('draft one');

    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(current()).toEqual(['Task 3']);
    expect(output()).toBeEmptyDOMElement();
    expect(input).toHaveValue('draft three');

    await user.keyboard('{Alt>}{ArrowUp}{ArrowUp}{/Alt}');
    expect(current()).toEqual(['Task 1']);
    expect(input).toHaveValue('draft one');

    await user.keyboard('{ArrowDown}');
    expect(current()).toEqual(['Task 1']);
  });

  it.each([
    ['focuses a new Session', false, 'Task 3'],
    ['keeps the focus the user chose while a new Session was starting', true, 'Task 1'],
  ])('%s', async (_, switchMeanwhile, expected) => {
    const user = await renderWith(one, two);
    let respond!: (res: Response) => void;
    create = () => new Promise((resolve) => (respond = resolve));
    await user.click(newSessionButton());
    emitStatus('initializing', three);
    expect(focusedName()).toBe('Task 2');
    if (switchMeanwhile) await user.click(within(row(one)).getByText('Task 1'));

    await act(async () => respond(Response.json({ session: three }, { status: 201 })));
    await waitFor(() => expect(newSessionButton()).toBeEnabled());
    expect(focusedName()).toBe(expected);
    expect(row(three)).toHaveTextContent('Idle');
  });

  it('closes the focused Session and focuses its neighbor', async () => {
    const user = await renderWith(one, two, three);
    await user.click(within(row(two)).getByText('Task 2'));
    await user.click(closeButton(two));
    expect(fetchStub).toHaveBeenLastCalledWith('/api/sessions/sess-2', { method: 'DELETE' });
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(focusedName()).toBe('Task 3');
    expect(promptInput()).toHaveFocus();

    // A late event must not bring the row back.
    emit({ type: 'session:closed', sessionId: 'sess-2' });
    emitStatus('idle', two);
    expect(rows()).toHaveLength(2);

    emit({ type: 'session:closed', sessionId: 'sess-3' });
    expect(focusedName()).toBe('Task 1');
    emit({ type: 'session:closed', sessionId: 'sess-1' });
    expect(screen.getByText(/No Sessions yet/)).toBeInTheDocument();
  });

  it('does not bring back a Session that closed while the list was loading', async () => {
    let respond!: (res: Response) => void;
    fetchStub.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
    render(<App client={createBrowserDaemonClient()} />);
    emit({ type: 'session:closed', sessionId: 'sess-1' });
    await act(async () => respond(Response.json({ sessions: [one, two] })));

    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(focusedName()).toBe('Task 2');
  });

  it('asks before it discards changes', async () => {
    close = (url) =>
      url.endsWith('?force=true')
        ? new Response(null, { status: 204 })
        : Response.json({ error: 'Worktree has uncommitted changes' }, { status: 409 });
    const user = await renderWith(one, two);

    await user.click(closeButton(one));
    expect(await within(row(one)).findByText(/will be lost/)).toBeInTheDocument();
    await user.click(within(row(one)).getByRole('button', { name: 'Cancel' }));
    expect(discardButton()).toBeNull();
    expect(rows()).toHaveLength(2);

    await user.click(closeButton(one));
    await waitFor(() => expect(discardButton()).toBeInTheDocument());
    await user.click(discardButton()!);
    expect(fetchStub).toHaveBeenLastCalledWith('/api/sessions/sess-1?force=true', { method: 'DELETE' });
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(focusedName()).toBe('Task 2');
  });

  it('shows other close errors without offering to discard changes', async () => {
    close = () => Response.json({ error: 'git failed' }, { status: 500 });
    const user = await renderWith(one);
    await user.click(closeButton(one));
    expect(await screen.findByRole('alert')).toHaveTextContent('git failed');
    expect(discardButton()).toBeNull();
  });
});
