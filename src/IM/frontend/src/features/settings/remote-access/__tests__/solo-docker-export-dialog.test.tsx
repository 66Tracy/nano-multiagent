import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDesktopBootContextForTest } from "../../../../desktop/desktop-context";
import { setLanguage } from "../../../../i18n";
import { SoloDockerExportDialog } from "../solo-docker-export-dialog";

describe("SoloDockerExportDialog", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setLanguage("zh");
    setDesktopBootContextForTest({
      imOrigin: "http://127.0.0.1:18011",
      contextEpoch: 1,
      platform: "win32-x64",
      workspaceMode: "solo",
      storageKey: "solo://local",
      soloAvailable: true,
      soloStartupState: "ready",
    });
  });

  afterEach(() => {
    setDesktopBootContextForTest(undefined);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("omits the degraded-ACL security notice on protected NTFS exports", async () => {
    globalThis.fetch = vi.fn(async () =>
      Response.json({
        ok: true,
        archive_path: "C:\\Users\\alice\\AppData\\Local\\Crewden\\exports\\crewden-im-migration-20261228.tar.gz",
        file_name: "crewden-im-migration-20261228.tar.gz",
        size_bytes: 20480,
        admin_username: "founder",
        public_url: "https://im.team.example.com",
      }),
    ) as typeof fetch;

    const user = userEvent.setup();
    render(<SoloDockerExportDialog open onClose={() => {}} />);
    await user.type(screen.getByTestId("docker-export-username-input"), "founder");
    await user.type(screen.getByTestId("docker-export-password-input"), "StrongPass123!");
    await user.type(screen.getByTestId("docker-export-public-url-input"), "https://im.team.example.com");
    await user.click(screen.getByTestId("docker-export-submit-btn"));

    await screen.findByTestId("docker-export-success-view");
    expect(screen.queryByTestId("docker-export-security-notice")).toBeNull();
  });

  it("renders a clear security cleanup notice in Chinese and English when exported to a non-NTFS volume", async () => {
    const noticeText =
      "已导出到目标目录；该存储位置不支持 NTFS 私有权限隔离，迁移包内含完整历史数据与会话密钥，部署完成后请及时删除。";
    globalThis.fetch = vi.fn(async () =>
      Response.json({
        ok: true,
        archive_path: "E:\\crewden-im-migration-20261228.tar.gz",
        file_name: "crewden-im-migration-20261228.tar.gz",
        size_bytes: 20480,
        admin_username: "founder",
        public_url: "https://im.team.example.com",
        security_notice: noticeText,
      }),
    ) as typeof fetch;

    const user = userEvent.setup();
    const { unmount } = render(<SoloDockerExportDialog open onClose={() => {}} />);
    await user.type(screen.getByTestId("docker-export-username-input"), "founder");
    await user.type(screen.getByTestId("docker-export-password-input"), "StrongPass123!");
    await user.type(screen.getByTestId("docker-export-public-url-input"), "https://im.team.example.com");
    await user.click(screen.getByTestId("docker-export-submit-btn"));

    const zhNotice = await screen.findByTestId("docker-export-security-notice");
    expect(zhNotice).toHaveAttribute("role", "status");
    expect(zhNotice).toHaveTextContent(noticeText);
    unmount();

    setLanguage("en");
    render(<SoloDockerExportDialog open onClose={() => {}} />);
    await user.type(screen.getByTestId("docker-export-username-input"), "founder");
    await user.type(screen.getByTestId("docker-export-password-input"), "StrongPass123!");
    await user.type(screen.getByTestId("docker-export-public-url-input"), "https://im.team.example.com");
    await user.click(screen.getByTestId("docker-export-submit-btn"));

    const enNotice = await screen.findByTestId("docker-export-security-notice");
    expect(enNotice).toHaveTextContent("does not support Windows NTFS private permissions");
  });
});
