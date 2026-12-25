//! Owns the Node daemon process. It knows nothing about windows, so its tests need no display.

use std::io::{self, BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use url::Url;

const LISTENING: &str = "Reticle daemon listening on ";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const STDERR_TAIL_BYTES: usize = 4096;

pub struct DaemonHandle {
    child: Child,
    /// The daemon stops when this closes, also when the shell crashes.
    stdin: Option<ChildStdin>,
    url: Url,
    shutdown_timeout: Duration,
}

impl DaemonHandle {
    /// Runs `node <entry>`, and returns when the daemon listens.
    pub fn start(entry: &Path) -> Result<Self, String> {
        let mut node = Command::new("node");
        node.arg(entry);
        Self::launch(node, STARTUP_TIMEOUT, SHUTDOWN_TIMEOUT)
    }

    fn launch(
        mut command: Command,
        startup_timeout: Duration,
        shutdown_timeout: Duration,
    ) -> Result<Self, String> {
        command
            .env("RETICLE_HOST", "127.0.0.1")
            .env("RETICLE_PORT", "0")
            .env("RETICLE_EXIT_ON_STDIN_CLOSE", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Harness processes join this group, so one signal reaches all of them.
        #[cfg(unix)]
        command.process_group(0);

        let mut child = command.spawn().map_err(|err| {
            format!(
                "Could not run {}: {err}",
                command.get_program().to_string_lossy()
            )
        })?;
        let stdin = child.stdin.take();
        let url_line = watch_stdout(child.stdout.take().expect("stdout is piped"));
        let (stderr_tail, stderr_closed) =
            watch_stderr(child.stderr.take().expect("stderr is piped"));

        // From here on, Drop cleans up.
        let mut daemon = Self {
            child,
            stdin,
            url: Url::parse("http://127.0.0.1").expect("a valid URL"),
            shutdown_timeout,
        };
        let problem = match url_line.recv_timeout(startup_timeout) {
            Ok(url) => {
                daemon.url = url;
                return Ok(daemon);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                daemon.shutdown();
                format!("The daemon did not start within {startup_timeout:?}")
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                daemon.shutdown();
                match daemon.child.wait() {
                    Ok(status) => format!("The daemon stopped before it was ready ({status})"),
                    Err(err) => format!("The daemon stopped before it was ready ({err})"),
                }
            }
        };
        // Let the last output arrive, but not forever: a detached process can hold the pipe open.
        let _ = stderr_closed.recv_timeout(Duration::from_secs(1));
        let stderr = String::from_utf8_lossy(&stderr_tail.lock().unwrap())
            .trim()
            .to_owned();
        Err(if stderr.is_empty() {
            problem
        } else {
            format!("{problem}:\n{stderr}")
        })
    }

    pub fn url(&self) -> &Url {
        &self.url
    }

    /// Closes stdin and waits for the daemon to exit. After the timeout, kills its whole process
    /// group. Safe to call more than once.
    pub fn shutdown(&mut self) {
        drop(self.stdin.take());
        let deadline = Instant::now() + self.shutdown_timeout;
        loop {
            // An error means that there is no process left to wait for.
            if !matches!(self.child.try_wait(), Ok(None)) {
                return;
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        // The daemon is not reaped yet, so its id still names its own group.
        #[cfg(unix)]
        unsafe {
            libc::killpg(self.child.id() as libc::pid_t, libc::SIGKILL);
        }
        #[cfg(not(unix))]
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for DaemonHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Sends the URL that the daemon prints. Then keeps reading: a full pipe would block the daemon.
fn watch_stdout(stdout: impl Read + Send + 'static) -> mpsc::Receiver<Url> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        while matches!(reader.read_until(b'\n', &mut line), Ok(1..)) {
            let text = String::from_utf8_lossy(&line);
            if let Some(url) = text
                .strip_prefix(LISTENING)
                .and_then(|url| Url::parse(url.trim()).ok())
            {
                let _ = sender.send(url);
                break;
            }
            line.clear();
        }
        let _ = io::copy(&mut reader, &mut io::sink());
    });
    receiver
}

/// Passes stderr on, and keeps the end of it for an error message. The receiver disconnects at EOF.
fn watch_stderr(
    mut stderr: impl Read + Send + 'static,
) -> (Arc<Mutex<Vec<u8>>>, mpsc::Receiver<()>) {
    let tail = Arc::new(Mutex::new(Vec::new()));
    let shared = Arc::clone(&tail);
    let (closed, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _closed = closed;
        let mut chunk = [0; 4096];
        while let Ok(length @ 1..) = stderr.read(&mut chunk) {
            if !cfg!(test) {
                let _ = io::stderr().write_all(&chunk[..length]);
            }
            let mut tail = shared.lock().unwrap();
            tail.extend_from_slice(&chunk[..length]);
            let excess = tail.len().saturating_sub(STDERR_TAIL_BYTES);
            tail.drain(..excess);
        }
    });
    (tail, receiver)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::net::TcpStream;
    use std::os::unix::process::ExitStatusExt;
    use std::path::PathBuf;
    use std::process::ExitStatus;
    use std::{env, fs, process};

    const LONG: Duration = Duration::from_secs(15);
    const SHORT: Duration = Duration::from_millis(200);

    /// Runs a script in place of the daemon.
    fn launch_script(
        script: &str,
        startup: Duration,
        shutdown: Duration,
    ) -> Result<DaemonHandle, String> {
        let mut sh = Command::new("sh");
        sh.args(["-c", script]);
        DaemonHandle::launch(sh, startup, shutdown)
    }

    fn exit_status(daemon: &mut DaemonHandle) -> ExitStatus {
        daemon
            .child
            .try_wait()
            .unwrap()
            .expect("the daemon is still running")
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = env::temp_dir().join(format!("reticle-desktop-{name}-{}", process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn exits_cleanly_when_stdin_closes() {
        let script = "echo starting; echo 'Reticle daemon listening on http://127.0.0.1:4321'; cat";
        let mut daemon = launch_script(script, LONG, LONG).unwrap();
        assert_eq!(daemon.url().as_str(), "http://127.0.0.1:4321/");
        daemon.shutdown();
        assert!(exit_status(&mut daemon).success());
    }

    #[test]
    fn keeps_reading_output_after_startup() {
        // More than a pipe holds, on both streams.
        let script = "echo 'Reticle daemon listening on http://127.0.0.1:4321'
            head -c 300000 /dev/zero; head -c 300000 /dev/zero | tr '\\0' ' ' >&2; cat";
        let mut daemon = launch_script(script, LONG, LONG).unwrap();
        daemon.shutdown();
        assert!(exit_status(&mut daemon).success());
    }

    #[test]
    fn kills_the_process_group_when_stdin_close_is_ignored() {
        let dir = TempDir::new("group");
        let pid_file = dir.0.join("pid");
        let script = format!(
            "sleep 60 & echo $! > '{}'
            echo 'Reticle daemon listening on http://127.0.0.1:4321'
            while :; do sleep 1; done",
            pid_file.display()
        );
        let mut daemon = launch_script(&script, LONG, SHORT).unwrap();
        let grandchild: libc::pid_t = fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let is_alive = || unsafe { libc::kill(grandchild, 0) } == 0;
        assert!(is_alive());

        daemon.shutdown();
        assert_eq!(exit_status(&mut daemon).signal(), Some(libc::SIGKILL));
        // Its new parent needs a moment to reap it.
        let deadline = Instant::now() + Duration::from_secs(5);
        while is_alive() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(!is_alive());
    }

    #[test]
    fn reports_stderr_when_the_daemon_exits_early() {
        let error = launch_script("echo 'no such module: node:sqlite' >&2; exit 3", LONG, LONG)
            .err()
            .unwrap();
        assert!(error.contains("exit status: 3"), "{error}");
        assert!(error.contains("no such module: node:sqlite"), "{error}");
    }

    #[test]
    fn reports_a_missing_program_and_a_startup_timeout() {
        let missing = DaemonHandle::launch(Command::new("reticle-no-such-program"), LONG, LONG);
        assert!(missing
            .err()
            .unwrap()
            .contains("Could not run reticle-no-such-program"));

        let error = launch_script("echo stuck >&2; while :; do sleep 1; done", SHORT, SHORT)
            .err()
            .unwrap();
        assert!(
            error.contains("did not start within 200ms:\nstuck"),
            "{error}"
        );
    }

    #[test]
    fn runs_the_bundled_daemon() {
        let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../daemon/dist/index.mjs");
        assert!(
            entry.exists(),
            "run `npm run test:desktop`, which builds the daemon first"
        );
        let home = TempDir::new("home");
        let mut node = Command::new("node");
        node.arg(entry).env("HOME", &home.0);
        let mut daemon = DaemonHandle::launch(node, LONG, LONG).unwrap();

        let address = format!("127.0.0.1:{}", daemon.url().port().unwrap());
        let get = |path: &str| {
            let mut stream = TcpStream::connect(&address).unwrap();
            write!(
                stream,
                "GET {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            response
        };
        let health = get("/api/health");
        assert!(health.starts_with("HTTP/1.1 200 "), "{health}");
        assert!(health.contains(r#"{"ok":true}"#), "{health}");
        let page = get("/");
        assert!(page.starts_with("HTTP/1.1 200 "), "{page}");
        assert!(page.contains(r#"<div id="root">"#), "{page}");

        daemon.shutdown();
        assert!(exit_status(&mut daemon).success());
        assert!(home.0.join(".reticle/reticle.db").exists());
    }
}
