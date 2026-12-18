use gitnova_core::Application;
use gitnova_ipc::AppError;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::sync::{mpsc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;

// One active checkout per desktop window. Dropping the watcher disconnects
// the bounded event queue and releases its delivery thread.
static ACTIVE: Mutex<Option<RecommendedWatcher>> = Mutex::new(None);

pub fn replace(
    app: &Application,
    membership: Option<String>,
    events: Channel<bool>,
) -> Result<(), AppError> {
    let mut active = ACTIVE
        .lock()
        .map_err(|_| AppError::new("watch", "Watcher unavailable"))?;
    *active = None;
    let Some(id) = membership else { return Ok(()) };
    let root = app.path(&id)?.canonicalize()?;
    let catalog = app.catalog()?;
    let member = catalog
        .workspaces
        .iter()
        .flat_map(|w| &w.memberships)
        .find(|m| m.id == id)
        .ok_or_else(|| AppError::new("membership", "Unknown repository"))?;
    let common = catalog
        .repositories
        .iter()
        .find(|r| r.id == member.repository_id)
        .ok_or_else(|| AppError::new("repository", "Unknown repository"))?
        .common_dir
        .to_path()?
        .canonicalize()?;
    let (tx, rx) = mpsc::sync_channel(1);
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
        if matches!(&event, Ok(event) if matches!(event.kind,EventKind::Access(_))) {
            return;
        }
        let _ = tx.try_send(event.is_ok());
    })
    .map_err(watch_error)?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(watch_error)?;
    if !common.starts_with(&root) {
        watcher
            .watch(&common, RecursiveMode::Recursive)
            .map_err(watch_error)?;
    }
    std::thread::Builder::new()
        .name("repository-events".into())
        .spawn(move || {
            while let Ok(ok) = rx.recv() {
                // Coalesce bursts without indefinitely postponing a busy checkout.
                std::thread::sleep(Duration::from_millis(300));
                let healthy = ok && rx.try_recv().unwrap_or(true);
                if events.send(healthy).is_err() || !healthy {
                    break;
                }
            }
        })?;
    *active = Some(watcher);
    Ok(())
}

fn watch_error(error: notify::Error) -> AppError {
    AppError::new("watch", error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delivers_checkout_events_and_stops() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("test");
        std::fs::create_dir(&root).unwrap();
        assert!(std::process::Command::new("git")
            .arg("init")
            .arg(&root)
            .status()
            .unwrap()
            .success());
        let app = Application::new(tmp.path().join("catalog.json")).unwrap();
        let id = app.add_repository(&root).unwrap().workspaces[0]
            .selected_id
            .clone()
            .unwrap();
        let (tx, rx) = mpsc::channel();
        let events = Channel::new(move |_| {
            tx.send(()).unwrap();
            Ok(())
        });
        replace(&app, Some(id), events).unwrap();
        std::fs::write(root.join("file"), "updated").unwrap();
        rx.recv_timeout(Duration::from_secs(8)).unwrap();
        replace(&app, None, Channel::new(|_| Ok(()))).unwrap();
        assert!(ACTIVE.lock().unwrap().is_none());
    }
}
