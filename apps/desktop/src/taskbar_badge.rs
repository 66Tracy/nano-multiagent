//! Cross-platform window unread, taskbar attention, and Windows tray unread-dot dispatcher.
//!
//! macOS uses Tauri's native Dock `set_badge_count` and monochrome menu-bar template icon,
//! while Windows 10/11 uses Win32 `FlashWindowEx` (`FLASHW_TRAY` / `FLASHW_STOP`) to highlight
//! the taskbar button and composites a clean, digit-free red unread dot onto the colorful
//! system tray icon.

/// Desired Windows taskbar attention transition for the main desktop window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowsTaskbarAttentionAction {
    /// Leave the taskbar button state unchanged.
    Noop,
    /// Highlight the taskbar button via Win32 `FLASHW_TRAY`.
    Highlight,
    /// Clear any active taskbar highlight via Win32 `FLASHW_STOP`.
    Clear,
}

/// Pure state machine tracking unread transitions, Windows taskbar highlight, and tray unread dot.
///
/// Kept unconditionally compiled across all platforms so unit tests validate every
/// transition on macOS, Linux, and Windows alike.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WindowsTaskbarAttentionTracker {
    /// Last observed unread total for the active session (`None` until first sync establishes baseline).
    last_unread: Option<u64>,
    highlighted: bool,
    /// Active when a background/tray-only zero-unread alert (muted `@mention`, pending approval,
    /// or join request) arrived while `last_unread` is 0; keeps the tray dot visible until focus or session clear.
    zero_unread_alert: bool,
}

impl WindowsTaskbarAttentionTracker {
    /// Advance unread tracking and return the taskbar attention action for Windows.
    ///
    /// - The first update after cold start or session switch (`last_unread == None`) only
    ///   establishes the session baseline so historical unreads do not falsely flash.
    /// - Clearing on `total_unread == 0` requires a real positive-to-zero transition so
    ///   zero-unread notifications (e.g. muted `@mention`, pending approval) are not
    ///   extinguished by subsequent unrelated `0 -> 0` conversation updates.
    pub fn on_unread_updated(
        &mut self,
        total_unread: u64,
        has_taskbar_button: bool,
        is_focused: bool,
    ) -> WindowsTaskbarAttentionAction {
        let prev = self.last_unread;
        self.last_unread = Some(total_unread);
        if total_unread > 0 {
            self.zero_unread_alert = false;
        }

        let Some(prev_unread) = prev else {
            return WindowsTaskbarAttentionAction::Noop;
        };

        if total_unread == 0 {
            if prev_unread > 0 {
                self.zero_unread_alert = false;
                if self.highlighted {
                    self.highlighted = false;
                    return if has_taskbar_button {
                        WindowsTaskbarAttentionAction::Clear
                    } else {
                        WindowsTaskbarAttentionAction::Noop
                    };
                }
            }
            return WindowsTaskbarAttentionAction::Noop;
        }

        if total_unread > prev_unread && has_taskbar_button && !is_focused && !self.highlighted {
            self.highlighted = true;
            return WindowsTaskbarAttentionAction::Highlight;
        }

        WindowsTaskbarAttentionAction::Noop
    }

    /// Trigger Windows taskbar highlight (and tray red dot for zero-unread alerts) when an
    /// eligible background OS notification arrives.
    ///
    /// Covers events that do not increment total unread (muted `@mention`, pending tool
    /// permission approval, admin join request) even when the main window is hidden to the
    /// system tray or running in `--background` without a window yet.
    pub fn on_eligible_notification(
        &mut self,
        has_taskbar_button: bool,
        is_focused: bool,
    ) -> WindowsTaskbarAttentionAction {
        if !is_focused && self.last_unread.unwrap_or(0) == 0 {
            self.zero_unread_alert = true;
        }
        if has_taskbar_button && !is_focused && !self.highlighted {
            self.highlighted = true;
            return WindowsTaskbarAttentionAction::Highlight;
        }
        WindowsTaskbarAttentionAction::Noop
    }

    /// Clear highlight and zero-unread tray alert state when the main window gains focus or is activated.
    pub fn on_window_focused(&mut self) -> WindowsTaskbarAttentionAction {
        self.zero_unread_alert = false;
        if self.highlighted {
            self.highlighted = false;
            return WindowsTaskbarAttentionAction::Clear;
        }
        WindowsTaskbarAttentionAction::Noop
    }

    /// Reset highlight state when the main window hides to the system tray (taskbar button destroyed).
    pub fn on_window_hidden(&mut self) {
        self.highlighted = false;
    }

    /// Reset unread baseline, tray alert flag, and active highlight on logout or account/server switch.
    pub fn on_session_cleared(
        &mut self,
        has_taskbar_button: bool,
    ) -> WindowsTaskbarAttentionAction {
        self.last_unread = None;
        self.zero_unread_alert = false;
        if self.highlighted {
            self.highlighted = false;
            return if has_taskbar_button {
                WindowsTaskbarAttentionAction::Clear
            } else {
                WindowsTaskbarAttentionAction::Noop
            };
        }
        WindowsTaskbarAttentionAction::Noop
    }

    /// Return whether the tracker currently considers the taskbar button highlighted.
    pub fn is_highlighted(&self) -> bool {
        self.highlighted
    }

    /// Return whether the Windows system tray icon should display the digit-free unread red dot.
    pub fn show_tray_unread_dot(&self) -> bool {
        self.last_unread.unwrap_or(0) > 0 || self.zero_unread_alert
    }
}

/// Composite a clean, digit-free red unread dot onto the top-right corner of a Windows tray PNG.
///
/// Returns `(rgba, width, height)` ready for `tauri::image::Image::new_owned`. When
/// `show_unread_dot` is `false`, returns the unmodified decoded base icon RGBA bytes.
pub fn render_windows_tray_icon_rgba(
    base_png: &[u8],
    show_unread_dot: bool,
) -> Result<(Vec<u8>, u32, u32), String> {
    let base = tauri::image::Image::from_bytes(base_png).map_err(|e| e.to_string())?;
    let width = base.width();
    let height = base.height();
    let mut rgba = base.rgba().to_vec();
    if !show_unread_dot || width == 0 || height == 0 {
        return Ok((rgba, width, height));
    }

    const DOT_FILL_RGB: [f32; 3] = [240.0, 68.0, 56.0]; // #F04438
    const RING_RGB: [f32; 3] = [255.0, 255.0, 255.0];
    let min_dim = width.min(height) as f32;
    let cx = width as f32 * 0.78;
    let cy = height as f32 * 0.22;
    let outer_r = min_dim * 0.205;
    let inner_r = min_dim * 0.155;

    let min_x = ((cx - outer_r - 1.0).floor().max(0.0)) as u32;
    let max_x = ((cx + outer_r + 1.0).ceil().min(width as f32)) as u32;
    let min_y = ((cy - outer_r - 1.0).floor().max(0.0)) as u32;
    let max_y = ((cy + outer_r + 1.0).ceil().min(height as f32)) as u32;

    // 4x4 supersampled anti-aliased white halo + solid red dot blended source-over the base icon.
    for y in min_y..max_y {
        for x in min_x..max_x {
            let mut covered = 0u32;
            let mut r_sum = 0.0f32;
            let mut g_sum = 0.0f32;
            let mut b_sum = 0.0f32;
            for sy in 0..4 {
                let sample_y = y as f32 + (sy as f32 + 0.5) / 4.0;
                let dy = sample_y - cy;
                for sx in 0..4 {
                    let sample_x = x as f32 + (sx as f32 + 0.5) / 4.0;
                    let dx = sample_x - cx;
                    let dist = (dx * dx + dy * dy).sqrt();
                    if dist <= outer_r {
                        covered += 1;
                        let rgb = if dist <= inner_r { DOT_FILL_RGB } else { RING_RGB };
                        r_sum += rgb[0];
                        g_sum += rgb[1];
                        b_sum += rgb[2];
                    }
                }
            }
            if covered == 0 {
                continue;
            }
            let src_a = covered as f32 / 16.0;
            let src_r = r_sum / covered as f32;
            let src_g = g_sum / covered as f32;
            let src_b = b_sum / covered as f32;

            let offset = ((y * width + x) * 4) as usize;
            let dst_a = rgba[offset + 3] as f32 / 255.0;
            let out_a = src_a + dst_a * (1.0 - src_a);
            if out_a > 0.0 {
                let dst_r = rgba[offset] as f32;
                let dst_g = rgba[offset + 1] as f32;
                let dst_b = rgba[offset + 2] as f32;
                let out_r = (src_r * src_a + dst_r * dst_a * (1.0 - src_a)) / out_a;
                let out_g = (src_g * src_a + dst_g * dst_a * (1.0 - src_a)) / out_a;
                let out_b = (src_b * src_a + dst_b * dst_a * (1.0 - src_a)) / out_a;
                rgba[offset] = out_r.round().clamp(0.0, 255.0) as u8;
                rgba[offset + 1] = out_g.round().clamp(0.0, 255.0) as u8;
                rgba[offset + 2] = out_b.round().clamp(0.0, 255.0) as u8;
                rgba[offset + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }

    Ok((rgba, width, height))
}

/// Apply a Windows native taskbar highlight or stop command directly via Win32 `FlashWindowEx`.
///
/// Using `FlashWindowEx` directly ensures `FLASHW_STOP` executes unconditionally even when the
/// window just became active (bypassing `tao`'s `GetActiveWindow()` early return).
pub fn apply_windows_taskbar_attention(
    win: &tauri::Window,
    action: WindowsTaskbarAttentionAction,
) {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            FlashWindowEx, FLASHWINFO, FLASHW_STOP, FLASHW_TRAY,
        };

        let (flags, count) = match action {
            WindowsTaskbarAttentionAction::Noop => return,
            WindowsTaskbarAttentionAction::Highlight => (FLASHW_TRAY, 4),
            WindowsTaskbarAttentionAction::Clear => (FLASHW_STOP, 0),
        };
        let Ok(raw_hwnd) = win.hwnd() else {
            return;
        };
        let flash_info = FLASHWINFO {
            cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
            hwnd: HWND(raw_hwnd.0 as *mut _),
            dwFlags: flags,
            uCount: count,
            dwTimeout: 0,
        };
        // SAFETY: `raw_hwnd` comes from a live Tauri main window on the UI thread, and
        // `flash_info.cbSize` matches the Win32 `FLASHWINFO` struct size.
        unsafe {
            let _ = FlashWindowEx(&flash_info);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (win, action);
    }
}

/// Apply or clear the native Dock unread count badge on non-Windows desktop platforms (macOS).
pub fn apply_macos_dock_badge(win: &tauri::Window, total_unread: u64) {
    #[cfg(not(target_os = "windows"))]
    {
        let badge = if total_unread > 0 {
            Some(total_unread.min(i64::MAX as u64) as i64)
        } else {
            None
        };
        let _ = win.set_badge_count(badge);
    }
    #[cfg(target_os = "windows")]
    {
        let _ = (win, total_unread);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_start_baseline_does_not_flash_but_shows_tray_dot_and_highlights_on_increment() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();
        assert!(!tracker.show_tray_unread_dot());

        // First sync on cold start establishes baseline without flashing pre-existing unreads,
        // while immediately turning on the tray unread dot so the user can see unreads.
        assert_eq!(
            tracker.on_unread_updated(5, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        // Reconnect sync with unchanged count is a no-op.
        assert_eq!(
            tracker.on_unread_updated(5, true, false),
            WindowsTaskbarAttentionAction::Noop
        );

        // Genuine new unread while unfocused triggers highlight once.
        assert_eq!(
            tracker.on_unread_updated(6, true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
        assert!(tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        // Further increments while already highlighted stay calm (no re-blink).
        assert_eq!(
            tracker.on_unread_updated(7, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        // Partial decrease does not prematurely clear highlight or tray dot.
        assert_eq!(
            tracker.on_unread_updated(2, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        // Reaching zero from positive clears both highlight and tray dot cleanly.
        assert_eq!(
            tracker.on_unread_updated(0, true, false),
            WindowsTaskbarAttentionAction::Clear
        );
        assert!(!tracker.is_highlighted());
        assert!(!tracker.show_tray_unread_dot());
    }

    #[test]
    fn focused_or_hidden_window_never_highlights_and_focus_clears_active_highlight() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();
        assert_eq!(
            tracker.on_unread_updated(0, true, true),
            WindowsTaskbarAttentionAction::Noop
        );

        // New message while focused does not highlight taskbar, but tray dot reflects unread > 0.
        assert_eq!(
            tracker.on_unread_updated(1, true, true),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        // Hidden to tray (`has_taskbar_button = false`) advances baseline without highlighting,
        // keeping the tray unread dot visible.
        tracker.on_window_hidden();
        assert_eq!(
            tracker.on_unread_updated(2, false, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        // Unfocused & visible on taskbar highlights on next new message, then clears on focus.
        assert_eq!(
            tracker.on_unread_updated(3, true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
        assert!(tracker.is_highlighted());
        assert_eq!(
            tracker.on_window_focused(),
            WindowsTaskbarAttentionAction::Clear
        );
        assert!(!tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());
        assert_eq!(
            tracker.on_window_focused(),
            WindowsTaskbarAttentionAction::Noop
        );
    }

    #[test]
    fn zero_unread_notification_lights_tray_dot_even_in_background_and_survives_zero_updates() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();
        assert_eq!(
            tracker.on_unread_updated(0, false, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.show_tray_unread_dot());

        // Background / hidden-to-tray muted @mention (`has_taskbar_button = false`):
        // does not flash non-existent taskbar button, but turns on tray red dot!
        assert_eq!(
            tracker.on_eligible_notification(false, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        // Subsequent unrelated 0 -> 0 conversation.updated MUST NOT extinguish tray dot.
        assert_eq!(
            tracker.on_unread_updated(0, false, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(tracker.show_tray_unread_dot());

        // Window gains focus -> clears zero-unread tray dot.
        assert_eq!(
            tracker.on_window_focused(),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.show_tray_unread_dot());

        // Unfocused visible window muted @mention -> both taskbar highlight and tray dot activate,
        // and survive unrelated 0 -> 0 updates until session clear.
        assert_eq!(
            tracker.on_eligible_notification(true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
        assert!(tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());
        assert_eq!(
            tracker.on_unread_updated(0, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        assert_eq!(
            tracker.on_session_cleared(true),
            WindowsTaskbarAttentionAction::Clear
        );
        assert!(!tracker.is_highlighted());
        assert!(!tracker.show_tray_unread_dot());
    }

    #[test]
    fn session_switch_resets_baseline_so_new_account_historical_unreads_do_not_flash() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();
        assert_eq!(
            tracker.on_unread_updated(1, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert_eq!(
            tracker.on_unread_updated(2, true, false),
            WindowsTaskbarAttentionAction::Highlight
        );

        assert_eq!(
            tracker.on_session_cleared(true),
            WindowsTaskbarAttentionAction::Clear
        );
        assert!(!tracker.show_tray_unread_dot());
        assert_eq!(
            tracker.on_session_cleared(true),
            WindowsTaskbarAttentionAction::Noop
        );

        // New account's first sync with 4 historical unreads establishes baseline without flashing.
        assert_eq!(
            tracker.on_unread_updated(4, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());
        assert!(tracker.show_tray_unread_dot());

        // Subsequent live message on new account highlights normally.
        assert_eq!(
            tracker.on_unread_updated(5, true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
        assert!(tracker.is_highlighted());

        // Switching to a brand-new account with 0 historical unreads still highlights on 0 -> 1.
        assert_eq!(
            tracker.on_session_cleared(true),
            WindowsTaskbarAttentionAction::Clear
        );
        assert_eq!(
            tracker.on_unread_updated(0, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.show_tray_unread_dot());
        assert_eq!(
            tracker.on_unread_updated(1, true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
        assert!(tracker.show_tray_unread_dot());
    }

    #[test]
    fn windows_tray_icon_dot_renderer_draws_clean_top_right_red_dot_without_clipping() {
        let base_png: &[u8] = include_bytes!("../icons/128x128.png");
        let (plain, w, h) = render_windows_tray_icon_rgba(base_png, false).unwrap();
        let (dotted, w2, h2) = render_windows_tray_icon_rgba(base_png, true).unwrap();
        assert_eq!((w, h), (128, 128));
        assert_eq!((w2, h2), (128, 128));
        assert_ne!(plain, dotted);

        let px = |buf: &[u8], x: u32, y: u32| -> [u8; 4] {
            let o = ((y * w + x) * 4) as usize;
            [buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]
        };

        // Top-right dot center (100, 28) must be crisp solid red #F04438.
        assert_eq!(px(&dotted, 100, 28), [240, 68, 56, 255]);
        // Separation ring around radius ~23 (e.g., x=100, y=51) must be solid white.
        assert_eq!(px(&dotted, 100, 51), [255, 255, 255, 255]);
        // Top/right outermost border pixels (100, 0) and (127, 28) stay identical (no clipping).
        assert_eq!(px(&dotted, 100, 0), px(&plain, 100, 0));
        assert_eq!(px(&dotted, 127, 28), px(&plain, 127, 28));
        // Center face & bottom-left icon pixels remain completely untouched.
        assert_eq!(px(&dotted, 64, 64), px(&plain, 64, 64));
        assert_eq!(px(&dotted, 32, 96), px(&plain, 32, 96));
    }
}
