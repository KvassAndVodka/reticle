import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { createBrowserDaemonClient, type DaemonEvent, type SessionInfo } from './daemon-client';

const session: SessionInfo = {
  id: 'sess-1',
  harness: 'fake',
  cwd: '/tmp/repo',
  status: 'idle',
  acpSessionId: 'fake-session-1',
  createdAt: '2026-12-22T00:00:00.000Z',
};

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

const emitStatus = (status: SessionInfo['status'], base = session) =>
  emit({ type: 'session:status', session: { ...base, status } });

describe('Reticle App against a stubbed HTTP + WebSocket daemon', () => {
  let existing: SessionInfo[];
  let promptStatus: number;
  const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions' && init?.method === 'POST') return Response.json({ session }, { status: 201 });
    if (url === '/api/sessions') return Response.json({ sessions: existing });
    if (url.endsWith('/prompt')) return Response.json({}, { status: promptStatus });
    return Response.json({}, { status: 404 });
  });

  beforeEach(() => {
    existing = [];
    promptStatus = 202;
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
  const startButton = () => screen.queryByRole('button', { name: 'Start Session' });

  it('starts a Session, sends a prompt, and renders running -> streamed output -> idle', async () => {
    const user = userEvent.setup();
    render(<App client={createBrowserDaemonClient()} />);
    expect(StubWebSocket.latest.url).toBe(`ws://${window.location.host}/ws`);

    await user.click(startButton()!);
    expect(await screen.findByTestId('session-status')).toHaveTextContent('idle');
    expect(startButton()).toBeNull();
    expect(sendButton()).toBeDisabled();

    await user.type(promptInput(), 'hello ui');
    await user.click(sendButton());
    expect(fetchStub).toHaveBeenLastCalledWith(
      '/api/sessions/sess-1/prompt',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ text: 'hello ui' }) }),
    );
    expect(promptInput()).toHaveValue('');

    emitStatus('running');
    expect(status()).toHaveTextContent('running');
    await user.type(promptInput(), 'next');
    expect(sendButton()).toBeDisabled();

    emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'Echo: ' });
    expect(output()).toHaveTextContent('Echo:');
    emit({ type: 'session:chunk', sessionId: 'sess-1', text: 'hello ui' });
    expect(output()).toHaveTextContent('Echo: hello ui');

    emitStatus('idle');
    expect(status()).toHaveTextContent('idle');
    expect(sendButton()).toBeEnabled();
  });

  it('shows the daemon error message when a Session fails to start', async () => {
    const user = userEvent.setup();
    render(<App client={createBrowserDaemonClient()} />);
    await screen.findByRole('button', { name: 'Start Session' });

    fetchStub.mockResolvedValueOnce(
      Response.json({ error: 'Harness failed to start' }, { status: 502 }),
    );
    await user.click(startButton()!);

    expect(await screen.findByRole('alert')).toHaveTextContent('Harness failed to start');
  });

  it('keeps the prompt text when the daemon rejects it', async () => {
    existing = [session];
    promptStatus = 409;
    const user = userEvent.setup();
    render(<App client={createBrowserDaemonClient()} />);

    await user.type(await screen.findByLabelText('Prompt'), 'do not lose me');
    await user.click(sendButton());

    expect(await screen.findByRole('alert')).toHaveTextContent('409');
    expect(promptInput()).toHaveValue('do not lose me');
  });

  it('shows the newest Session and ignores events from other Sessions', async () => {
    const older = { ...session, id: 'sess-0', createdAt: '2026-12-21T00:00:00.000Z' };
    existing = [older, session];
    render(<App client={createBrowserDaemonClient()} />);
    expect(await screen.findByText('sess-1')).toBeInTheDocument();

    emit({ type: 'session:chunk', sessionId: 'sess-0', text: 'other output' });
    emit({ type: 'session:error', sessionId: 'sess-0', message: 'other error' });
    emitStatus('errored', older);

    expect(output()).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(status()).toHaveTextContent('idle');
  });

  it('offers a new Session after the current one errors', async () => {
    existing = [session];
    render(<App client={createBrowserDaemonClient()} />);
    await screen.findByTestId('session-status');
    expect(startButton()).toBeNull();

    emitStatus('errored');
    emit({ type: 'session:error', sessionId: 'sess-1', message: 'Harness exited with code 3' });

    expect(startButton()).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Harness exited with code 3');
  });
});
