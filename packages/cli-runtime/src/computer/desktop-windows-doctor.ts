import type { DesktopInstallSource, DesktopPermissionsStatus } from './desktop-status.js';

interface DoctorProbeEntry {
  label?: string;
  name?: string;
  id?: string;
  status?: string;
  message?: string;
  detail?: string;
}

/** Parse Windows `cua-driver doctor --json` (or fallback text) output into a normalized readiness status. */
export function evaluateWindowsDoctorOutput(
  stdout: string,
  installSource: DesktopInstallSource,
  appName: string,
): DesktopPermissionsStatus {
  const trimmed = stdout.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        session_id?: number;
        sessionId?: number;
        probes?: DoctorProbeEntry[];
      };
      const sessionId = parsed.session_id ?? parsed.sessionId;
      if (sessionId === 0) {
        return {
          platform: 'win32',
          available: false,
          state: 'start_failed',
          app_name: appName,
          install_source: installSource,
          message: 'Desktop control requires an interactive Windows user session (Session 0 is unsupported).',
        };
      }
      if (Array.isArray(parsed.probes)) {
        // Real Windows cua-driver 0.87.0 reports Session 0 as `{ label: "interactive session", status: "warn", message: "running in Session 0 ..." }`.
        const sessionZeroProbe = parsed.probes.find((probe) => {
          const status = String(probe.status ?? '').toLowerCase();
          if (status === 'ok' || status === 'pass' || status === 'passed') return false;
          const label = String(probe.label ?? probe.name ?? probe.id ?? '').toLowerCase();
          const text = `${probe.message ?? ''} ${probe.detail ?? ''}`;
          return (
            /\bsession\s*[:=]?\s*0\b/i.test(text) ||
            (label.includes('interactive session') && status !== 'ok')
          );
        });
        if (sessionZeroProbe) {
          return {
            platform: 'win32',
            available: false,
            state: 'start_failed',
            app_name: appName,
            install_source: installSource,
            message:
              sessionZeroProbe.message ||
              'Desktop control requires an interactive Windows user session (Session 0 is unsupported).',
          };
        }
        // Direct-MCP bundled mode legitimately emits `warn` probes for daemon/PATH/autostart.
        // Only fatal `status === "error"` probes (e.g., COM/UIA failure) block readiness.
        const fatal = parsed.probes.find((probe) => {
          const status = String(probe.status ?? '').toLowerCase();
          return status === 'error' || status === 'fail' || status === 'failed';
        });
        if (fatal) {
          const detail = fatal.message || fatal.detail || fatal.label || fatal.name || fatal.id || 'Desktop probe failed.';
          return {
            platform: 'win32',
            available: false,
            state: 'start_failed',
            app_name: appName,
            install_source: installSource,
            message: detail,
          };
        }
      }
      return {
        platform: 'win32',
        available: true,
        state: 'ready',
        app_name: appName,
        install_source: installSource,
      };
    } catch {
      // Fall through to text-mode inspection.
    }
  }
  if (/\bsession\s*[:=]?\s*0\b/i.test(trimmed)) {
    return {
      platform: 'win32',
      available: false,
      state: 'start_failed',
      app_name: appName,
      install_source: installSource,
      message: 'Desktop control requires an interactive Windows user session (Session 0 is unsupported).',
    };
  }
  return {
    platform: 'win32',
    available: true,
    state: 'ready',
    app_name: appName,
    install_source: installSource,
  };
}
