//! Cross-platform window unread & taskbar attention dispatcher.
//!
//! macOS uses Tauri's native Dock `set_badge_count`, while Windows 10/11 uses Win32
//! `FlashWindowEx` (`FLASHW_TRAY` / `FLASHW_STOP`) to highlight the taskbar button
//! instead of drawing an overlay badge icon.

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

/// Pure state machine tracking unread transitions and Windows taskbar highlight state.
///
/// Kept unconditionally compiled across all platforms so unit tests validate every
/// transition on macOS, Linux, and Windows alike.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WindowsTaskbarAttentionTracker {
    /// Last observed unread total for the active session (`None` until first sync establishes baseline).
    last_unread: Option<u64>,
    highlighted: bool,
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

        let Some(prev_unread) = prev else {
            return WindowsTaskbarAttentionAction::Noop;
        };

        if total_unread == 0 {
            if prev_unread > 0 && self.highlighted {
                self.highlighted = false;
                return if has_taskbar_button {
                    WindowsTaskbarAttentionAction::Clear
                } else {
                    WindowsTaskbarAttentionAction::Noop
                };
            }
            return WindowsTaskbarAttentionAction::Noop;
        }

        if total_unread > prev_unread && has_taskbar_button && !is_focused && !self.highlighted {
            self.highlighted = true;
            return WindowsTaskbarAttentionAction::Highlight;
        }

        WindowsTaskbarAttentionAction::Noop
    }

    /// Trigger Windows taskbar highlight when an eligible background OS notification arrives.
    ///
    /// Covers events that do not increment total unread (muted `@mention`, pending tool
    /// permission approval, admin join request) while deduplicating against an already-lit taskbar.
    pub fn on_eligible_notification(
        &mut self,
        has_taskbar_button: bool,
        is_focused: bool,
    ) -> WindowsTaskbarAttentionAction {
        if has_taskbar_button && !is_focused && !self.highlighted {
            self.highlighted = true;
            return WindowsTaskbarAttentionAction::Highlight;
        }
        WindowsTaskbarAttentionAction::Noop
    }

    /// Clear highlight state when the main window gains focus or is activated.
    pub fn on_window_focused(&mut self) -> WindowsTaskbarAttentionAction {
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

    /// Reset unread baseline and clear any active highlight on logout, account switch, or server switch.
    pub fn on_session_cleared(
        &mut self,
        has_taskbar_button: bool,
    ) -> WindowsTaskbarAttentionAction {
        self.last_unread = None;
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
    fn cold_start_baseline_does_not_flash_but_subsequent_increment_highlights_once() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();

        // First sync on cold start establishes baseline without flashing pre-existing unreads.
        assert_eq!(
            tracker.on_unread_updated(5, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());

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

        // Further increments while already highlighted stay calm (no re-blink).
        assert_eq!(
            tracker.on_unread_updated(7, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        // Partial decrease does not prematurely clear highlight.
        assert_eq!(
            tracker.on_unread_updated(2, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(tracker.is_highlighted());

        // Reaching zero from positive clears highlight cleanly.
        assert_eq!(
            tracker.on_unread_updated(0, true, false),
            WindowsTaskbarAttentionAction::Clear
        );
        assert!(!tracker.is_highlighted());
    }

    #[test]
    fn focused_or_hidden_window_never_highlights_and_focus_clears_active_highlight() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();
        assert_eq!(
            tracker.on_unread_updated(0, true, true),
            WindowsTaskbarAttentionAction::Noop
        );

        // New message while focused does not highlight.
        assert_eq!(
            tracker.on_unread_updated(1, true, true),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());

        // Hidden to tray (`has_taskbar_button = false`) advances baseline without highlighting.
        tracker.on_window_hidden();
        assert_eq!(
            tracker.on_unread_updated(2, false, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(!tracker.is_highlighted());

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
        assert_eq!(
            tracker.on_window_focused(),
            WindowsTaskbarAttentionAction::Noop
        );
    }

    #[test]
    fn zero_unread_notification_highlight_survives_unrelated_zero_updates_until_focus_or_session_clear() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();
        assert_eq!(
            tracker.on_unread_updated(0, true, false),
            WindowsTaskbarAttentionAction::Noop
        );

        // Muted @mention or pending permission approval fires while total_unread == 0.
        assert_eq!(
            tracker.on_eligible_notification(true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
        assert!(tracker.is_highlighted());

        // Duplicate eligible notification while already highlighted is a no-op.
        assert_eq!(
            tracker.on_eligible_notification(true, false),
            WindowsTaskbarAttentionAction::Noop
        );

        // Subsequent unrelated conversation.updated / receipt update with total_unread == 0
        // MUST NOT extinguish the zero-unread notification highlight.
        assert_eq!(
            tracker.on_unread_updated(0, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert!(tracker.is_highlighted());

        // Session switch / logout unconditionally clears the highlight and resets baseline.
        assert_eq!(
            tracker.on_session_cleared(true),
            WindowsTaskbarAttentionAction::Clear
        );
        assert!(!tracker.is_highlighted());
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

        // Logout / switch server resets baseline to None and clears highlight.
        assert_eq!(
            tracker.on_session_cleared(true),
            WindowsTaskbarAttentionAction::Clear
        );
        // Repeated clear (e.g. clear_session_navigation + clear_conversations) keeps baseline None.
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
        assert_eq!(
            tracker.on_unread_updated(1, true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
    }

    #[test]
    fn hiding_to_tray_resets_highlight_without_losing_unread_baseline() {
        let mut tracker = WindowsTaskbarAttentionTracker::default();
        assert_eq!(
            tracker.on_unread_updated(0, true, false),
            WindowsTaskbarAttentionAction::Noop
        );
        assert_eq!(
            tracker.on_unread_updated(1, true, false),
            WindowsTaskbarAttentionAction::Highlight
        );
        tracker.on_window_hidden();
        assert!(!tracker.is_highlighted());

        // Reading to zero while hidden does not emit Clear since no taskbar button exists.
        assert_eq!(
            tracker.on_unread_updated(0, false, false),
            WindowsTaskbarAttentionAction::Noop
        );
    }
}
