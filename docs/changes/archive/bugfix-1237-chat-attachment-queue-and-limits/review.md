# bugfix-1237 独立审查记录

## 范围与版本

- Reviewed HEAD: `bb98ca45547cde514231d86bed07433b0e575865`
- Validated At: `bb98ca45547cde514231d86bed07433b0e575865`
- Base: `origin/develop` (`4b4e800b07fefec67fcce6610f487b73691f0cac`)
- 范围：审计项 **R3-06**（取消卡死上传中止与全局 2 并发调度）与 **R3-07**（共享限额契约、前后端上传前置校验与 429 `Retry-After`）。

## 审查结果

| 问题 / 要求 | 能力与范围 | 判断 | 决定性证据 |
|---|---|---|---|
| 共享附件限额单一真相与生成校验 | `change-code-review`，`packages/product-contracts` + `NativeHTTPValidation.js` | pass | `pnpm --filter @nano/product-contracts build`、`pnpm --filter @nano/product-contracts typecheck`、`pnpm exec tsx scripts/generate-client-contracts.ts --check` 全部通过；`MAX_MESSAGE_ATTACHMENTS`、`MAX_IMAGE_BYTES`、`MAX_FILE_BYTES`、`MAX_CONCURRENT_ATTACHMENT_UPLOADS` 与 `resolveAttachmentUploadByteLimit` 由服务端与前端共用。 |
| IM 服务端 `Content-Length` 预检与 429 `Retry-After` | `change-code-review`，`apps/im-server` | pass | `pnpm --filter @nano/im-server... build` 通过；`apps/im-server/tests/media.test.ts`、`media-quota.test.ts`、`media-upload-limits.test.ts`（11/11）及 `message-attempts.test.ts`、`message-replies.test.ts`（13/13）全部通过，验证超限/0 字节在入槽和落盘前返回 413/400，且 429 并发限流附带 `Retry-After: 2`。 |
| 客户端 2 并发可中止上传队列与前置校验 | `change-code-review`，`src/IM/frontend` | pass | `src/IM/frontend` `npx tsc -b --noEmit` 通过；`attachment-upload-queue.test.tsx`、`use-attachment-upload.test.ts`、`message-pane-attachments.test.tsx`、`thread-column.test.tsx`、`thread-chat-parity.test.tsx`、`message-pane-composer-draft.test.tsx`（6 文件 57/57）及额外 5 组 composer/dropzone 回归（29/29）全部通过。 |
| 源码体积、归档与五端对齐门禁 | `change-code-review`，仓库门禁 | pass | `scripts/check_source_size.py` 阻断 0 份；新增测试文件均 <= 400 行（237 / 382 行）；`check_change_unit_archived.py` 与 `check_platform_parity.py` 全部通过。 |

## Findings 与关闭

- 无未关闭缺陷。
- 已更新 `src/IM/frontend/src/features/chat/components/message-pane-attachments.test.tsx` 中依赖旧“单批次 1 并发”假设的 2 条用例，使其在全局 2 并发调度下继续验证队列等待、原地重试与防复活保证。
- 已同步执行 `scripts/generate-client-contracts.ts` 更新 `src/IM/ios/NanoIM/Resources/NativeHTTPValidation.js` 以通过客户端契约新鲜度门禁。

## 流程收口

- 总评: Approved
- 开放问题: 无
