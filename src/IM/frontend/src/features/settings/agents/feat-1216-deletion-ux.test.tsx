import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { httpFixture } from "../../../test/http-fixture";
import { createTestQueryClient, withMemoryDataRouter, withMemoryRouter } from "../../../test/query-providers";
import { useAuthStore } from "../../auth/auth-store";
import { AgentDeletionCard, AgentDeletionDialog, AgentDeletionStatus, useAgentDeletion } from "./agent-deletion";
import { AgentLifecycleChatNotice, useAgentLifecycle } from "./agent-lifecycle";
import { AgentProfilePage } from "./agent-profile-page";
import { PersonalAgentEntry } from "./personal-agent-entry";
import { useState } from "react";
import { Route, Routes } from "react-router-dom";

vi.mock("../../../realtime/user-stream", () => ({ subscribeUserStream: () => () => {} }));

afterEach(() => {
  vi.unstubAllGlobals();
});

function DeletionHarness({ agentId, name, online, personal }: { agentId: string; name: string; online: boolean; personal?: boolean }) {
  const deletion = useAgentDeletion(agentId, true, true);
  const [open, setOpen] = useState(false);
  return (
    <div>
      <AgentDeletionStatus deletion={deletion} online={online} />
      <AgentDeletionCard deletion={deletion} online={online} personal={personal} onOpenDelete={() => setOpen(true)} />
      <AgentDeletionDialog open={open} onOpenChange={setOpen} deletion={deletion} name={name} online={online} personal={personal} />
    </div>
  );
}

describe("feat-1216 deletion UX and PA recovery", () => {
  it("supports one-step stop-and-delete for running PA with unpin/recreate notice and stop->cleanup progress", async () => {
    const original = useAuthStore.getState().user;
    useAuthStore.setState({ user: { id: "owner-1", owner_id: "owner-1" } as never });
    let state: Record<string, unknown> = {
      agent_id: "pa_1",
      eligible: true,
      requires_stop: true,
      revision: 1,
      profile_version: 2,
      workspace: { path: "/Users/owner/pa_1", witness: "w-pa" },
    };
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).endsWith("/deletion") && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        state = {
          ...state,
          eligible: false,
          requires_stop: undefined,
          operation: { operation_id: "op-pa-1", state: "stopping", delete_workspace: false },
        };
        return Response.json(state, { status: 202 });
      }
      return Response.json(state);
    }));

    const client = createTestQueryClient();
    const user = userEvent.setup();
    render(withMemoryDataRouter(client, <DeletionHarness agentId="pa_1" name="Xiaoman" online personal />));
    try {
      const btn = await screen.findByRole("button", { name: "Delete assistant" });
      await waitFor(() => expect(btn).toBeEnabled());
      await user.click(btn);
      const dialog = screen.getByRole("dialog", { name: "Stop and permanently delete Xiaoman?" });
      expect(dialog).toHaveTextContent(/automatically stop running tasks/i);
      expect(dialog).toHaveTextContent(/unpinned and kept as read-only history/i);
      await user.click(within(dialog).getByRole("button", { name: "Confirm stop and permanent deletion" }));
      expect(await screen.findByText("Stopping running tasks…")).toBeVisible();
      expect(posts).toHaveLength(1);
    } finally {
      useAuthStore.setState({ user: original });
    }
  });

  it("keeps Delete assistant visible with clear reasons when computer is offline or needs upgrade", async () => {
    const original = useAuthStore.getState().user;
    useAuthStore.setState({ user: { id: "owner-1", owner_id: "owner-1" } as never });
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ agent_id: "pa_1", eligible: false, reason: "node_upgrade_required", revision: 1, profile_version: 1 }),
    ));

    const client = createTestQueryClient();
    render(withMemoryDataRouter(client, <DeletionHarness agentId="pa_1" name="Xiaoman" online personal />));
    try {
      const btn = await screen.findByRole("button", { name: "Delete assistant" });
      expect(btn).toBeVisible();
      expect(btn).toBeDisabled();
      expect(await screen.findByText("Update the computer to enable deletion.")).toBeVisible();
    } finally {
      useAuthStore.setState({ user: original });
    }
  });

  it("shows Create personal assistant card in directory when PA binding is null and hides it on read error", async () => {
    const original = useAuthStore.getState().user;
    useAuthStore.setState({ user: { id: "owner-1", owner_id: "owner-1" } as never });
    const client = createTestQueryClient();
    const { rerender } = render(
      withMemoryDataRouter(
        client,
        <PersonalAgentEntry
          state={{ binding: null, policy: null, creation: null }}
          failed={false}
          search=""
          isMobile={false}
          onRetry={vi.fn()}
          onSelect={vi.fn()}
        />,
      ),
    );
    try {
      expect(screen.getByRole("button", { name: "Create personal assistant" })).toBeVisible();
      rerender(
        withMemoryDataRouter(
          client,
          <PersonalAgentEntry
            state={undefined}
            failed
            search=""
            isMobile={false}
            onRetry={vi.fn()}
            onSelect={vi.fn()}
          />,
        ),
      );
      expect(screen.queryByRole("button", { name: "Create personal assistant" })).toBeNull();
    } finally {
      useAuthStore.setState({ user: original });
    }
  });

  it("renders read-only subtitle on AgentLifecycleChatNotice when agent is deleted", () => {
    const client = createTestQueryClient();
    render(withMemoryDataRouter(client, <AgentLifecycleChatNotice agentId="pa_1" name="Xiaoman" deleted />));
    expect(screen.getByText(/History is kept read-only/)).toBeVisible();
  });

  it("enables Create personal assistant in PersonalAgentDialog once nodes load asynchronously", async () => {
    const { PersonalAgentDialog } = await import("../../personal-agent/personal-agent-dialog");
    const original = useAuthStore.getState().user;
    useAuthStore.setState({ user: { id: "owner-1", owner_id: "owner-1" } as never });
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({
        revision: "1",
        services: [],
        models: [{ provider: "openai", model: "openai:gpt-5", display_name: "GPT-5" }],
        catalog: [],
        main_runtimes: [],
        default_model: "openai:gpt-5",
        workspace_base: "/Users/owner/workspaces",
      }),
    ));
    const client = createTestQueryClient();
    const { rerender } = render(
      withMemoryRouter(
        client,
        <PersonalAgentDialog state={{ binding: null, policy: null }} nodes={[]} onClose={vi.fn()} onCreated={vi.fn()} />,
      ),
    );
    try {
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("button", { name: "Create personal assistant" })).toBeDisabled();
      rerender(
        withMemoryRouter(
          client,
          <PersonalAgentDialog
            state={{ binding: null, policy: null }}
            nodes={[{ node_id: "node-1", node_name: "My Mac", status: "online" }]}
            onClose={vi.fn()}
            onCreated={vi.fn()}
          />,
        ),
      );
      await waitFor(() =>
        expect(within(dialog).getByRole("button", { name: "Create personal assistant" })).toBeEnabled(),
      );
    } finally {
      useAuthStore.setState({ user: original });
    }
  });

  it("renders stop and cleanup failure banners and submits /deletion/retry in place", async () => {
    const original = useAuthStore.getState().user;
    useAuthStore.setState({ user: { id: "owner-1", owner_id: "owner-1" } as never });
    let state: Record<string, unknown> = {
      agent_id: "ag-1",
      eligible: false,
      revision: 2,
      profile_version: 1,
      operation: {
        operation_id: "op-fail-1",
        state: "failed",
        failure_stage: "stop",
        delete_workspace: false,
        error_detail: "stop timed out",
      },
    };
    const retries: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).endsWith("/deletion/retry") && init?.method === "POST") {
        retries.push(JSON.parse(String(init.body)));
        state = {
          ...state,
          operation: {
            operation_id: "op-fail-1",
            state: "failed",
            failure_stage: "cleanup",
            delete_workspace: false,
            error_detail: "disk busy",
          },
        };
        return Response.json(state);
      }
      return Response.json(state);
    }));

    const client = createTestQueryClient();
    const user = userEvent.setup();
    render(withMemoryDataRouter(client, <DeletionHarness agentId="ag-1" name="Ops" online />));
    try {
      expect(await screen.findByText("Stop did not finish")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Retry stop and delete" }));
      expect(await screen.findByText("Cleanup failed")).toBeVisible();
      expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();
      expect(retries).toEqual([{ operation_id: "op-fail-1" }]);
    } finally {
      useAuthStore.setState({ user: original });
    }
  });

  it("invalidates deletion eligibility immediately after disabling so modal drops running-stop copy (G2-1)", async () => {
    const original = useAuthStore.getState().user;
    useAuthStore.setState({ user: { id: "owner-1", owner_id: "owner-1" } as never });
    const lifecycleSnapshot = (disabledNow: boolean) => ({
      agent_id: "ag-2",
      desired: disabledNow ? "disabled" : "enabled",
      revision: disabledNow ? 2 : 1,
      disabled_through_revision: disabledNow ? 2 : 0,
      request_id: null,
      actor_user_id: null,
      requested_at: "2026-12-28T00:00:00Z",
      applied_revision: disabledNow ? 2 : 1,
      observed: disabledNow ? "disabled" : "enabled",
      process_instance_id: null,
      confirmed_at: "2026-12-28T00:00:00Z",
      error_code: null,
      error_detail: null,
    });
    let disabled = false;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const target = String(url);
      if (target.endsWith("/lifecycle") && init?.method && init.method !== "GET") {
        disabled = true;
        return Response.json(lifecycleSnapshot(true));
      }
      if (target.endsWith("/lifecycle")) {
        return Response.json(lifecycleSnapshot(disabled));
      }
      return Response.json({
        agent_id: "ag-2",
        eligible: true,
        requires_stop: !disabled,
        revision: disabled ? 2 : 1,
        profile_version: 1,
      });
    }));

    function LifecycleAndDeleteHarness() {
      const lifecycle = useAgentLifecycle("ag-2");
      const deletion = useAgentDeletion("ag-2", true, true);
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" disabled={!lifecycle.query.data} onClick={() => lifecycle.mutation.mutate("disable")}>Disable now</button>
          <AgentDeletionCard deletion={deletion} online onOpenDelete={() => setOpen(true)} />
          <AgentDeletionDialog open={open} onOpenChange={setOpen} deletion={deletion} name="Runner" online />
        </div>
      );
    }

    const client = createTestQueryClient();
    const user = userEvent.setup();
    render(withMemoryDataRouter(client, <LifecycleAndDeleteHarness />));
    try {
      await waitFor(() => expect(screen.getByText(/stopped automatically first/i)).toBeVisible());
      const disableBtn = screen.getByRole("button", { name: "Disable now" });
      await waitFor(() => expect(disableBtn).toBeEnabled());
      await user.click(disableBtn);
      await waitFor(() => expect(screen.queryByText(/stopped automatically first/i)).toBeNull());
      await user.click(screen.getByRole("button", { name: "Delete assistant" }));
      const dialog = await screen.findByRole("dialog", { name: "Permanently delete Runner?" });
      expect(dialog).not.toHaveTextContent(/automatically stop running tasks/i);
      expect(within(dialog).getByRole("button", { name: "Confirm permanent deletion" })).toBeEnabled();
    } finally {
      useAuthStore.setState({ user: original });
    }
  });

  it("tracks deletion from ?view=work, avoids stacking lifecycle banner, and navigates back to /settings/agents (F1)", async () => {
    const original = useAuthStore.getState().user;
    useAuthStore.getState().setSession({
      user: {
        id: "owner-1",
        username: "owner1",
        display_name: "Owner",
        owner_id: "owner-1",
        locale: "en",
        membership_status: "active",
        team_role: "admin",
        is_company_admin: true,
        default_entry_node_id: null,
        owned_node_ids: ["n1"],
        created_at: "",
      },
      access_token: "owner-token",
    });
    let phase: "running" | "stopping" | "deleted" = "running";
    vi.stubGlobal("fetch", httpFixture(async (url, init) => {
      const target = String(url);
      if (target.includes("/contacts")) {
        const items = phase === "running"
          ? [{
              user_id: "u-work",
              kind: "agent",
              display_name: "Worker",
              agent_id: "ag-work",
              owner_id: "owner-1",
              owner_display_name: "Owner",
              node_name: "Mac",
              status: "online",
              work_mode: "global",
            }]
          : [];
        return Response.json({ items, next_cursor: null });
      }
      if (target.endsWith("/lifecycle")) {
        return Response.json(
          phase === "running"
            ? {
                agent_id: "ag-work",
                desired: "enabled",
                revision: 1,
                disabled_through_revision: 0,
                request_id: null,
                actor_user_id: null,
                requested_at: "2026-12-28T00:00:00Z",
                applied_revision: 1,
                observed: "enabled",
                process_instance_id: null,
                confirmed_at: "2026-12-28T00:00:00Z",
                error_code: null,
                error_detail: null,
              }
            : {
                agent_id: "ag-work",
                desired: "disabled",
                revision: 2,
                disabled_through_revision: 2,
                request_id: null,
                actor_user_id: null,
                requested_at: "2026-12-28T00:00:00Z",
                applied_revision: 1,
                observed: "stopping",
                process_instance_id: null,
                confirmed_at: null,
                error_code: null,
                error_detail: null,
              },
        );
      }
      if (target.endsWith("/deletion") && init?.method === "POST") {
        phase = "stopping";
        return Response.json({
          agent_id: "ag-work",
          eligible: false,
          revision: 2,
          profile_version: 1,
          operation: { operation_id: "op-w", state: "stopping", delete_workspace: false },
        }, { status: 202 });
      }
      if (target.endsWith("/deletion")) {
        if (phase === "deleted") {
          return Response.json({
            agent_id: "ag-work",
            eligible: false,
            revision: 2,
            profile_version: 1,
            operation: { operation_id: "op-w", state: "deleted", delete_workspace: false },
          });
        }
        if (phase === "stopping") {
          phase = "deleted";
          return Response.json({
            agent_id: "ag-work",
            eligible: false,
            revision: 2,
            profile_version: 1,
            operation: { operation_id: "op-w", state: "stopping", delete_workspace: false },
          });
        }
        return Response.json({ agent_id: "ag-work", eligible: true, requires_stop: true, revision: 1, profile_version: 1 });
      }
      if (target.includes("/work")) {
        return Response.json({
          root_agent_id: "ag-work",
          main_session_id: null,
          revision: 1,
          node_connection_state: "online",
          main_execution: "idle",
          latest_main_usage: null,
          other_executions: [],
          turns: [],
          next_cursor: null,
        });
      }
      return Response.json({ items: [] });
    }));

    const client = createTestQueryClient();
    const user = userEvent.setup();
    render(
      withMemoryDataRouter(
        client,
        <Routes>
          <Route path="/settings/agents" element={<div data-testid="agents-list-landed">Agents List</div>} />
          <Route path="/settings/agents/:agentId" element={<AgentProfilePage />} />
        </Routes>,
        { initialEntries: ["/settings/agents/ag-work?view=work"] },
      ),
    );
    try {
      const manageBtn = await screen.findByRole("button", { name: "Manage Worker" });
      await user.click(manageBtn);
      await user.click(await screen.findByRole("button", { name: /Delete assistant/i }));
      const dialog = await screen.findByRole("dialog", { name: "Stop and permanently delete Worker?" });
      await user.click(within(dialog).getByRole("button", { name: "Confirm stop and permanent deletion" }));
      expect(await screen.findByText("Stopping running tasks…")).toBeVisible();
      expect(screen.queryByText(/Disabling/i)).toBeNull();
      // Subsequent poll transitions to deleted and navigates back to /settings/agents.
      await waitFor(() => expect(screen.getByTestId("agents-list-landed")).toBeVisible(), { timeout: 5000 });
    } finally {
      useAuthStore.setState({ user: original });
    }
  });
});
