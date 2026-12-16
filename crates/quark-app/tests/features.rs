use quark_app::{agent::AgentModule, settings::FeatureSettings};
use quark_core::{diagnostics::Surface, features::Feature, Core};
use quark_transfer::TransferManager;
use serde_json::{json, Value};

#[tokio::test]
async fn fresh_profile_has_no_optional_runtime_and_switches_presets() {
    let profile = tempfile::tempdir().unwrap();
    let core = Core::open(profile.path()).unwrap();
    let transfers = TransferManager::open(core.clone()).unwrap();
    let agent = AgentModule::new(core.clone(), transfers.clone());
    let features = FeatureSettings::new(core.clone(), agent.clone(), Surface::Desktop);

    agent.restore().await.unwrap();
    assert!(Feature::ALL
        .iter()
        .all(|feature| !core.feature_enabled(*feature)));
    assert_eq!(core.settings()["featurePreset"], "minimal");
    assert_eq!(core.settings()["featuresConfigured"], false);
    assert!(!profile.path().join("agent").exists());
    assert_eq!(
        agent
            .call("chat.status", Value::Null, None)
            .await
            .unwrap_err()
            .code,
        "FEATURE_DISABLED"
    );
    assert_eq!(
        core.call("share.parse", json!({"text":"https://pan.quark.cn/s/abcd"}))
            .await
            .unwrap_err()
            .code,
        "FEATURE_DISABLED"
    );
    assert_eq!(
        core.call("archive.preview", json!({"fid":"example"}))
            .await
            .unwrap_err()
            .code,
        "FEATURE_DISABLED"
    );

    let standard = features
        .apply("features.applyPreset", json!({"mode":"standard"}))
        .await
        .unwrap();
    assert_eq!(standard["featuresConfigured"], true);
    assert!(Feature::Share.enabled(&standard));
    assert!(Feature::Archive.enabled(&standard));
    assert!(!Feature::Clipboard.enabled(&standard));
    assert!(!profile.path().join("agent").exists());
    features
        .apply("settings.set", json!({"clipboardShareDetect":true}))
        .await
        .unwrap();
    let disabled = features
        .apply("settings.set", json!({"shareLinksEnabled":false}))
        .await
        .unwrap();
    assert_eq!(disabled["featurePreset"], "custom");
    assert_eq!(disabled["clipboardShareDetect"], true);
    assert!(!Feature::Clipboard.enabled(&disabled));
    let enabled = features
        .apply("settings.set", json!({"shareLinksEnabled":true}))
        .await
        .unwrap();
    assert!(Feature::Clipboard.enabled(&enabled));
    let changed=features.apply("settings.set",json!({"downloadConcurrency":9,"featurePreset":"minimal","featureRevision":999})).await.unwrap();
    assert_eq!(changed["featurePreset"],"custom");
    assert_eq!(changed["featureRevision"],enabled["featureRevision"].as_u64().unwrap()+1);
    let reopened = Core::open(profile.path()).unwrap();
    assert_eq!(reopened.settings(), core.settings());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ai_stops_connections_and_rolls_back_failed_restart() {
    use tokio::io::AsyncReadExt;

    let profile = tempfile::Builder::new()
        .prefix("qdl-")
        .tempdir_in("/tmp")
        .unwrap();
    let core = Core::open(profile.path()).unwrap();
    let transfers = TransferManager::open(core.clone()).unwrap();
    let agent = AgentModule::new(core.clone(), transfers);
    let features = FeatureSettings::new(core.clone(), agent.clone(), Surface::Desktop);
    let enable = || features.apply("settings.set", json!({"aiBetaEnabled":true}));
    let disable = || features.apply("settings.set", json!({"aiBetaEnabled":false}));

    enable().await.unwrap();
    assert!(!profile.path().join("agent").exists());
    let status = agent.call("agent.enable", json!({}), None).await.unwrap();
    let endpoint = std::path::PathBuf::from(status["endpoint"].as_str().unwrap());
    assert!(endpoint.exists());
    let mut connection = tokio::net::UnixStream::connect(&endpoint).await.unwrap();
    disable().await.unwrap();
    assert!(!endpoint.exists());
    assert!(!profile.path().join("agent/bridge.json").exists());
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(1), connection.read_u8())
            .await
            .unwrap()
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::UnexpectedEof
    );

    std::fs::write(&endpoint, b"occupied").unwrap();
    let mut before = core.settings();
    assert!(enable().await.is_err());
    assert!(core.feature_revision() > before["featureRevision"].as_u64().unwrap());
    before["featureRevision"]=json!(core.feature_revision());
    assert_eq!(core.settings(), before);
    assert_eq!(std::fs::read(&endpoint).unwrap(), b"occupied");
    assert!(!profile.path().join("agent/bridge.json").exists());
    std::fs::remove_file(&endpoint).unwrap();

    let settings_file = profile.path().join("session.bin");
    let backup = profile.path().join("session.saved");
    std::fs::rename(&settings_file, &backup).unwrap();
    std::fs::create_dir(&settings_file).unwrap();
    assert!(enable().await.is_err());
    assert!(!endpoint.exists());
    assert!(!profile.path().join("agent/bridge.json").exists());
    std::fs::remove_dir(&settings_file).unwrap();
    std::fs::rename(&backup, &settings_file).unwrap();
    assert_eq!(core.settings(), before);

    for _ in 0..10 {
        let (a, b, c) = tokio::join!(enable(), disable(), enable());
        a.unwrap();
        b.unwrap();
        c.unwrap();
        assert_eq!(endpoint.exists(), core.feature_enabled(Feature::Ai));
    }
    disable().await.unwrap();
    assert!(tokio::net::UnixStream::connect(&endpoint).await.is_err());
    enable().await.unwrap();
    assert_eq!(
        agent.call("agent.status", Value::Null, None).await.unwrap()["running"],
        true
    );
    agent.stop().await;
    assert!(!endpoint.exists());
}
