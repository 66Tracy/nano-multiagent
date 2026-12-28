use super::*;

pub(super) type BoxedIpcRead = Pin<Box<dyn AsyncRead + Send>>;
pub(super) type BoxedIpcWrite = Pin<Box<dyn AsyncWrite + Send>>;

pub(super) async fn connect_local_bridge_ipc(endpoint: &str) -> Result<(BoxedIpcRead, BoxedIpcWrite), String> {
    #[cfg(unix)]
    {
        let stream = tokio::net::UnixStream::connect(endpoint)
            .await
            .map_err(|e| e.to_string())?;
        let (r, w) = tokio::io::split(stream);
        return Ok((Box::pin(r), Box::pin(w)));
    }
    #[cfg(windows)]
    {
        let mut attempts = 0;
        let client = loop {
            match tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint) {
                Ok(c) => break c,
                Err(e) if e.raw_os_error() == Some(231) && attempts < 20 => {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(e) => return Err(e.to_string()),
            }
        };
        let (r, w) = tokio::io::split(client);
        return Ok((Box::pin(r), Box::pin(w)));
    }
    #[allow(unreachable_code)]
    Err("Unsupported platform".to_string())
}

pub(super) async fn write_local_bridge(writer: &mut BoxedIpcWrite, method: LocalBridgeMethod, mut fields: Value) -> std::io::Result<()> {
    fields["method"] = json!(method.name());
    if !method.valid(&fields) {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid local bridge request"));
    }
    let mut frame = serde_json::to_vec(&fields)?;
    frame.push(b'\n');
    writer.write_all(&frame).await
}

pub(crate) async fn ping_local_bridge_with_timeout(
    endpoint: &str,
    timeout_dur: Duration,
) -> Option<Value> {
    let Ok(Ok((reader, mut writer))) =
        tokio::time::timeout(timeout_dur, connect_local_bridge_ipc(endpoint)).await
    else {
        return None;
    };
    write_local_bridge(&mut writer, LocalBridgeMethod::Ping, json!({"id":"ping"}))
        .await
        .ok()?;
    let mut lines = BufReader::new(reader).lines();
    let line = tokio::time::timeout(timeout_dur, lines.next_line())
        .await
        .ok()?
        .ok()??;
    let parsed: Value = serde_json::from_str(&line).ok()?;
    if parsed["id"] == "ping" && LocalBridgeReply::Ping.valid(&parsed) {
        Some(parsed["result"].clone())
    } else {
        None
    }
}

pub(crate) async fn ping_local_bridge(endpoint: &str) -> Option<Value> {
    ping_local_bridge_with_timeout(endpoint, Duration::from_millis(600)).await
}

pub(super) enum LocalBridgeCallOutcome {
    Ok(Value),
    Error { status: u16, code: String, message: String },
    Timeout,
    Unreachable,
}

pub(super) fn map_local_bridge_error_status(code: &str) -> u16 {
    match code {
        "foreign_owner" => StatusCode::FORBIDDEN.as_u16(),
        "acp_worker_not_found" => StatusCode::NOT_FOUND.as_u16(),
        "node_updating"
        | "node_busy"
        | "cannot_delete_last_enabled_runtime"
        | "acp_worker_in_use_by_main_agent" => StatusCode::CONFLICT.as_u16(),
        "invalid_env_var"
        | "invalid_worker_runtimes"
        | "unregistered_approval_model"
        | "invalid_node_runtime_settings"
        | "invalid_acp_worker"
        | "acp_worker_probe_failed" => StatusCode::UNPROCESSABLE_ENTITY.as_u16(),
        _ => StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
    }
}

pub(super) fn is_bridge_fallback_code(code: &str) -> bool {
    matches!(code, "unknown_method" | "unsupported" | "invalid_params")
}

pub(super) fn resolve_workspace_config_path(
    paths: &DesktopPaths,
    storage_key: &str,
) -> Option<PathBuf> {
    paths.connection_config_path(storage_key).ok()
}

pub(super) fn desktop_active_file_for_config(config_path: &Path) -> Option<PathBuf> {
    Some(config_path.parent()?.join(".desktop-active.json"))
}

#[cfg(windows)]
fn test_windows_scheduled_at_login(paths: &DesktopPaths, config_path: &Path) -> Option<bool> {
    let test_dir = paths.test_autostart_dir.as_ref()?;
    let canonical = fs::canonicalize(config_path).unwrap_or_else(|_| config_path.to_path_buf());
    let normalized = crate::config::strip_windows_verbatim_prefix(&canonical.to_string_lossy());
    let digest = &crate::config::sha256_hex(normalized.as_bytes())[..16];
    let marker = test_dir.join(format!(
        "io.github.mrchen116.nano-multiagent.gateway.{digest}.win-autostart"
    ));
    Some(marker.is_file())
}

pub(super) fn apply_desktop_autostart_flag(
    paths: &DesktopPaths,
    config_path: &Path,
    body: &mut Value,
) {
    if matches!(
        body["ownership"].as_str(),
        Some("managed_online" | "managed_stopped")
    ) {
        let task = body
            .as_object_mut()
            .and_then(|obj| obj.remove("scheduled_at_login"));
        #[cfg(windows)]
        let scheduled_at_login = test_windows_scheduled_at_login(paths, config_path)
            .unwrap_or_else(|| task.as_ref().and_then(Value::as_bool) == Some(true));
        #[cfg(not(windows))]
        let scheduled_at_login = {
            let _ = config_path;
            task.as_ref().and_then(Value::as_bool) == Some(true)
        };
        let enabled = scheduled_at_login
            || (body["autostart"] == true && crate::autostart::get_desktop_login_autostart(paths));
        body["autostart"] = json!(enabled);
    }
}

async fn connect_bridge_for_rpc(
    endpoint: &str,
    deadline: tokio::time::Instant,
) -> Result<(BoxedIpcRead, BoxedIpcWrite), LocalBridgeCallOutcome> {
    match tokio::time::timeout_at(deadline, connect_local_bridge_ipc(endpoint)).await {
        Ok(Ok(streams)) => Ok(streams),
        Ok(Err(_)) => Err(LocalBridgeCallOutcome::Unreachable),
        Err(_) => Err(LocalBridgeCallOutcome::Timeout),
    }
}

async fn read_local_bridge_rpc_reply(
    reader: BoxedIpcRead,
    expected_id: &str,
    expected_reply: LocalBridgeReply,
    deadline: tokio::time::Instant,
) -> LocalBridgeCallOutcome {
    let mut lines = BufReader::new(reader).lines();
    let line = match tokio::time::timeout_at(deadline, lines.next_line()).await {
        Ok(Ok(Some(line))) => line,
        Ok(Ok(None)) | Ok(Err(_)) => return LocalBridgeCallOutcome::Unreachable,
        Err(_) => return LocalBridgeCallOutcome::Timeout,
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&line) else {
        return LocalBridgeCallOutcome::Unreachable;
    };
    if parsed["id"].as_str() != Some(expected_id) {
        return LocalBridgeCallOutcome::Unreachable;
    }
    if expected_reply.valid(&parsed) {
        return LocalBridgeCallOutcome::Ok(parsed["result"].clone());
    }
    if LocalBridgeReply::Failure.valid(&parsed) {
        let code = parsed["code"]
            .as_str()
            .unwrap_or("local_bridge_error")
            .to_string();
        let message = parsed["message"]
            .as_str()
            .unwrap_or("Local node operation failed")
            .to_string();
        return LocalBridgeCallOutcome::Error {
            status: map_local_bridge_error_status(&code),
            code,
            message,
        };
    }
    LocalBridgeCallOutcome::Unreachable
}

pub(super) async fn inspect_local_bridge(
    endpoint: &str,
    owner_id: &str,
    log_query: Option<&str>,
    inspect_options: crate::local_node::LocalInspectOptions,
    timeout_dur: Duration,
) -> LocalBridgeCallOutcome {
    let deadline = tokio::time::Instant::now() + timeout_dur;
    let (reader, mut writer) = match connect_bridge_for_rpc(endpoint, deadline).await {
        Ok(streams) => streams,
        Err(outcome) => return outcome,
    };
    let mut fields = json!({ "id": "inspect", "ownerId": owner_id });
    if let Some(q) = log_query.filter(|s| !s.trim().is_empty()) {
        fields["logQuery"] = json!(q);
    }
    if let Some(v) = inspect_options.include_logs {
        fields["includeLogs"] = json!(v);
    }
    if let Some(v) = inspect_options.include_browser {
        fields["includeBrowser"] = json!(v);
    }
    if let Some(v) = inspect_options.probe_chrome {
        fields["probeChrome"] = json!(v);
    }
    if let Some(v) = inspect_options.include_workers {
        fields["includeWorkers"] = json!(v);
    }
    match tokio::time::timeout_at(deadline, write_local_bridge(&mut writer, LocalBridgeMethod::Inspect, fields)).await {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return LocalBridgeCallOutcome::Unreachable,
        Err(_) => return LocalBridgeCallOutcome::Timeout,
    }
    read_local_bridge_rpc_reply(reader, "inspect", LocalBridgeReply::Inspect, deadline).await
}

pub(super) async fn update_runtime_settings_local_bridge(
    endpoint: &str,
    owner_id: &str,
    worker_runtimes: Value,
    tool_approval_model: Value,
    environment: Value,
    timeout_dur: Duration,
) -> LocalBridgeCallOutcome {
    let deadline = tokio::time::Instant::now() + timeout_dur;
    let (reader, mut writer) = match connect_bridge_for_rpc(endpoint, deadline).await {
        Ok(streams) => streams,
        Err(outcome) => return outcome,
    };
    let fields = json!({
        "id": "update-runtime-settings",
        "ownerId": owner_id,
        "worker_runtimes": worker_runtimes,
        "tool_approval_model": tool_approval_model,
        "environment": environment,
    });
    match tokio::time::timeout_at(
        deadline,
        write_local_bridge(&mut writer, LocalBridgeMethod::UpdateRuntimeSettings, fields),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return LocalBridgeCallOutcome::Unreachable,
        Err(_) => return LocalBridgeCallOutcome::Timeout,
    }
    read_local_bridge_rpc_reply(
        reader,
        "update-runtime-settings",
        LocalBridgeReply::UpdateRuntimeSettings,
        deadline,
    )
    .await
}

pub(super) async fn refresh_workers_local_bridge(
    endpoint: &str,
    owner_id: &str,
    timeout_dur: Duration,
) -> LocalBridgeCallOutcome {
    let deadline = tokio::time::Instant::now() + timeout_dur;
    let (reader, mut writer) = match connect_bridge_for_rpc(endpoint, deadline).await {
        Ok(streams) => streams,
        Err(outcome) => return outcome,
    };
    let fields = json!({ "id": "refresh-workers", "ownerId": owner_id });
    match tokio::time::timeout_at(
        deadline,
        write_local_bridge(&mut writer, LocalBridgeMethod::RefreshWorkers, fields),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return LocalBridgeCallOutcome::Unreachable,
        Err(_) => return LocalBridgeCallOutcome::Timeout,
    }
    read_local_bridge_rpc_reply(
        reader,
        "refresh-workers",
        LocalBridgeReply::RefreshWorkers,
        deadline,
    )
    .await
}

pub(super) async fn probe_acp_worker_local_bridge(
    endpoint: &str,
    owner_id: &str,
    body: &Value,
    timeout_dur: Duration,
) -> LocalBridgeCallOutcome {
    let deadline = tokio::time::Instant::now() + timeout_dur;
    let (reader, mut writer) = match connect_bridge_for_rpc(endpoint, deadline).await {
        Ok(streams) => streams,
        Err(outcome) => return outcome,
    };
    let mut fields = body.clone();
    if let Some(obj) = fields.as_object_mut() {
        obj.insert("id".to_string(), json!("probe-acp-worker"));
        obj.insert("ownerId".to_string(), json!(owner_id));
    }
    match tokio::time::timeout_at(
        deadline,
        write_local_bridge(&mut writer, LocalBridgeMethod::ProbeAcpWorker, fields),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return LocalBridgeCallOutcome::Unreachable,
        Err(_) => return LocalBridgeCallOutcome::Timeout,
    }
    read_local_bridge_rpc_reply(
        reader,
        "probe-acp-worker",
        LocalBridgeReply::ProbeAcpWorker,
        deadline,
    )
    .await
}

pub(super) async fn upsert_acp_worker_local_bridge(
    endpoint: &str,
    owner_id: &str,
    body: &Value,
    timeout_dur: Duration,
) -> LocalBridgeCallOutcome {
    let deadline = tokio::time::Instant::now() + timeout_dur;
    let (reader, mut writer) = match connect_bridge_for_rpc(endpoint, deadline).await {
        Ok(streams) => streams,
        Err(outcome) => return outcome,
    };
    let mut fields = body.clone();
    if let Some(obj) = fields.as_object_mut() {
        obj.insert("id".to_string(), json!("upsert-acp-worker"));
        obj.insert("ownerId".to_string(), json!(owner_id));
    }
    match tokio::time::timeout_at(
        deadline,
        write_local_bridge(&mut writer, LocalBridgeMethod::UpsertAcpWorker, fields),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return LocalBridgeCallOutcome::Unreachable,
        Err(_) => return LocalBridgeCallOutcome::Timeout,
    }
    read_local_bridge_rpc_reply(
        reader,
        "upsert-acp-worker",
        LocalBridgeReply::UpsertAcpWorker,
        deadline,
    )
    .await
}

pub(super) async fn delete_acp_worker_local_bridge(
    endpoint: &str,
    owner_id: &str,
    body: &Value,
    timeout_dur: Duration,
) -> LocalBridgeCallOutcome {
    let deadline = tokio::time::Instant::now() + timeout_dur;
    let (reader, mut writer) = match connect_bridge_for_rpc(endpoint, deadline).await {
        Ok(streams) => streams,
        Err(outcome) => return outcome,
    };
    let mut fields = body.clone();
    if let Some(obj) = fields.as_object_mut() {
        obj.insert("id".to_string(), json!("delete-acp-worker"));
        obj.insert("ownerId".to_string(), json!(owner_id));
    }
    match tokio::time::timeout_at(
        deadline,
        write_local_bridge(&mut writer, LocalBridgeMethod::DeleteAcpWorker, fields),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return LocalBridgeCallOutcome::Unreachable,
        Err(_) => return LocalBridgeCallOutcome::Timeout,
    }
    read_local_bridge_rpc_reply(
        reader,
        "delete-acp-worker",
        LocalBridgeReply::DeleteAcpWorker,
        deadline,
    )
    .await
}
