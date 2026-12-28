use super::*;
use serde::Deserialize;

#[test]
fn receipt_badge_is_viewer_scoped_and_requires_an_authoritative_count() {
    let center = NotificationCenterState::default();
    let ui = NoopUiBridge::default();
    center.replace_conversations(&[
        json!({"id":"one","unread_count":3}),
        json!({"id":"two","unread_count":2}),
        json!({"id":"watch","is_observer":true}),
    ], &ui);
    for (cid, muted, total) in [("one",false,3), ("watch",false,3), ("two",true,1)] {
        let payload = json!({"conversation_id":cid});
        let mut hint = parse_frame_notification_hint(&json!({"notification_hint":{
            "conversation_id":cid, "eligible":false, "replayed":true, "dedupe_key":"receipt:8",
            "is_muted":muted, "mentions_viewer":false, "conversation_unread":1, "target_route":"/chat"
        }})).unwrap();
        let update = receipt_badge_update(&payload, Some(&hint)).unwrap();
        center.upsert_conversation(&update, &ui);
        assert_eq!(center.unread(), total);
        assert!(receipt_badge_update(&json!({"conversation_id":"other"}), Some(&hint)).is_none());
        hint.conversation_unread = None;
        assert!(receipt_badge_update(&payload, Some(&hint)).is_none());
    }
    assert!(receipt_badge_update(&json!({}), None).is_none());
}

#[test]
fn matches_shared_unread_badge_golden_vectors_and_syncs_read_and_mute_frames() {
    #[derive(Deserialize)]
    struct VectorFile {
        cases: Vec<UnreadCase>,
    }
    #[derive(Deserialize)]
    struct UnreadCase {
        id: String,
        conversations: Vec<Value>,
        expected_row_unread: HashMap<String, u64>,
        expected_badge_total: u64,
    }

    let raw = include_str!("../../../../src/IM/shared/unread-badge-test-cases.json");
    let parsed: VectorFile = serde_json::from_str(raw).expect("valid unread vector json");
    let center = NotificationCenterState::default();
    let ui = NoopUiBridge::default();

    for case in parsed.cases {
        for item in &case.conversations {
            let cid = item["id"].as_str().unwrap();
            let row = compute_conversation_row_unread(
                item["unread_count"].as_i64(),
                item["local_unseen"].as_bool().unwrap_or(false),
            );
            assert_eq!(row, case.expected_row_unread[cid], "{}:{}", case.id, cid);
        }
        assert_eq!(
            compute_unread_badge_total(&case.conversations),
            case.expected_badge_total,
            "pure {}",
            case.id
        );
        center.replace_conversations(&case.conversations, &ui);
        assert_eq!(center.unread(), case.expected_badge_total, "center {}", case.id);
        assert_eq!(
            *ui.badge_count.lock().unwrap(),
            case.expected_badge_total,
            "badge {}",
            case.id
        );
    }

    // Verify live `conversation.read` and `conversation.preference_updated` badge sync
    center.replace_conversations(
        &[
            json!({ "id": "c-agent", "unread_count": 4, "is_muted": false }),
            json!({ "id": "c-team", "unread_count": 2, "is_muted": false }),
        ],
        &ui,
    );
    assert_eq!(center.unread(), 6);

    center.upsert_conversation(
        &json!({ "conversation_id": "c-agent", "unread_count": 0, "is_muted": false }),
        &ui,
    );
    assert_eq!(center.unread(), 2);
    assert_eq!(*ui.badge_count.lock().unwrap(), 2);

    center.upsert_conversation(
        &json!({ "conversation_id": "c-team", "unread_count": 2, "is_muted": true }),
        &ui,
    );
    assert_eq!(center.unread(), 0);
    assert_eq!(*ui.badge_count.lock().unwrap(), 0);

    // Verify `message.completed` (e.g. streaming Agent @mention in a group thread) and
    // `permission.request` materialize `conversation_unread` on the Desktop badge unless focused
    let unfocused = WindowAttentionState {
        window_visible: true,
        visible_and_focused: false,
        current_route: "/chat/other".to_string(),
        ..Default::default()
    };
    let completed_hint = parse_frame_notification_hint(&json!({
        "notification_hint": {
            "eligible": true,
            "kind": "mention",
            "dedupe_key": "message:m-stream-men",
            "is_muted": false,
            "mentions_viewer": true,
            "conversation_id": "c-agent",
            "conversation_title": "Agent Thread",
            "conversation_unread": 1,
            "target_route": "/chat/c-agent?thread=root-1"
        }
    }))
    .unwrap();
    apply_hint_conversation_unread(
        &center,
        &ui,
        &unfocused,
        &json!({ "conversation_id": "c-agent" }),
        &completed_hint,
    );
    assert_eq!(center.unread(), 1);
    assert_eq!(*ui.badge_count.lock().unwrap(), 1);

    let focused_same_chat = WindowAttentionState {
        window_visible: true,
        visible_and_focused: true,
        current_route: "/chat/c-agent?thread=root-1".to_string(),
        ..Default::default()
    };
    let perm_hint = parse_frame_notification_hint(&json!({
        "notification_hint": {
            "eligible": true,
            "kind": "chat_permission",
            "dedupe_key": "perm:req-1",
            "is_muted": false,
            "mentions_viewer": false,
            "conversation_id": "c-agent",
            "conversation_unread": 3,
            "target_route": "/chat/c-agent?thread=root-1"
        }
    }))
    .unwrap();
    apply_hint_conversation_unread(
        &center,
        &ui,
        &focused_same_chat,
        &json!({ "conversation_id": "c-agent" }),
        &perm_hint,
    );
    assert_eq!(center.unread(), 1, "focused active chat must not inflate badge");
    apply_hint_conversation_unread(
        &center,
        &ui,
        &unfocused,
        &json!({}),
        &perm_hint,
    );
    assert_eq!(center.unread(), 3);
    assert_eq!(*ui.badge_count.lock().unwrap(), 3);
}

#[tokio::test]
async fn deliver_os_notification_requests_taskbar_attention_only_for_active_session_and_clear_uses_clear_hook() {
    use crate::config::{DesktopCliOptions, DesktopPaths, StoredSessionEntry};
    use crate::host_server::start_host_server_full;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct ClearAndAttentionBridge {
        cleared: Mutex<u64>,
        updated: Mutex<Vec<u64>>,
        latest_routes: Mutex<Vec<Option<String>>>,
        attention_requests: Mutex<Vec<(Option<String>, bool)>>,
    }

    impl DesktopUiBridge for ClearAndAttentionBridge {
        fn window_attention(&self) -> WindowAttentionState {
            WindowAttentionState::default()
        }
        fn update_current_route(&self, _route: &str) -> Option<String> {
            None
        }
        fn update_unread_badge(&self, total_unread: u64) {
            self.updated.lock().unwrap().push(total_unread);
        }
        fn update_unread_target(&self, latest_route: Option<&str>) {
            self.latest_routes
                .lock()
                .unwrap()
                .push(latest_route.map(str::to_string));
        }
        fn clear_unread_badge(&self) {
            *self.cleared.lock().unwrap() += 1;
        }
        fn request_taskbar_attention(&self, target_route: Option<&str>, is_zero_unread_alert: bool) {
            self.attention_requests
                .lock()
                .unwrap()
                .push((target_route.map(str::to_string), is_zero_unread_alert));
        }
        fn activate_route(&self, _target_route: &str) {}
        fn reload_webview(&self, _target_route: Option<&str>) {}
    }

    let center = NotificationCenterState::default();
    let bridge = Arc::new(ClearAndAttentionBridge::default());
    center.replace_conversations(&[json!({ "id": "c1", "unread_count": 2 })], bridge.as_ref());
    assert_eq!(*bridge.updated.lock().unwrap(), vec![2]);
    assert_eq!(
        *bridge.latest_routes.lock().unwrap(),
        vec![Some("/chat/c1".to_string())]
    );
    assert_eq!(*bridge.cleared.lock().unwrap(), 0);

    center.clear_conversations(bridge.as_ref());
    assert_eq!(*bridge.cleared.lock().unwrap(), 1);
    assert_eq!(bridge.latest_routes.lock().unwrap().last(), Some(&None));
    assert_eq!(
        *bridge.updated.lock().unwrap(),
        vec![2],
        "clear_conversations must route through clear_unread_badge instead of update_unread_badge(0)"
    );

    let tmp = tempfile::tempdir().unwrap();
    let paths = DesktopPaths::resolve(&DesktopCliOptions {
        isolated_root: Some(tmp.path().join("iso")),
        ..Default::default()
    })
    .unwrap();
    let host = start_host_server_full(
        paths,
        Some("https://team.example.com"),
        None,
        None,
        None,
        bridge.clone(),
    )
    .await
    .unwrap();

    let session_a = ActiveDaemonSession {
        storage_key: "https://team.example.com".to_string(),
        im_origin: "https://team.example.com".to_string(),
        session: StoredSessionEntry {
            user_id: "u-a".to_string(),
            owner_id: "u-a".to_string(),
            username: "alice".to_string(),
            refresh_token: "rt-a".to_string(),
            cached_user: None,
            updated_at: 1,
        },
    };
    let session_b = ActiveDaemonSession {
        storage_key: "https://team.example.com".to_string(),
        im_origin: "https://team.example.com".to_string(),
        session: StoredSessionEntry {
            user_id: "u-b".to_string(),
            owner_id: "u-b".to_string(),
            username: "bob".to_string(),
            refresh_token: "rt-b".to_string(),
            cached_user: None,
            updated_at: 2,
        },
    };
    let notif = DesktopNotificationRecord {
        kind: "mention".to_string(),
        title: "Crewden".to_string(),
        body: "@alice hi".to_string(),
        target_route: "/chat/c1?thread=root-7".to_string(),
        request_id: None,
    };

    host.state.set_notification_session(Some(session_a.clone()));
    // Muted / zero-unread conversation -> is_zero_unread_alert = true.
    deliver_os_notification(&host.state, &session_a, &notif);
    assert_eq!(
        *bridge.attention_requests.lock().unwrap(),
        vec![(Some("/chat/c1?thread=root-7".to_string()), true)]
    );

    // Once c1 has positive unread, has_unread_for_route strips `?thread=` and reports false for zero-unread alert.
    host.state.notification_center.upsert_conversation(
        &json!({ "conversation_id": "c1", "unread_count": 1, "is_muted": false }),
        bridge.as_ref(),
    );
    deliver_os_notification(&host.state, &session_a, &notif);
    assert_eq!(
        bridge.attention_requests.lock().unwrap().last(),
        Some(&(Some("/chat/c1?thread=root-7".to_string()), false))
    );

    // Stale event from session_a after switching to session_b must not trigger taskbar attention.
    host.state.set_notification_session(Some(session_b.clone()));
    deliver_os_notification(&host.state, &session_a, &notif);
    assert_eq!(bridge.attention_requests.lock().unwrap().len(), 2);

    deliver_os_notification(&host.state, &session_b, &notif);
    assert_eq!(bridge.attention_requests.lock().unwrap().len(), 3);
}

#[test]
fn latest_unread_route_tracks_newest_message_preserves_thread_on_reconnect_and_falls_back_on_read() {
    let center = NotificationCenterState::default();
    let ui = NoopUiBridge::default();

    // Cold-start sync chooses the most recent unread by last_message_at.
    center.replace_conversations(
        &[
            json!({ "id": "c-old", "unread_count": 2, "last_message_at": "2026-12-28T01:00:00Z" }),
            json!({ "id": "c-new", "unread_count": 1, "last_message_at": "2026-12-28T02:00:00Z" }),
            json!({ "id": "c-muted", "unread_count": 5, "is_muted": true, "last_message_at": "2026-12-28T09:00:00Z" }),
        ],
        &ui,
    );
    assert_eq!(
        ui.latest_unread_route.lock().unwrap().as_deref(),
        Some("/chat/c-new")
    );

    // Live thread hint in c-old bumps it to the top and retains ?thread=.
    let unfocused = WindowAttentionState {
        window_visible: true,
        visible_and_focused: false,
        current_route: "/chat/other".to_string(),
        ..Default::default()
    };
    let thread_hint = parse_frame_notification_hint(&json!({
        "notification_hint": {
            "eligible": true,
            "kind": "message",
            "dedupe_key": "message:m-thread",
            "is_muted": false,
            "mentions_viewer": false,
            "conversation_id": "c-old",
            "conversation_unread": 3,
            "thread_root_message_id": "root-42",
            "target_route": "/chat/c-old?thread=root-42"
        }
    }))
    .unwrap();
    apply_hint_conversation_unread(
        &center,
        &ui,
        &unfocused,
        &json!({ "conversation_id": "c-old" }),
        &thread_hint,
    );
    assert_eq!(
        ui.latest_unread_route.lock().unwrap().as_deref(),
        Some("/chat/c-old?thread=root-42")
    );

    // Reconnect replace_conversations preserves in-memory seq and ?thread= route.
    center.replace_conversations(
        &[
            json!({ "id": "c-old", "unread_count": 3, "last_message_at": "2026-12-28T01:00:00Z" }),
            json!({ "id": "c-new", "unread_count": 1, "last_message_at": "2026-12-28T02:00:00Z" }),
        ],
        &ui,
    );
    assert_eq!(
        ui.latest_unread_route.lock().unwrap().as_deref(),
        Some("/chat/c-old?thread=root-42")
    );

    // Reading c-old remotely falls back cleanly to still-unread c-new.
    center.upsert_conversation(
        &json!({ "conversation_id": "c-old", "unread_count": 0, "is_muted": false }),
        &ui,
    );
    assert_eq!(
        ui.latest_unread_route.lock().unwrap().as_deref(),
        Some("/chat/c-new")
    );

    // Legacy on_message_created updates latest route too.
    center.on_message_created("c-legacy", false, Some(1), &ui);
    assert_eq!(
        ui.latest_unread_route.lock().unwrap().as_deref(),
        Some("/chat/c-legacy")
    );

    // Reading remaining chats clears latest route to None.
    center.upsert_conversation(&json!({ "conversation_id": "c-legacy", "unread_count": 0 }), &ui);
    center.upsert_conversation(&json!({ "conversation_id": "c-new", "unread_count": 0 }), &ui);
    assert_eq!(*ui.latest_unread_route.lock().unwrap(), None);
}

#[test]
fn remove_conversation_drops_entry_and_updates_unread_badge() {
    let center = NotificationCenterState::default();
    let ui = NoopUiBridge::default();
    center.replace_conversations(
        &[
            json!({ "id": "c-a", "unread_count": 3, "is_muted": false, "title": "Alice", "last_message_at": "2026-12-28T02:00:00Z" }),
            json!({ "id": "c-b", "unread_count": 2, "is_muted": false, "title": "Bob", "last_message_at": "2026-12-28T01:00:00Z" }),
        ],
        &ui,
    );
    assert_eq!(center.unread(), 5);
    assert_eq!(*ui.badge_count.lock().unwrap(), 5);
    assert_eq!(
        ui.latest_unread_route.lock().unwrap().as_deref(),
        Some("/chat/c-a")
    );

    center.remove_conversation("c-a", &ui);
    assert_eq!(center.unread(), 2);
    assert_eq!(*ui.badge_count.lock().unwrap(), 2);
    assert_eq!(
        ui.latest_unread_route.lock().unwrap().as_deref(),
        Some("/chat/c-b")
    );
    let (muted, titles) = center.snapshot_maps();
    assert!(!muted.contains_key("c-a"));
    assert!(!titles.contains_key("c-a"));
    assert!(titles.contains_key("c-b"));

    center.remove_conversation("missing", &ui);
    assert_eq!(center.unread(), 2);

    center.remove_conversation("c-b", &ui);
    assert_eq!(center.unread(), 0);
    assert_eq!(*ui.badge_count.lock().unwrap(), 0);
    assert_eq!(*ui.latest_unread_route.lock().unwrap(), None);
}
