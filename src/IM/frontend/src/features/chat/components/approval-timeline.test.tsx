import { findBottomEdgeVisibleMessageId } from "./use-unread-anchor";
import { restoredScrollTop } from "./message-scroll-geometry";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import "../../../i18n";
import { completedMessage } from "../../../test/chat-records";
import type { Message, PermissionRequest } from "../chat-types";
import { pane, plannerConversation } from "./message-pane-test-fixture";

const chat = plannerConversation();
const sender = chat.participants[0]!;
const worker = {workerId:"w1",runtime:"antigravity",label:"Registry"};

function approval(id: string, override: Partial<PermissionRequest> = {}): Message {
  const path = "/work/docs/"+id+".md";
  return completedMessage({id, conversation_id:chat.id, sender, content:"[Approval · Allowed] Edit file", permission_requests:[{
    request_id:"req-"+id, agent_id:sender.id, status:"resolved", decision:"allow_once",
    worker, tool_name:"edit_file", action_kind:"edit", tool_input:{kind:"edit",input:{Path:path}},
    ...override,
  }]});
}

const three = ["one","two","three"].map(id=>approval(id));
const summary = () => screen.getByTestId("approval-group-toggle");

it("collapses only adjacent allowed requests, retaining each message and its actions on expansion", () => {
  const {rerender}=render(pane(chat,{messages:three}));
  expect(summary()).toHaveTextContent("3");
  expect(screen.queryByTestId("permission-card")).toBeNull();
  fireEvent.click(summary());
  expect(screen.getAllByTestId("permission-card")).toHaveLength(3);
  const second = screen.getByTestId("message-bubble-two");
  expect(second.closest("[data-message-id]")).toHaveAttribute("data-message-id","two");
  expect(within(second).getByRole("button", {name: /message actions/i})).toHaveAttribute("aria-haspopup","menu");
  fireEvent.click(second.querySelector("[data-approval-toggle]")!);
  expect(second).toHaveTextContent("/work/docs/two.md");
  rerender(pane(chat,{messages:[approval("earlier"),...three,approval("later")]}));
  expect(summary()).toHaveTextContent("5");
  expect(screen.getByTestId("message-bubble-two")).toHaveTextContent("/work/docs/two.md");
  fireEvent.click(summary());
  expect(screen.queryByTestId("permission-card")).toBeNull();
});

it("does not cross pending, non-allowed, main engine, unknown, other worker, content or time boundaries", () => {
  const list = [
    approval("pending",{status:"pending",decision:undefined}), approval("denied",{decision:"deny",decision_reason:"Wait"}),
    approval("timeout",{decision:"timed_out"}),approval("cancel",{decision:"cancelled"}),
    approval("invalid",{status:"invalidated"}),approval("other",{worker:{...worker,workerId:"other"}}),
    approval("empty",{worker:{...worker,workerId:""}}),approval("main",{worker:{...worker,isMainAgent:true}}),
    completedMessage({id:"talk",conversation_id:chat.id,sender,content:"Keep reading"}),
    {...approval("mixed"),content:"More than an approval"},
    {...approval("with-tool"),tool_calls:[{id:"x",name:"test",status:"completed" as const}] } as Message,
    {...approval("later"),created_at:"2026-01-01T00:07:00Z"}
  ];
  const {rerender}=render(pane(chat,{messages:[]}));
  for(const boundary of list){
    rerender(pane(chat,{messages:[three[0]!, boundary, three[2]!]}));
    expect(screen.queryByTestId("approval-group-toggle"),boundary.id).toBeNull();
  }
});

it("reveals the right record on direct navigation, and allows closing it after locating", () => {
  const messages = Array.from({length:30},(_,i)=>approval("m"+i));
  const {rerender}=render(pane(chat,{messages}));
  expect(summary()).toHaveTextContent("30");
  rerender(pane(chat,{messages,focusMessageId:"m17"}));
  expect(screen.getByTestId("message-bubble-m17")).toHaveTextContent("/work/docs/m17.md");
  expect(document.querySelectorAll("[data-approval-toggle][aria-expanded=true]")).toHaveLength(1);
  fireEvent.click(screen.getByTestId("approval-group-close"));
  expect(summary()).toHaveAttribute("aria-expanded","false");
  expect(summary()).toHaveFocus();
  rerender(pane(chat,{messages,focusMessageId:"m17",threadVisitKey:"new-visit"}));
  expect(screen.getByTestId("message-bubble-m17")).toHaveTextContent("/work/docs/m17.md");
});

it("opens the member before the in-place quote scrolls to its original message", () => {
  const reply=completedMessage({id:"reply",conversation_id:chat.id,sender,content:"Reply",reply_to:{
    message_id:"two", sender, content:"Check this", attachments:[]
  }});
  const scroll=vi.fn();
  const orig=HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView=scroll;
  try {
    render(<MemoryRouter>{pane(chat,{messages:[...three,reply]})}</MemoryRouter>);
    fireEvent.click(screen.getByRole("link",{name:/original|原消息/i}));
    expect(screen.getByTestId("message-bubble-two")).toHaveTextContent("/work/docs/two.md");
    expect(scroll).toHaveBeenCalled();
  } finally {HTMLElement.prototype.scrollIntoView=orig;}
});

it("splits at the first unread request and uses the collapsed group edge for member watermarks", () => {
  const {container}=render(pane(chat,{messages:three,firstUnreadMessageId:"two",hasMoreHistory:false}));
  expect(summary()).toHaveTextContent("2");
  const scroller=container.querySelector<HTMLElement>(".chat-pane-messages")!;
  const group=summary().closest<HTMLElement>("[data-approval-members]")!;
  expect(group.previousElementSibling?.id).toBe("chat-unread-divider");
  vi.spyOn(scroller,"getBoundingClientRect").mockReturnValue(new DOMRect(0,0,500,100));
  vi.spyOn(group,"getBoundingClientRect").mockReturnValue(new DOMRect(0,60,300,40));
  expect(findBottomEdgeVisibleMessageId(scroller,three,"chat-message-")).toBe("three");
  expect(scroller.querySelector('[data-message-id="three"]')).toBeNull();
  expect(restoredScrollTop(scroller,{messageId:"three",scrollTop:400,scrollHeight:600,offsetWithinAnchor:3,epoch:0})).toBe(group.offsetTop+3);
});

it("keeps an unresolved reply separate until the authoritative status changes and does not count replays twice", () => {
  const waiting=approval("three",{status:"submitted",decision:"allow_once"});
  const view=render(pane(chat,{messages:[...three.slice(0,2),waiting]}));
  expect(summary()).toHaveTextContent("2");
  expect(screen.getByTestId("message-bubble-three")).toBeInTheDocument();
  fireEvent.click(summary());
  for (let n=0;n<2;n++) {
    view.rerender(pane(chat,{messages:[...three]}));
    expect(summary()).toHaveTextContent("3");
    expect(screen.getAllByTestId("permission-card")).toHaveLength(3);
  }
});

it("reconciles an idempotent POST by original request ID without overwriting a prior device's note", async () => {
  const pending=approval("late",{status:"pending",decision:undefined,options:[{id:"deny"}]});
  const settled=approval("late",{decision:"deny",decision_reason:"Existing note"});
  const load=vi.fn().mockResolvedValue(settled);
  const onApprovalConfirmed=vi.fn();
  const post=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({
    status:"resolved", request_id:"req-late", decision:"deny", decided_by:"owner"
  }));
  try {
    render(pane(chat,{messages:[pending],historyProcess:{accountId:"u1",revision:0,load},onApprovalConfirmed}));
    fireEvent.click(screen.getByTestId("permission-reason-toggle"));
    fireEvent.change(screen.getByTestId("permission-reason-input"),{target:{value:"Late local note"}});
    fireEvent.click(screen.getByRole("button",{name:"Deny"}));
    await waitFor(()=>expect(onApprovalConfirmed).toHaveBeenCalledOnce());
    expect(onApprovalConfirmed).toHaveBeenCalledWith("late",settled.permission_requests![0]);
    expect(screen.queryByText("Late local note")).toBeNull();
  } finally {post.mockRestore()}
});

it("keeps the live reading bookmark between consecutive approvals while browsing history", async () => {
  const options = {firstUnreadMessageId:null, hasMoreHistory:false};
  const {container, rerender} = render(pane(chat, {...options, messages:three.slice(0,2)}));
  const scroller = container.querySelector<HTMLElement>(".chat-pane-messages")!;
  Object.defineProperties(scroller, {clientHeight:{value:300}, scrollHeight:{value:900}});
  fireEvent.wheel(scroller, {deltaY:-100});
  rerender(pane(chat, {...options, messages:three}));
  const divider = await screen.findByTestId("chat-unread-divider");
  expect(summary()).toHaveTextContent("2");
  expect(divider.nextElementSibling).toContainElement(screen.getByTestId("message-bubble-three"));
  rerender(pane(chat, {...options, messages:[...three, approval("four")]}));
  expect(screen.getAllByTestId("chat-unread-divider")).toHaveLength(1);
  expect(divider.nextElementSibling).toHaveAttribute("data-message-id", "three");
  expect(screen.getAllByTestId("approval-group-toggle")).toHaveLength(2);
});
