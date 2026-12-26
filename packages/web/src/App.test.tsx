import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import {
  createBrowserDaemonClient,
  type Checkpoint,
  type CheckpointHistoryEntry,
  type DaemonEvent,
  type DiffFile,
  type EnvReport,
  type EnvTarget,
  type HarnessInfo,
  type Rule,
  type SessionDiff,
  type SessionInfo,
} from './daemon-client';

function makeSession(n: number, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: `sess-${n}`,
    name: `Task ${n}`,
    harness: 'fake',
    repoPath: '/tmp/repo',
    branch: `reticle/task-${n}`,
    worktreePath: `/tmp/worktrees/repo-${n}`,
    baseCommit: 'abcdef1234567890',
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
  /** Answers GET /api/sessions/:id/diff. */
  let getDiff: () => Response | Promise<Response>;
  /** Answers POST /api/sessions/:id/resume. */
  let resume: () => Response | Promise<Response>;
  /** Answers GET /api/sessions/:id/history. */
  let checkpoints: CheckpointHistoryEntry[];
  /** Answers GET /api/env, and POST to the paths below it. */
  let env: EnvReport;
  let postEnv: (url: string) => Response;
  /** Answers GET and PUT /api/env/rules/:name. */
  let rules: Record<string, Rule>;
  let putRule: (name: string) => Response;
  /** Answers GET /api/harnesses, and PUT to the paths below it. */
  let harnesses: HarnessInfo[];
  let putHarness: (body: { authMode: 'subscription' | 'api-key' }) => Response;
  const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/harnesses') return Response.json({ harnesses });
    if (url.startsWith('/api/harnesses/')) return putHarness(JSON.parse(String(init?.body)));
    if (url === '/api/env') return Response.json(env);
    if (url.startsWith('/api/env/rules/')) {
      const name = url.split('/').at(-1)!;
      return init?.method === 'PUT' ? putRule(name) : Response.json(rules[name]);
    }
    if (url.startsWith('/api/env/')) return postEnv(url);
    if (url === '/api/sessions' && init?.method === 'POST') return create();
    if (url === '/api/sessions') return Response.json({ sessions: existing });
    if (init?.method === 'DELETE') return close(url);
    if (url.endsWith('/prompt')) return Response.json({}, { status: promptStatus });
    if (url.endsWith('/checkpoint')) return Response.json({}, { status: checkpointStatus });
    if (url.endsWith('/diff')) return getDiff();
    if (url.endsWith('/resume')) return resume();
    if (url.endsWith('/history')) return Response.json({ checkpoints });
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
    getDiff = () => Response.json({}, { status: 404 });
    resume = () => Response.json({ session: one });
    checkpoints = [];
    env = { consent: 'accepted', targets: [], warnings: [], suggestions: [], mcpServers: [] };
    postEnv = () => Response.json(env);
    rules = {
      instructions: { content: 'Be brief', exists: true, revision: 'r1', path: '/home/me/.agents/AGENTS.md' },
      'reticle-plan': { content: '# Plan', exists: true, revision: 'p1', path: '/home/me/plan/SKILL.md' },
    };
    putRule = (name) => Response.json(rules[name]);
    harnesses = [];
    putHarness = () => Response.json({}, { status: 404 });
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

  it('sends the repository path only when it is filled in', async () => {
    const user = await renderWith();
    const pathInput = screen.getByLabelText('Repository path (optional)');
    const bodies = () =>
      fetchStub.mock.calls
        .filter(([url, init]) => url === '/api/sessions' && init?.method === 'POST')
        .map(([, init]) => JSON.parse(String(init?.body)));

    await user.type(pathInput, '  ');
    await user.click(newSessionButton());
    await waitFor(() => expect(newSessionButton()).toBeEnabled());
    await user.clear(pathInput);
    await user.type(pathInput, ' /home/me/my repo ');
    await user.click(newSessionButton());
    await waitFor(() => expect(bodies()).toEqual([{}, { repoPath: '/home/me/my repo' }]));
  });

  describe('Harness selection', () => {
    const claude: HarnessInfo = { id: 'claude-code', name: 'Claude Code', available: true };
    const other: HarnessInfo = { id: 'other', name: 'Other', available: true };
    const missing: HarnessInfo = { ...claude, available: false, installHint: 'npm install -g the-adapter' };
    const select = () => screen.findByRole('combobox', { name: 'Harness' });
    const created = () =>
      fetchStub.mock.calls
        .filter(([url, init]) => url === '/api/sessions' && init?.method === 'POST')
        .map(([, init]) => JSON.parse(String(init?.body)));

    it('starts the Harness that the user picks, and the first one by default', async () => {
      harnesses = [claude, other];
      const user = await renderWith();
      expect(await select()).toHaveValue('claude-code');
      await user.click(newSessionButton());
      await waitFor(() => expect(newSessionButton()).toBeEnabled());
      await user.selectOptions(await select(), 'Other');
      await user.click(newSessionButton());
      await waitFor(() => expect(created()).toEqual([{ harness: 'claude-code' }, { harness: 'other' }]));
    });

    it('does not offer a Harness that is not installed', async () => {
      harnesses = [missing, other];
      await renderWith();
      expect(await select()).toHaveValue('other');
      expect(screen.getByRole('option', { name: 'Claude Code (not installed)' })).toBeDisabled();
      expect(screen.queryByText(/npm install/)).toBeNull();
    });

    it('shows how to install the only Harness, until it is installed', async () => {
      harnesses = [missing];
      const user = await renderWith();
      expect(await select()).toHaveAccessibleDescription(
        'Claude Code is not installed. Run npm install -g the-adapter',
      );
      harnesses = [claude];
      await user.click(newSessionButton());
      await waitFor(() => expect(screen.queryByText(/npm install/)).toBeNull());
      expect(screen.getByRole('option', { name: 'Claude Code' })).toBeEnabled();
    });
  });

  it('asks before the page closes only while a Session is active, also one in the background', async () => {
    await renderWith(one, two);
    const isBlocked = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(focusedName()).toBe('Task 2');
    for (const active of ['planning', 'running', 'waiting'] as const) {
      emitStatus(active);
      expect([active, isBlocked()]).toEqual([active, true]);
    }
    for (const inactive of ['idle', 'disconnected', 'errored'] as const) {
      emitStatus(inactive);
      expect([inactive, isBlocked()]).toEqual([inactive, false]);
    }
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

  describe('after a daemon restart', () => {
    const lost = (session: SessionInfo): SessionInfo => ({ ...session, status: 'disconnected' });
    const resumed = () =>
      fetchStub.mock.calls.filter(([url]) => url.endsWith('/resume')).map(([url]) => url.split('/')[3]);
    const resumeButton = () => screen.queryByRole('button', { name: 'Resume' });
    const wait = (ms: number) => act(() => new Promise((done) => setTimeout(done, ms)));

    it('resumes the focused Session after a moment, and replaces its output with the replay', async () => {
      const user = await renderWith(one);
      await user.click(promptInput());
      emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'old output' });
      emit({ type: 'session:error', sessionId: 'sess-1', message: 'old error' });

      emitStatus('disconnected');
      expect(status()).toHaveTextContent('Disconnected');
      expect(row(one)).toHaveTextContent('Disconnected');
      expect(promptInput()).toBeDisabled();
      // The old output stays until the Harness replays it.
      expect(output()).toHaveTextContent('old output');
      expect(resumed()).toEqual([]);
      await waitFor(() => expect(resumed()).toEqual(['sess-1']));
      expect(resumeButton()).toBeNull();

      emitStatus('initializing');
      emit({ type: 'session:reset', sessionId: 'sess-1' });
      expect(output()).toBeEmptyDOMElement();
      expect(screen.queryByRole('alert')).toBeNull();
      emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'replayed' });
      emitStatus('idle');
      expect(output().textContent).toBe('replayed');
      expect(promptInput()).toBeEnabled();
      await wait(350);
      expect(resumed()).toHaveLength(1);
    });

    it('clears only the Session that resumes', async () => {
      await renderWith(one, two);
      emit({ type: 'session:chunk', sessionId: 'sess-2', text: 'mine' });
      emit({ type: 'session:reset', sessionId: 'sess-1' });
      expect(output()).toHaveTextContent('mine');
    });

    it('does not resume Sessions that the user only passes with Alt+Arrow', async () => {
      const user = await renderWith(lost(one), lost(two), three);
      await user.keyboard('{Alt>}{ArrowDown}{ArrowDown}{/Alt}');
      expect(focusedName()).toBe('Task 2');
      await waitFor(() => expect(resumed()).toEqual(['sess-2']));
      await user.keyboard('{Alt>}{ArrowUp}{ArrowUp}{/Alt}');
      expect(focusedName()).toBe('Task 3');
      await wait(350);
      expect(resumed()).toEqual(['sess-2']);
    });

    it('resumes an errored Session only when asked, and shows why it failed', async () => {
      resume = () => Response.json({ error: 'Worktree is missing: /tmp/x' }, { status: 502 });
      const user = await renderWith({ ...one, status: 'errored' });
      await wait(350);
      expect(resumed()).toEqual([]);

      await user.click(resumeButton()!);
      expect(resumed()).toEqual(['sess-1']);
      expect(await screen.findByRole('alert')).toHaveTextContent('Worktree is missing: /tmp/x');
      expect(resumeButton()).toBeInTheDocument();

      emitStatus('initializing');
      expect(resumeButton()).toBeNull();
      emitStatus('idle');
      expect(resumeButton()).toBeNull();
      expect(promptInput()).toHaveFocus();
    });

    it('offers to try again when the request did not reach the daemon', async () => {
      resume = () => Promise.reject(new TypeError('Failed to fetch'));
      const user = await renderWith(lost(one));
      expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch');
      await user.click(resumeButton()!);
      expect(resumed()).toHaveLength(2);
    });

    it('connects again with growing delays, and then shows live updates', async () => {
      const { unmount } = render(<App client={createBrowserDaemonClient()} />);
      emitStatus('running');
      const drop = () => {
        const socket = StubWebSocket.latest;
        act(() => void socket.dispatchEvent(new Event('close')));
        return socket;
      };
      const first = drop();
      await wait(400);
      expect(StubWebSocket.latest).toBe(first);
      await waitFor(() => expect(StubWebSocket.latest).not.toBe(first));

      // The second attempt fails too, so the next one waits longer.
      const second = drop();
      await wait(700);
      expect(StubWebSocket.latest).toBe(second);
      await waitFor(() => expect(StubWebSocket.latest).not.toBe(second));

      act(() => void StubWebSocket.latest.dispatchEvent(new Event('open')));
      emitStatus('idle');
      emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'live again' });
      expect(status()).toHaveTextContent('Idle');
      expect(output()).toHaveTextContent('live again');

      unmount();
      const last = drop();
      await wait(700);
      expect(StubWebSocket.latest).toBe(last);
    });
  });

  describe('History', () => {
    const history = () => screen.getByRole('region', { name: 'History' });
    const entries = () => within(history()).queryAllByRole('listitem');
    const loads = () => fetchStub.mock.calls.filter(([url]) => url.endsWith('/history')).length;
    const createdAt = '2026-12-26T10:00:00.000Z';
    const decidedAt = '2026-12-26T10:05:00.000Z';

    async function openHistory(...sessions: SessionInfo[]) {
      const user = await renderWith(...sessions);
      await user.click(screen.getByRole('tab', { name: 'History' }));
      return user;
    }

    it('lists Plans and permission requests with times and decisions', async () => {
      const plan = '# Add login\n\n```mermaid\nflowchart LR\n  A[Plan] --> B[Write]\n```';
      checkpoints = [
        { id: 'a', kind: 'plan', plan, decision: 'revised', createdAt, decidedAt },
        {
          id: 'b',
          kind: 'permission',
          title: 'rm \u202ebuild',
          toolKind: 'execute',
          locations: ['/repo/\u200bbuild'],
          rawInput: { command: '<b>rm</b> \u0007' },
          decision: 'approved',
          createdAt,
          decidedAt,
        },
        { id: 'c', kind: 'permission', title: 'late', decision: 'expired', createdAt, decidedAt },
        { id: 'd', kind: 'permission', title: 'no', decision: 'rejected', createdAt, decidedAt },
        { id: 'e', kind: 'permission', title: 'now', createdAt },
      ];
      const user = await openHistory(one);
      await waitFor(() => expect(entries()).toHaveLength(5));
      expect(screen.queryByTestId('session-output')).toBeNull();
      const [first, second, third, fourth, fifth] = entries();
      expect(first).toHaveTextContent('Changes requested');
      expect([...first.querySelectorAll('time')].map((el) => el.dateTime)).toEqual([createdAt, decidedAt]);
      expect(second).toHaveTextContent('Approved');
      expect(third).toHaveTextContent('Expired');
      expect(fourth).toHaveTextContent('Rejected');
      expect(fifth).toHaveTextContent('Waiting for you');

      expect(within(history()).queryByRole('region')).toBeNull();
      await user.click(within(first).getByRole('button', { name: 'Show Plan' }));
      const planView = within(first).getByRole('region', { name: 'Plan' });
      expect(within(planView).getByRole('heading', { name: 'Add login' })).toBeInTheDocument();
      expect(planView.querySelector('svg.pele-flowchart')).toHaveTextContent('Write');
      await user.click(within(first).getByRole('button', { name: 'Hide Plan' }));
      expect(within(first).queryByRole('region')).toBeNull();

      await user.click(within(second).getByRole('button', { name: 'Show rm \\u{202e}build' }));
      const request = within(second).getByRole('region', { name: 'Permission request' });
      expect(request).toHaveTextContent('/repo/\\u{200b}build');
      expect(request.querySelector('pre')!.textContent).toBe('<b>rm</b> \\u{7}');
      expect(second.textContent).not.toMatch(/[\u200b\u202e\u0007]/);
    });

    it('loads again when a Checkpoint arrives or is decided, and follows the focus', async () => {
      const user = await openHistory(one, two);
      expect(await within(history()).findByText(/No Plans or permission requests yet/)).toBeInTheDocument();
      expect(loads()).toBe(1);

      checkpoints = [{ id: 'a', kind: 'permission', title: 'Run it', createdAt }];
      const checkpoint: Checkpoint = { id: 'a', kind: 'permission', title: 'Run it' };
      emit({ type: 'session:status', session: { ...two, status: 'waiting', checkpoint } });
      await waitFor(() => expect(entries()).toHaveLength(1));
      // The request itself stays on screen: Alt+A approves it.
      expect(screen.getByRole('region', { name: 'Permission request' })).toBeInTheDocument();
      emit({ type: 'session:chunk', sessionId: 'sess-2', text: 'x' });
      expect(loads()).toBe(2);
      emitStatus('running', two);
      await waitFor(() => expect(loads()).toBe(3));

      await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
      await waitFor(() => expect(fetchStub).toHaveBeenLastCalledWith('/api/sessions/sess-1/history'));
    });
  });

  describe('Environment', () => {
    const view = () => screen.queryByRole('region', { name: 'Environment' });
    const openButton = () => screen.getByRole('button', { name: /^Environment/ });
    const instructions = () => screen.getByRole('textbox', { name: 'Shared Instructions (AGENTS.md)' });
    const saveButton = () => screen.getByRole('button', { name: 'Save Shared Instructions (AGENTS.md)' });
    /** The bodies of all requests with this method and URL. */
    const sent = (method: string, url: string) =>
      fetchStub.mock.calls
        .filter(([calledUrl, init]) => calledUrl === url && init?.method === method)
        .map(([, init]) => JSON.parse(String(init?.body)));

    const skill: EnvTarget = {
      path: '/home/me/.agents/skills/reticle-plan/SKILL.md',
      kind: 'file',
      content: '# Shipped skill',
      status: 'missing',
      handled: false,
    };
    const link: EnvTarget = {
      path: '/home/me/.claude/skills/review\u202e',
      kind: 'skill-link',
      harness: 'Claude Code',
      source: '/home/me/.agents/skills/review',
      status: 'missing',
      handled: false,
    };
    const taken: EnvTarget = { ...link, path: '/home/me/.claude/CLAUDE.md', kind: 'link', status: 'blocked' };

    async function openEnvironment(...sessions: SessionInfo[]) {
      const user = await renderWith(...sessions);
      await user.click(openButton());
      await waitFor(() => expect(instructions()).toBeEnabled());
      return user;
    }

    it('asks for consent on the first run, with one checkbox for each link or file', async () => {
      env = { ...env, consent: null, targets: [skill, link, taken] };
      const user = await renderWith(one);
      const form = await screen.findByRole('form', { name: 'Consent' });
      expect(focusedName()).toBe('Environment');
      const boxes = within(form).getAllByRole('checkbox');
      expect(boxes).toHaveLength(2);
      for (const box of boxes) expect(box).toBeChecked();
      expect(form).toHaveTextContent('/home/me/.claude/skills/review\\u{202e}');
      expect(form).toHaveTextContent('Link to /home/me/.agents/skills/review');
      expect(form).toHaveTextContent('# Shipped skill');
      expect(form).toHaveTextContent(/links new skills on its own/);
      // Not before the user decided.
      expect(screen.queryByRole('textbox', { name: /Shared Instructions/ })).toBeNull();

      await user.click(boxes[1]);
      env = { ...env, consent: 'accepted', targets: [{ ...skill, status: 'present' }, { ...link, handled: true }] };
      await user.click(screen.getByRole('button', { name: 'Accept selected' }));
      expect(sent('POST', '/api/env/consent')).toEqual([{ accept: [skill.path], skip: [link.path] }]);

      const status = await screen.findByRole('region', { name: 'Sync status' });
      expect(within(status).getAllByRole('listitem')[0]).toHaveTextContent('Shared');
      await user.click(within(status).getByRole('button', { name: /^Create .*review/ }));
      await user.click(screen.getByRole('button', { name: 'Sync now' }));
      expect(sent('POST', '/api/env/sync')).toEqual([{ targets: [link.path] }, {}]);
    });

    it('declines, goes back to the Session, and stays closed from then on', async () => {
      env = { ...env, consent: null, targets: [skill] };
      const user = await renderWith(one);
      const decline = await screen.findByRole('button', { name: 'Decline / Skip for now' });
      env = { ...env, consent: 'declined' };
      await user.click(decline);
      expect(sent('POST', '/api/env/consent')).toEqual([{ decline: true }]);
      await waitFor(() => expect(view()).toBeNull());
      expect(focusedName()).toBe('Task 1');
      expect(promptInput()).toHaveFocus();

      cleanup();
      await renderWith(one);
      await waitFor(() => expect(focusedName()).toBe('Task 1'));
      expect(view()).toBeNull();
      // The user can still change their mind.
      await user.click(openButton());
      expect(screen.getByRole('button', { name: 'Accept selected' })).toBeEnabled();
    });

    it('stays on the consent screen when the daemon refuses, and loads the list again', async () => {
      env = { ...env, consent: null, targets: [skill, link] };
      const user = await renderWith();
      const accept = await screen.findByRole('button', { name: 'Accept selected' });
      postEnv = () => Response.json({ error: 'Reticle did not offer to create it' }, { status: 400 });
      env = { ...env, targets: [skill] };
      await user.click(accept);
      expect(await screen.findByRole('alert')).toHaveTextContent('did not offer');
      await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /home/ })).toHaveLength(1));
    });

    it('never approves, rejects or interrupts a Session behind it', async () => {
      const asking: SessionInfo = {
        ...one,
        status: 'waiting',
        checkpoint: { id: 'cp-1', kind: 'permission', title: 'Run a command' },
      };
      const user = await renderWith(asking);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
      await user.click(openButton());
      expect(screen.queryByRole('region', { name: 'Permission request' })).toBeNull();
      expect(screen.queryAllByRole('button', { current: true })).toEqual([openButton()]);
      const press = () => user.keyboard('{Alt>}a{/Alt}{Alt>}å{/Alt}{Alt>}r{/Alt}{Escape}');
      await press();
      await waitFor(() => expect(instructions()).toBeEnabled());
      await user.click(instructions());
      await press();
      // Also not a Plan, which has no delay before the approval.
      const checkpoint: Checkpoint = { id: 'cp-2', kind: 'plan', plan: '# Plan' };
      emit({ type: 'session:status', session: { ...one, status: 'waiting', checkpoint } });
      await press();
      emitStatus('running');
      await press();
      expect(bodiesOf('checkpoint')).toEqual([]);
      expect(bodiesOf('interject')).toEqual([]);

      // Back on screen, a request is guarded again like a new one.
      emit({ type: 'session:status', session: asking });
      await user.click(screen.getByRole('button', { name: 'Back to Sessions' }));
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
      await user.keyboard('{Alt>}a{/Alt}');
      expect(bodiesOf('checkpoint')).toEqual([{ checkpointId: 'cp-1', decision: 'approve' }]);
    });

    it('does not resume a disconnected Session behind it', async () => {
      env = { ...env, consent: null };
      await renderWith({ ...one, status: 'disconnected' });
      await screen.findByRole('form', { name: 'Consent' });
      await act(() => new Promise((done) => setTimeout(done, 350)));
      expect(fetchStub.mock.calls.some(([url]) => url.endsWith('/resume'))).toBe(false);
    });

    it('shows warnings, manual steps and MCP servers, and counts only the warnings', async () => {
      env = {
        ...env,
        targets: [taken],
        warnings: ['/home/me/a\u202e is a broken link', 'MCP server "x" is skipped'],
        suggestions: [{ message: 'Add this line:', snippet: '@~/.agents/AGENTS.md' }],
        mcpServers: [{ name: 'docs', transport: 'http' }],
      };
      const user = await renderWith(one);
      await waitFor(() => expect(openButton()).toHaveTextContent('2 warnings'));
      expect(view()).toBeNull();
      await user.click(openButton());
      expect(screen.getByRole('region', { name: 'Warnings' })).toHaveTextContent('/home/me/a\\u{202e} is a broken');
      expect(screen.getByRole('region', { name: 'Suggestions' })).toHaveTextContent('@~/.agents/AGENTS.md');
      expect(screen.getByRole('region', { name: 'MCP servers' })).toHaveTextContent('docs http');
      const status = screen.getByRole('region', { name: 'Sync status' });
      expect(status).toHaveTextContent('your own file is there');
      expect(within(status).queryByRole('button')).toBeNull();
    });

    it('changes how Claude Code signs in, and shows only whether there is a key', async () => {
      const claude: HarnessInfo = {
        id: 'claude-code',
        name: 'Claude Code',
        available: true,
        auth: { mode: 'subscription', hasApiKeyEnv: false },
      };
      harnesses = [claude, { id: 'other', name: 'Other', available: true }];
      const user = await openEnvironment(one);
      const settings = screen.getByRole('region', { name: 'Claude Code authentication' });
      const radio = (name: string) => within(settings).getByRole('radio', { name });
      expect(screen.queryByRole('region', { name: 'Other authentication' })).toBeNull();
      expect(radio('Subscription')).toBeChecked();
      expect(settings).toHaveTextContent("ANTHROPIC_API_KEY: not set in the daemon's environment");
      expect(settings).toHaveTextContent('applies to the next Session that you create or resume');

      putHarness = () => Response.json({ error: 'disk full' }, { status: 500 });
      await user.click(radio('API key'));
      expect(await within(settings).findByRole('alert')).toHaveTextContent('disk full');
      expect(radio('Subscription')).toBeChecked();

      putHarness = ({ authMode }) =>
        Response.json({ harness: { ...claude, auth: { mode: authMode, hasApiKeyEnv: true } } });
      await user.click(radio('API key'));
      await waitFor(() => expect(radio('API key')).toBeChecked());
      expect(within(settings).queryByRole('alert')).toBeNull();
      expect(settings).toHaveTextContent("ANTHROPIC_API_KEY: set in the daemon's environment");
      expect(sent('PUT', '/api/harnesses/claude-code')).toEqual([{ authMode: 'api-key' }, { authMode: 'api-key' }]);
    });

    it('keeps drafts while the user works in Sessions, and saves them', async () => {
      const user = await openEnvironment(one, two);
      expect(instructions()).toHaveValue('Be brief');
      expect(screen.getByRole('textbox', { name: 'Plan Skill (reticle-plan)' })).toHaveValue('# Plan');
      expect(saveButton()).toBeDisabled();
      await user.type(instructions(), ' and kind');

      await user.click(within(row(one)).getByText('Task 1'));
      expect(focusedName()).toBe('Task 1');
      expect(view()).toBeNull();
      await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
      await user.click(openButton());
      await waitFor(() =>
        expect(fetchStub.mock.calls.filter(([url]) => url === '/api/env/rules/instructions').length).toBeGreaterThan(1),
      );
      expect(instructions()).toHaveValue('Be brief and kind');

      rules.instructions = { ...rules.instructions, content: 'Be brief and kind', revision: 'r2' };
      await user.click(saveButton());
      expect(sent('PUT', '/api/env/rules/instructions')).toEqual([
        { content: 'Be brief and kind', expectedRevision: 'r1' },
      ]);
      await waitFor(() => expect(saveButton()).toBeDisabled());
      expect(instructions()).toHaveValue('Be brief and kind');
    });

    it.each([
      ['Keep my draft', 'Be brief!'],
      ['Discard my draft', 'From my editor'],
    ])('shows a conflict with the file on disk: %s', async (choice, expected) => {
      const user = await openEnvironment(one);
      await user.type(instructions(), '!');
      rules.instructions = { ...rules.instructions, content: 'From my editor', revision: 'r2' };
      putRule = () => Response.json({ error: 'AGENTS.md changed on disk' }, { status: 409 });
      await user.click(saveButton());
      expect(await screen.findByRole('alert')).toHaveTextContent('changed on disk');
      expect(await screen.findByText('From my editor')).toBeInTheDocument();
      expect(instructions()).toHaveValue('Be brief!');
      expect(saveButton()).toBeDisabled();

      await user.click(screen.getByRole('button', { name: choice }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(instructions()).toHaveValue(expected);
      if (choice === 'Discard my draft') {
        expect(saveButton()).toBeDisabled();
        return;
      }
      putRule = (name) => Response.json({ ...rules[name], content: expected, revision: 'r3' });
      await user.click(saveButton());
      expect(sent('PUT', '/api/env/rules/instructions').at(-1)).toEqual({ content: expected, expectedRevision: 'r2' });
    });

    it('offers the shipped text of a newer Plan skill', async () => {
      const update = { shippedVersion: 2, shippedContent: '# Newer Plan skill', updateAvailable: true };
      rules['reticle-plan'] = { ...rules['reticle-plan'], ...update };
      await openEnvironment(one);
      const note = await screen.findByRole('note');
      expect(note).toHaveTextContent('version 2');
      expect(note).toHaveTextContent('# Newer Plan skill');
      expect(screen.getByRole('textbox', { name: 'Plan Skill (reticle-plan)' })).toHaveValue('# Plan');
    });
  });

  describe('Changes', () => {
    const file = (path: string, overrides: Partial<DiffFile> = {}): DiffFile => ({
      path,
      status: 'modified',
      additions: 1,
      deletions: 1,
      binary: false,
      hunks: [
        {
          header: '@@ -10,3 +10,3 @@ function login()',
          oldStart: 10,
          newStart: 10,
          lines: [' before', '-const old = 1;', '+const next = 2;', ' after'],
        },
      ],
      ...overrides,
    });
    const diffOf = (...files: DiffFile[]): SessionDiff => ({
      baseCommit: 'abcdef1234567890',
      files,
      withheld: [],
      stagedDiffers: [],
      conflicts: [],
      unchecked: [],
    });
    const HUNK = '@@ -10,3 +10,3 @@ function login()\n before\n-const old = 1;\n+const next = 2;\n after';
    const EXPLAIN = 'Explain src/login.ts:11 — do not edit files';

    const changes = () => screen.getByRole('region', { name: 'Changes' });
    const fileCard = (path: string) => screen.getByRole('region', { name: path });
    const line = (text: string | RegExp) => within(changes()).getByText(text);
    const commentBox = () => screen.queryByPlaceholderText('Comment on this line...');
    const chips = () =>
      within(screen.queryByRole('list', { name: 'Attachments' }) ?? document.createElement('ul'))
        .queryAllByRole('listitem')
        .map((el) => el.querySelector('span')!.textContent);
    const preview = () => screen.getByTestId('message-preview').textContent;
    const loads = () => fetchStub.mock.calls.filter(([url]) => url.endsWith('/diff')).map(([url]) => url);

    /** Open the Changes tab of the focused Session and wait for its diff. */
    async function openChanges(diff: SessionDiff, ...sessions: SessionInfo[]) {
      getDiff = () => Response.json(diff);
      const user = await renderWith(...sessions);
      await user.click(screen.getByRole('tab', { name: 'Changes' }));
      await within(changes()).findByText(/changed since abcdef1/);
      return user;
    }

    it('swaps only the output, and loads on open, at the end of a turn, and on Refresh', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), one);
      expect(screen.queryByTestId('session-output')).toBeNull();
      expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true');
      expect(fileCard('src/login.ts')).toHaveTextContent('modified');
      expect(line('-const old = 1;')).toBeInTheDocument();
      expect(loads()).toEqual(['/api/sessions/sess-1/diff']);

      emitStatus('running');
      emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'hi' });
      expect(loads()).toHaveLength(1);
      getDiff = () => Response.json(diffOf(file('src/second.ts')));
      emitStatus('idle');
      expect(await screen.findByRole('region', { name: 'src/second.ts' })).toBeInTheDocument();
      expect(loads()).toHaveLength(2);

      getDiff = () => Response.json({ error: 'git failed' }, { status: 500 });
      await user.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('git failed');
      // The last good diff stays.
      expect(fileCard('src/second.ts')).toBeInTheDocument();

      await user.click(screen.getByRole('tab', { name: 'Output' }));
      expect(output()).toHaveTextContent('hi');
      emitStatus('running');
      emitStatus('idle');
      expect(output()).toBeInTheDocument();
      expect(loads()).toHaveLength(3);
    });

    it('waits for a Session that is initializing, and follows the focus', async () => {
      getDiff = () => Response.json(diffOf());
      const user = await renderWith(one, { ...two, status: 'initializing' });
      await user.click(screen.getByRole('tab', { name: 'Changes' }));
      expect(loads()).toEqual([]);
      emitStatus('idle', two);
      expect(await screen.findByText(/No changes since/)).toBeInTheDocument();
      expect(loads()).toEqual(['/api/sessions/sess-2/diff']);
      await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
      await waitFor(() => expect(loads().at(-1)).toBe('/api/sessions/sess-1/diff'));
    });

    it('shows conflicts and everything that the diff leaves out', async () => {
      const sessions = [
        { id: 'sess-2', name: 'Task 2' },
        { id: 'sess-3', name: 'Task\u202e 3' },
      ];
      await openChanges(
        {
          ...diffOf(
            file('src/login.ts'),
            file('other.ts'),
            file('logo.png', { binary: true, hunks: [] }),
            file('huge.txt', { omitted: true, hunks: [], additions: 9000 }),
          ),
          withheld: ['.env', 'vendor/lib/'],
          stagedDiffers: ['staged.ts'],
          conflicts: [
            { path: 'src/login.ts', sessions },
            { path: '.env', sessions: sessions.slice(0, 1) },
          ],
          unchecked: ['Task 4'],
        },
        { ...one, worktreePath: "/tmp/it's here" },
      );
      expect(fileCard('src/login.ts')).toHaveTextContent('Also changed by Task 2, Task\\u{202e} 3');
      expect(fileCard('other.ts')).not.toHaveTextContent('Also changed');
      expect(line('.env: also changed by Task 2')).toBeInTheDocument();
      expect(line('vendor/lib/')).toBeInTheDocument();
      expect(line('staged.ts').closest('div')).toHaveTextContent('staged version is not what is on disk');
      expect(line(/Could not check for conflicts with Task 4/)).toBeInTheDocument();
      expect(fileCard('logo.png')).toHaveTextContent('Binary file');
      expect(fileCard('huge.txt')).toHaveTextContent('+9000');
      expect(fileCard('huge.txt')).not.toHaveTextContent('modified');
      expect(line(`git -C '/tmp/it'\\''s here' diff abcdef1234567890`)).toBeInTheDocument();
    });

    it('shows paths and lines as plain text, with hidden characters escaped', async () => {
      const lines = ['+<img src=x onerror=alert(1)>', '+a\u202eb', '\\ No newline at end of file'];
      await openChanges(
        diffOf(file('a\u200b.ts', { hunks: [{ header: '@@ -0,0 +1,2 @@', oldStart: 0, newStart: 1, lines }] })),
        one,
      );
      expect(fileCard('a\\u{200b}.ts').querySelector('img')).toBeNull();
      expect(line(lines[0])).toBeInTheDocument();
      expect(line('+a\\u{202e}b')).toBeInTheDocument();
      expect(line('\\ No newline at end of file')).toBeInTheDocument();
    });

    it('collapses a file above 500 lines, and caps an attachment at 80 lines around the click', async () => {
      const lines = Array.from({ length: 501 }, (_, i) => `+line ${i + 1}`);
      const long = file('long.ts', { hunks: [{ header: '@@ -0,0 +1,501 @@', oldStart: 0, newStart: 1, lines }] });
      const user = await openChanges(diffOf(long), one);
      expect(within(changes()).queryByText('+line 1')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Show 501 lines' }));

      await user.click(line('+line 200'));
      const sent = preview()!.split('\n');
      expect(sent.slice(0, 5)).toEqual([
        'Explain long.ts:200 — do not edit files',
        '',
        'long.ts:200',
        '```diff',
        '@@ -0,0 +160,80 @@',
      ]);
      expect(sent.slice(5)).toEqual([...lines.slice(159, 239), '```']);

      await user.click(line('@@ -0,0 +1,501 @@'));
      expect(chips()).toEqual(['long.ts:200', 'long.ts:1-80']);
      await user.click(screen.getByRole('button', { name: 'Collapse' }));
      expect(within(changes()).queryByText('+line 1')).toBeNull();
    });

    it('attaches a clicked line and sends exactly what the preview shows', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), one);
      await user.click(line('+const next = 2;'));
      expect(promptInput()).toHaveValue(EXPLAIN);
      expect(promptInput()).toHaveFocus();
      expect(chips()).toEqual(['src/login.ts:11']);

      await user.keyboard(' please');
      const message = `${EXPLAIN} please\n\nsrc/login.ts:11\n\`\`\`diff\n${HUNK}\n\`\`\``;
      expect(preview()).toBe(message);
      await user.keyboard('{Enter}');
      expect(bodiesOf('prompt')).toEqual([{ text: message }]);
      await waitFor(() => expect(promptInput()).toHaveValue(''));
      expect(chips()).toEqual([]);
    });

    it('keeps the draft and the attachments when the daemon refuses them', async () => {
      promptStatus = 409;
      const user = await openChanges(diffOf(file('src/login.ts')), one);
      await user.click(line('+const next = 2;'));
      await user.keyboard('{Enter}');
      expect(await screen.findByRole('alert')).toHaveTextContent('409');
      expect(promptInput()).toHaveValue(EXPLAIN);
      expect(chips()).toEqual(['src/login.ts:11']);
    });

    it('replaces only text that it put in the prompt box itself', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), one);
      await user.click(line('+const next = 2;'));
      await user.click(line('-const old = 1;'));
      expect(promptInput()).toHaveValue('Explain src/login.ts:11 (old) — do not edit files');
      await user.click(line('-const old = 1;'));
      expect(chips()).toEqual(['src/login.ts:11', 'src/login.ts:11 (old)']);

      await user.click(screen.getByRole('button', { name: 'Remove src/login.ts:11' }));
      await user.click(screen.getByRole('button', { name: 'Remove src/login.ts:11 (old)' }));
      expect(chips()).toEqual([]);
      expect(promptInput()).toHaveValue('');
      expect(promptInput()).toHaveFocus();

      await user.keyboard('my own words');
      await user.click(line(/^@@/));
      expect(promptInput()).toHaveValue('my own words');
      expect(chips()).toEqual(['src/login.ts:10-12']);
    });

    it('uses a fence that no hunk can close', async () => {
      const lines = ['+````', '+```js'];
      const hunks = [{ header: '@@ -0,0 +1,2 @@', oldStart: 0, newStart: 1, lines }];
      const user = await openChanges(diffOf(file('README.md', { hunks })), one);
      await user.click(line('+````'));
      expect(preview()).toContain('\n`````diff\n@@ -0,0 +1,2 @@\n+````\n+```js\n`````');
    });

    it('sends review comments as an Interjection while the Session runs', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), { ...one, status: 'running' });
      await user.click(screen.getByRole('button', { name: 'Comment on line 11' }));
      expect(commentBox()).toHaveFocus();
      await user.keyboard('half{Escape}');
      expect(commentBox()).toBeNull();
      expect(bodiesOf('interject')).toEqual([]);
      expect(line('+const next = 2;')).toHaveFocus();
      expect(chips()).toEqual([]);

      await user.keyboard('c');
      await user.keyboard('rename this{Enter}');
      expect(commentBox()).toBeNull();
      expect(chips()).toEqual(['src/login.ts:11 — rename this']);
      expect(promptInput()).toHaveValue('Address these review comments');
      // The focus stays in the diff, to go on with the review.
      expect(line('+const next = 2;')).toHaveFocus();

      await user.click(screen.getByRole('button', { name: 'Interject' }));
      const block = `src/login.ts:11\nComment: rename this\n\`\`\`diff\n${HUNK}\n\`\`\``;
      expect(bodiesOf('interject')).toEqual([{ text: `Address these review comments\n\n${block}` }]);
      await waitFor(() => expect(promptInput()).toHaveValue(''));
      expect(chips()).toEqual([]);
    });

    it('works with the keyboard alone, and a held Enter does not send', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), one);
      act(() => line(/^@@/).focus());
      await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
      expect(line('+const next = 2;')).toHaveFocus();
      await user.keyboard('{ArrowUp}{ArrowDown}{Enter>3/}');
      expect(promptInput()).toHaveFocus();
      expect(promptInput()).toHaveValue(EXPLAIN);
      expect(bodiesOf('prompt')).toEqual([]);
    });

    it('does not move the diff under an open comment', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), one);
      act(() => line('+const next = 2;').focus());
      await user.keyboard('c');
      await user.keyboard('typing');
      getDiff = () => Response.json(diffOf(file('src/second.ts')));
      emitStatus('running');
      emitStatus('idle');
      expect(await screen.findByText(/Newer changes appear/)).toBeInTheDocument();
      expect(commentBox()).toHaveValue('typing');
      await user.keyboard('{Enter}');
      expect(fileCard('src/second.ts')).toBeInTheDocument();
      expect(chips()).toEqual(['src/login.ts:11 — typing']);
    });

    it('keeps attachments apart for each Session', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), one, two);
      await user.click(line('+const next = 2;'));
      await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
      expect(focusedName()).toBe('Task 1');
      expect(chips()).toEqual([]);
      expect(promptInput()).toHaveValue('');
      await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
      expect(chips()).toEqual(['src/login.ts:11']);
    });

    it('keeps a permission request on screen', async () => {
      const checkpoint: Checkpoint = { id: 'cp-1', kind: 'permission', title: 'Run a command' };
      await openChanges(diffOf(file('src/login.ts')), { ...one, status: 'waiting', checkpoint });
      expect(screen.getByRole('region', { name: 'Permission request' })).toBeInTheDocument();
      expect(changes()).toBeInTheDocument();
    });

    it('keeps a Plan on screen, and attaches and sends nothing with feedback on it', async () => {
      const user = await openChanges(diffOf(file('src/login.ts')), one);
      await user.click(line('+const next = 2;'));
      const checkpoint: Checkpoint = { id: 'cp-1', kind: 'plan', plan: '# Plan' };
      emit({ type: 'session:status', session: { ...one, status: 'waiting', checkpoint } });
      expect(screen.getByRole('region', { name: 'Plan' })).toBeInTheDocument();

      await user.click(line('-const old = 1;'));
      act(() => line('-const old = 1;').focus());
      await user.keyboard('c{Enter}');
      expect(commentBox()).toBeNull();
      expect(screen.getByRole('button', { name: 'Comment on line 11' })).toBeDisabled();
      expect(chips()).toEqual(['src/login.ts:11']);
      expect(screen.queryByTestId('message-preview')).toBeNull();

      const feedback = screen.getByLabelText('Feedback on the Plan');
      await user.clear(feedback);
      await user.type(feedback, 'smaller{Enter}');
      expect(bodiesOf('checkpoint')).toEqual([{ checkpointId: 'cp-1', decision: 'revise', feedback: 'smaller' }]);
      await waitFor(() => expect(feedback).toHaveValue(''));
      expect(chips()).toEqual(['src/login.ts:11']);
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

    it('says that the user must start the work after a Plan that ended its turn, without a prefilled prompt', async () => {
      const notice = 'The Harness has ended its turn. After you approve, send a prompt to start the work.';
      const user = await renderWith(waitingAt('# Plan'));
      expect(screen.queryByText(notice)).toBeNull();
      expect(approveButton()).not.toHaveAccessibleDescription(notice);

      const checkpoint: Checkpoint = { id: 'cp-2', kind: 'plan', plan: '# Plan', turnEnded: true };
      emit({ type: 'session:status', session: { ...waitingAt('# Plan'), checkpoint } });
      expect(screen.getByText(notice)).toBeInTheDocument();
      expect(approveButton()).toHaveAccessibleDescription(notice);
      expect(feedbackInput()).toHaveValue('');

      await user.click(approveButton());
      emitStatus('idle');
      expect(screen.queryByText(notice)).toBeNull();
      expect(promptInput()).toHaveFocus();
      expect(promptInput()).toHaveValue('');
      expect(fetchStub.mock.calls.filter(([url]) => /\/(prompt|interject)$/.test(url))).toEqual([]);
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
