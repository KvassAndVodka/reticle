import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { createBrowserDaemonClient, type Checkpoint, type DaemonEvent, type SessionInfo } from './daemon-client';

function makeSession(n: number, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: `sess-${n}`,
    name: `Task ${n}`,
    harness: 'fake',
    repoPath: '/tmp/repo',
    branch: `reticle/task-${n}`,
    worktreePath: `/tmp/worktrees/repo-${n}`,
    status: 'idle',
    planMode: false,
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
  let checkpointStatus: number;
  let interjectStatus: number;
  /** Answers POST /api/sessions. */
  let create: () => Response | Promise<Response>;
  /** Answers DELETE /api/sessions/:id. */
  let close: (url: string) => Response;
  const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions' && init?.method === 'POST') return create();
    if (url === '/api/sessions') return Response.json({ sessions: existing });
    if (init?.method === 'DELETE') return close(url);
    if (url.endsWith('/prompt')) return Response.json({}, { status: promptStatus });
    if (url.endsWith('/checkpoint')) return Response.json({}, { status: checkpointStatus });
    if (url.endsWith('/interject')) return Response.json({}, { status: interjectStatus });
    return Response.json({}, { status: 404 });
  });

  beforeEach(() => {
    existing = [];
    promptStatus = 202;
    checkpointStatus = 202;
    interjectStatus = 202;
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
  /** The bodies of all POST requests to `/api/sessions/sess-1/<action>`. */
  const bodiesOf = (action: string) =>
    fetchStub.mock.calls
      .filter(([url]) => url === `/api/sessions/sess-1/${action}`)
      .map(([, init]) => JSON.parse(String(init?.body)));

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
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();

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

  describe('permission requests', () => {
    const askingFor = (
      id: string,
      details: Partial<Extract<Checkpoint, { kind: 'permission' }>> = {},
    ): SessionInfo => ({
      ...one,
      status: 'waiting',
      checkpoint: { id, kind: 'permission', title: 'Run a command', ...details },
    });
    const card = () => screen.getByRole('region', { name: 'Permission request' });
    const approveButton = () => screen.getByRole('button', { name: 'Approve' });
    const rejectButton = () => screen.getByRole('button', { name: 'Reject' });
    const preTexts = () => [...card().querySelectorAll('pre')].map((el) => el.textContent);

    it('shows the whole request as plain text, with hidden characters escaped', async () => {
      const long = 'x'.repeat(20_000);
      await renderWith(
        askingFor('cp-1', {
          title: 'Run <b>this</b> **now**',
          toolKind: 'execute',
          locations: ['/repo/build', '/repo/a\u202eb'],
          rawInput: {
            command: 'echo one\n\trm -rf \u202ebuild\u0007\u200b\r',
            content: long,
            env: { CI: true, name: '\u2066x' },
          },
        }),
      );
      expect(within(card()).getByRole('heading', { name: 'Run <b>this</b> **now**' })).toBeInTheDocument();
      expect(card().querySelector('b, strong')).toBeNull();
      expect(card()).toHaveTextContent('execute');
      expect(within(card()).getByText('/repo/build')).toBeInTheDocument();
      expect(within(card()).getByText('/repo/a\\u{202e}b')).toBeInTheDocument();
      for (const label of ['command', 'content', 'env']) {
        expect(within(card()).getByText(label)).toBeInTheDocument();
      }
      expect(preTexts()).toEqual([
        'echo one\n\trm -rf \\u{202e}build\\u{7}\\u{200b}\\u{d}',
        long,
        '{\n  "CI": true,\n  "name": "\\u{2066}x"\n}',
      ]);
    });

    it.each([
      ['plain text', 'plain text'],
      [['a', 1], '[\n  "a",\n  1\n]'],
      [{}, '{}'],
    ])('shows input that has no fields: %j', async (rawInput, expected) => {
      await renderWith(askingFor('cp-1', { rawInput }));
      expect(preTexts()).toEqual([expected]);
    });

    it('says so when the Harness sent no input', async () => {
      await renderWith(askingFor('cp-1'));
      expect(card()).toHaveTextContent('did not send the tool input');
      expect(card()).not.toHaveTextContent('Locations');
      expect(card().querySelector('pre')).toBeNull();
    });

    it('approves with Alt+A, but not a request that just appeared', async () => {
      const user = await renderWith(askingFor('cp-1'));
      expect(approveButton()).toBeDisabled();
      await waitFor(() => expect(approveButton()).toBeEnabled());

      await user.keyboard('{Alt>}a{/Alt}');
      emit({ type: 'session:status', session: askingFor('cp-2') });
      await user.keyboard('{Alt>}a{/Alt}');
      expect(bodiesOf('checkpoint')).toEqual([{ checkpointId: 'cp-1', decision: 'approve' }]);

      await waitFor(() => expect(approveButton()).toBeEnabled());
      await user.click(approveButton());
      expect(bodiesOf('checkpoint')).toHaveLength(2);
      expect(bodiesOf('checkpoint')[1]).toEqual({ checkpointId: 'cp-2', decision: 'approve' });
      expect(promptInput()).toHaveFocus();
    });

    it.each(['r', '®'])('rejects at once with Alt+%s, and only once', async (key) => {
      const user = await renderWith(askingFor('cp-1'));
      await user.keyboard(`{Alt>}${key}{/Alt}`);
      expect(rejectButton()).toBeDisabled();
      await user.keyboard(`{Alt>}${key}{/Alt}`);
      expect(bodiesOf('checkpoint')).toEqual([{ checkpointId: 'cp-1', decision: 'reject' }]);
    });

    it('sends text at a permission request as an Interjection', async () => {
      const user = await renderWith(askingFor('cp-1'));
      await user.type(promptInput(), 'use trash instead{Enter}');
      expect(bodiesOf('interject')).toEqual([{ text: 'use trash instead' }]);
      expect(bodiesOf('checkpoint')).toEqual([]);
    });
  });

  describe('Interjections', () => {
    const running: SessionInfo = { ...one, status: 'running' };
    const interjectButton = () => screen.getByRole('button', { name: 'Interject' });
    const interruptButton = () => screen.queryByRole('button', { name: 'Interrupt' });

    it('sends the draft verbatim while the Session runs', async () => {
      const user = await renderWith(running);
      expect(promptInput()).toBeEnabled();
      expect(interjectButton()).toBeDisabled();
      await user.type(promptInput(), '   {Enter}');
      expect(bodiesOf('interject')).toEqual([]);

      await user.type(promptInput(), 'stop that ');
      await user.click(interjectButton());
      expect(bodiesOf('interject')).toEqual([{ text: '   stop that ' }]);
      expect(bodiesOf('prompt')).toEqual([]);
      await waitFor(() => expect(promptInput()).toHaveValue(''));
    });

    it('keeps the draft when the daemon refuses the Interjection', async () => {
      interjectStatus = 409;
      const user = await renderWith(running);
      await user.type(promptInput(), 'keep me{Enter}');
      expect(await screen.findByRole('alert')).toHaveTextContent('409');
      expect(promptInput()).toHaveValue('keep me');
    });

    it.each(['Escape', 'button'])('interrupts with %s and shows that it waits', async (how) => {
      const user = await renderWith(running);
      await user.type(promptInput(), 'draft');
      if (how === 'Escape') await user.keyboard('{Escape}');
      else await user.click(interruptButton()!);
      expect(bodiesOf('interject')).toEqual([{}]);

      emit({ type: 'session:status', session: { ...running, interrupting: true } });
      expect(status()).toHaveTextContent('Interrupting…');
      expect(row(one)).toHaveTextContent('Interrupting…');
      expect(promptInput()).toBeEnabled();
      expect(promptInput()).toHaveValue('draft');
      expect(interjectButton()).toBeDisabled();

      emitStatus('idle');
      expect(interruptButton()).toBeNull();
      expect(sendButton()).toBeEnabled();
      expect(promptInput()).toHaveFocus();
    });

    it('ignores Escape when it repeats, belongs to an input method, or nothing runs', async () => {
      const user = await renderWith(running);
      fireEvent.keyDown(promptInput(), { key: 'Escape', repeat: true });
      fireEvent.keyDown(promptInput(), { key: 'Escape', isComposing: true });
      emitStatus('idle');
      await user.keyboard('{Escape}');
      expect(bodiesOf('interject')).toEqual([]);
    });

    it.each(['initializing', 'errored'] as const)('disables the prompt while %s', async (state) => {
      await renderWith({ ...one, status: state });
      expect(promptInput()).toBeDisabled();
      expect(sendButton()).toBeDisabled();
      expect(interruptButton()).toBeNull();
    });
  });

  describe('Plans', () => {
    const waitingAt = (plan: string, base = one, id = 'cp-1'): SessionInfo => ({
      ...base,
      status: 'waiting',
      planMode: true,
      checkpoint: { id, kind: 'plan', plan },
    });
    const planView = () => screen.getByRole('region', { name: 'Plan' });
    const feedbackInput = () => screen.getByLabelText('Feedback on the Plan');
    const approveButton = () => screen.getByRole('button', { name: 'Approve Plan' });
    const checkpointCalls = () =>
      fetchStub.mock.calls
        .filter(([url]) => url.endsWith('/checkpoint'))
        .map(([url, init]) => [url, JSON.parse(String(init?.body))]);

    it('starts a Session without a Plan only when asked, once', async () => {
      const user = await renderWith();
      const skipPlan = screen.getByRole('checkbox', { name: 'Skip plan' });
      expect(skipPlan).not.toBeChecked();

      await user.click(skipPlan);
      await user.click(newSessionButton());
      expect(fetchStub).toHaveBeenLastCalledWith(
        '/api/sessions',
        expect.objectContaining({ body: JSON.stringify({ skipPlan: true }) }),
      );
      await waitFor(() => expect(skipPlan).not.toBeChecked());

      await user.click(newSessionButton());
      expect(fetchStub).toHaveBeenLastCalledWith('/api/sessions', expect.objectContaining({ body: '{}' }));
    });

    it('marks an idle Session in plan mode', async () => {
      await renderWith({ ...one, planMode: true }, two);
      expect(within(row(one)).getByText('Plan mode')).toBeInTheDocument();
      expect(within(row(two)).queryByText('Plan mode')).toBeNull();
      emitStatus('planning', { ...one, planMode: true });
      expect(within(row(one)).queryByText('Plan mode')).toBeNull();
    });

    it('renders Markdown and Mermaid without images, raw HTML or unsafe links', async () => {
      const diagram = '```mermaid\nflowchart LR\n  A[Plan] --> B[Write]\n```';
      await renderWith(
        waitingAt(
          `# Add login\n\n- first step\n\n| Option | Cost |\n| --- | --- |\n| JWT | Low |\n\n${diagram}\n\n${diagram}\n
![logo](https://evil.example/x.png) <img src="https://evil.example/y.png"> [docs](https://example.com) [bad](javascript:alert)`,
        ),
      );
      const plan = within(planView());
      expect(plan.getByRole('heading', { name: 'Add login' })).toBeInTheDocument();
      expect(plan.getByRole('listitem')).toHaveTextContent('first step');
      expect(plan.getByRole('cell', { name: 'JWT' })).toBeInTheDocument();
      expect(planView().querySelectorAll('svg.pele-flowchart')).toHaveLength(2);
      expect(planView().querySelector('svg')).toHaveTextContent('Write');

      expect(planView().querySelector('img')).toBeNull();
      expect(planView()).toHaveTextContent('[Image not loaded: logo]');
      const link = plan.getByRole('link', { name: 'docs' });
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(planView().innerHTML).not.toContain('javascript:');
    });

    it('shows the error and the source of a diagram it cannot draw', async () => {
      await renderWith(waitingAt('Before\n\n```mermaid\nflowchart LR\n  A --\n```\n\nAfter'));
      expect(planView()).toHaveTextContent(/Before.*Could not draw this diagram: Parse error on line 2.*After/);
      expect(within(planView()).getByText(/^flowchart LR\s+A --\s*$/)).toBeInTheDocument();
      expect(planView().querySelector('svg')).toBeNull();
    });

    it('approves with the button, once', async () => {
      const user = await renderWith(waitingAt('# Plan'));
      await user.click(approveButton());
      expect(approveButton()).toBeDisabled();
      await user.keyboard('{Alt>}a{/Alt}');
      expect(checkpointCalls()).toEqual([
        ['/api/sessions/sess-1/checkpoint', { checkpointId: 'cp-1', decision: 'approve' }],
      ]);

      emitStatus('running');
      expect(screen.queryByRole('region', { name: 'Plan' })).toBeNull();
      expect(promptInput()).toHaveFocus();
    });

    it('approves with Alt+A, only at a Checkpoint', async () => {
      const user = await renderWith(one);
      await user.keyboard('{Alt>}a{/Alt}');
      expect(checkpointCalls()).toEqual([]);

      emit({ type: 'session:status', session: waitingAt('# Plan') });
      await user.type(feedbackInput(), 'x');
      await user.keyboard('a{Alt>}a{/Alt}');
      expect(checkpointCalls()).toEqual([
        ['/api/sessions/sess-1/checkpoint', { checkpointId: 'cp-1', decision: 'approve' }],
      ]);
    });

    it('sends feedback with Enter and shows the revised Plan', async () => {
      const user = await renderWith(waitingAt('# First'));
      await user.type(feedbackInput(), '{Enter}');
      expect(checkpointCalls()).toEqual([]);

      await user.type(feedbackInput(), ' use two files {Enter}');
      expect(checkpointCalls()).toEqual([
        [
          '/api/sessions/sess-1/checkpoint',
          { checkpointId: 'cp-1', decision: 'revise', feedback: ' use two files ' },
        ],
      ]);
      await waitFor(() => expect(feedbackInput()).toHaveValue(''));

      emit({ type: 'session:status', session: waitingAt('# Second', one, 'cp-2') });
      expect(within(planView()).getByRole('heading', { name: 'Second' })).toBeInTheDocument();
      expect(approveButton()).toBeEnabled();
    });

    it('keeps the feedback and allows a retry when the daemon rejects it', async () => {
      checkpointStatus = 409;
      const user = await renderWith(waitingAt('# Plan'));
      await user.type(feedbackInput(), 'keep me{Enter}');
      expect(await screen.findByRole('alert')).toHaveTextContent('409');
      expect(feedbackInput()).toHaveValue('keep me');
      expect(approveButton()).toBeEnabled();
    });

    it('announces a Plan in a background Session without moving focus', async () => {
      const user = await renderWith(one, two);
      await user.type(promptInput(), 'typing');
      emit({ type: 'session:status', session: waitingAt('# Plan') });

      expect(within(row(one)).getByText('Waiting at Checkpoint')).toHaveClass('status-waiting');
      expect(focusedName()).toBe('Task 2');
      expect(screen.queryByRole('region', { name: 'Plan' })).toBeNull();
      expect(promptInput()).toHaveFocus();
      expect(promptInput()).toHaveValue('typing');
      await user.keyboard('{Alt>}a{/Alt}');
      expect(checkpointCalls()).toEqual([]);
    });
  });
});
