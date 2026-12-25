#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;

use daemon::DaemonHandle;
use std::{process::Command, thread};
use tauri::webview::{NewWindowResponse, WebviewWindowBuilder};
use tauri::{path::BaseDirectory, Manager, RunEvent, WebviewUrl, WebviewWindow};
use url::Url;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let app = tauri::Builder::default().build(tauri::generate_context!())?;
    let entry = app
        .path()
        .resolve("daemon/dist/index.mjs", BaseDirectory::Resource)?;
    let mut daemon = DaemonHandle::start(&entry);

    let page = match &daemon {
        Ok(daemon) => daemon.url().clone(),
        Err(error) => error_page(error)?,
    };
    // The error page has no links, so it needs no lock.
    let origin = daemon.as_ref().ok().map(|daemon| daemon.url().origin());
    let window = WebviewWindowBuilder::new(&app, "main", WebviewUrl::External(page))
        .title("Reticle")
        .inner_size(1280.0, 800.0)
        .on_navigation(move |url| origin.as_ref().is_none_or(|origin| url.origin() == *origin))
        .on_new_window(|url, _| {
            open_in_browser(url);
            NewWindowResponse::Deny
        })
        .build()?;
    #[cfg(target_os = "linux")]
    ask_page_before_close(&window)?;

    app.run(move |_, event| {
        // Tauri ends the process after this event, without running Drop.
        if let (RunEvent::Exit, Ok(daemon)) = (event, &mut daemon) {
            daemon.shutdown();
        }
    });
    Ok(())
}

/// Tauri closes a window without `beforeunload`, which guards a running Session. WebKit runs it in
/// `try_close`. When the page or the user agrees, wry destroys the webview but keeps the window.
#[cfg(target_os = "linux")]
fn ask_page_before_close(window: &WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::WidgetExt;
    use webkit2gtk::WebViewExt;

    let closing = window.clone();
    window.with_webview(move |webview| {
        webview.inner().connect_destroy(move |_| {
            let _ = closing.destroy();
        });
    })?;
    let asking = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if asking
                .with_webview(|webview| webview.inner().try_close())
                .is_ok()
            {
                api.prevent_close();
            }
        }
    });
    Ok(())
}

/// Opens web links only: a Plan comes from a Harness, and can link to `file:` or `javascript:`.
fn open_in_browser(url: Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    // On a thread, because someone must wait for the process.
    thread::spawn(move || Command::new(opener).arg(url.as_str()).status());
}

fn error_page(error: &str) -> Result<Url, url::ParseError> {
    let error = error.replace('&', "&amp;").replace('<', "&lt;");
    let html = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Reticle</title>
        <style>body {{ max-width: 44rem; margin: 3rem auto; padding: 0 1rem; font: 15px/1.5 system-ui, sans-serif }}
        pre {{ padding: 1rem; background: #f6f6f7; white-space: pre-wrap; overflow-wrap: anywhere }}</style>
        <h1>Reticle could not start</h1>
        <pre>{error}</pre>
        <p>Likely causes:</p>
        <ul><li>Node.js 24 or later is not installed, or is not on the PATH of desktop apps.</li>
        <li>Another Reticle daemon already uses ~/.reticle. Stop it first.</li></ul>
        <p>Fix the problem, then open Reticle again.</p></html>"
    );
    // `byte_serialize` encodes a space as `+`, which a data URL does not decode.
    let data: String = url::form_urlencoded::byte_serialize(html.as_bytes()).collect();
    Url::parse(&format!(
        "data:text/html;charset=utf-8,{}",
        data.replace('+', "%20")
    ))
}
