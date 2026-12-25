import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { DaemonClient, DaemonEvent, SessionInfo } from './daemon-client';

export interface AppProps {
  client: DaemonClient;
}

export function App({ client }: AppProps) {
  const [session, setSession] = useState<SessionInfo | null>(null);
  // Events can arrive before React re-renders, so they are matched against this ref.
  const sessionRef = useRef<SessionInfo | null>(null);
  const [output, setOutput] = useState('');
  const [promptText, setPromptText] = useState('');
  const [error, setError] = useState<string | null>(null);

  function showSession(next: SessionInfo) {
    const current = sessionRef.current;
    if (current && current.id !== next.id) {
      // An older Session must not replace the newest one.
      if (next.createdAt < current.createdAt) return;
      setOutput('');
    }
    sessionRef.current = next;
    setSession(next);
  }

  useEffect(() => {
    let active = true;
    client
      .listSessions()
      .then((sessions) => {
        const newest = sessions.at(-1);
        // A status event that arrived first is fresher than this list.
        if (active && newest && !sessionRef.current) showSession(newest);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load sessions');
      });

    const unsubscribe = client.subscribe((event: DaemonEvent) => {
      if (event.type === 'session:status') {
        showSession(event.session);
      } else if (event.sessionId !== sessionRef.current?.id) {
        return;
      } else if (event.type === 'session:chunk') {
        setOutput((prev) => prev + event.text);
      } else {
        setError(event.message);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [client]);

  async function handleStartSession() {
    setError(null);
    setOutput('');
    try {
      showSession(await client.createSession({}));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start session');
    }
  }

  const canSend = session?.status === 'idle' && promptText.trim() !== '';

  async function handleSubmitPrompt(e: FormEvent) {
    e.preventDefault();
    if (!session || !canSend) return;
    setError(null);
    try {
      await client.sendPrompt(session.id, promptText);
      // Keep anything typed while the request was in flight.
      setPromptText((current) => (current === promptText ? '' : current));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send prompt');
    }
  }

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 720, margin: '2rem auto', padding: '0 1rem' }}>
      <h1>Reticle</h1>
      {(!session || session.status === 'errored') && (
        <button type="button" onClick={handleStartSession}>
          Start Session
        </button>
      )}
      {session && (
        <section>
          <p>
            Session <strong>{session.id}</strong> ({session.harness}) — Status:{' '}
            <span data-testid="session-status">{session.status}</span>
          </p>
          <form onSubmit={handleSubmitPrompt} style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
            <input
              aria-label="Prompt"
              placeholder="Send a prompt..."
              value={promptText}
              onChange={(e) => setPromptText(e.target.value)}
              style={{ flex: 1 }}
            />
            <button type="submit" disabled={!canSend}>
              Send
            </button>
          </form>
          <pre data-testid="session-output" style={{ background: '#111', color: '#eee', padding: '1rem', minHeight: 120 }}>
            {output}
          </pre>
        </section>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
