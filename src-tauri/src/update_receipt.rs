use std::{
    fs,
    io::{self, Write},
    path::Path,
    time::{Duration, SystemTime},
};

use serde_json::{json, Value};

const NAME: &str = "update-pending.json";
const MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

pub fn write(profile: &Path, source: &str, target: &str) -> io::Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(profile)?;
    serde_json::to_writer(&mut temporary, &json!({"source":source,"target":target}))?;
    temporary.flush()?;
    temporary.as_file().sync_all()?;
    temporary
        .persist(profile.join(NAME))
        .map_err(|error| error.error)?;
    Ok(())
}

pub fn confirm(profile: &Path, running: &str) -> bool {
    let path = profile.join(NAME);
    let Ok(stat) = fs::symlink_metadata(&path) else {
        return false;
    };
    if !stat.is_file() || stat.len() > 1024 {
        return false;
    }
    if stat
        .modified()
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age > MAX_AGE)
    {
        let _ = fs::remove_file(path);
        return false;
    }
    let receipt = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    if receipt.is_some_and(|entry| entry["target"] == running && entry["source"] != running) {
        return fs::remove_file(path).is_ok();
    }
    false
}

pub fn clear(profile: &Path) {
    let _ = fs::remove_file(profile.join(NAME));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_expected_new_binary_confirms_installation_once() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "1.3.7", "1.3.8-beta.12").unwrap();
        assert!(!confirm(dir.path(), "1.3.7"));
        assert!(!confirm(dir.path(), "1.3.8-beta.11"));
        assert!(confirm(dir.path(), "1.3.8-beta.12"));
        assert!(!confirm(dir.path(), "1.3.8-beta.12"));
        write(dir.path(), "1.3.7", "1.3.8-beta.12").unwrap();
        clear(dir.path());
        assert!(!confirm(dir.path(), "1.3.8-beta.12"));
    }
}
