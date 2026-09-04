import { z } from "zod";

export const LOCAL_CAPABILITIES = [
  "local.echo",
  "local.system_info",
  "local.files.list",
  "local.files.read",
  "local.files.write",
  "local.clipboard.read",
  "local.clipboard.write",
  "local.notification",
] as const;

export type LocalCapability = (typeof LOCAL_CAPABILITIES)[number];

const deviceId = z.string().uuid();
const relativePath = z.string().trim().min(1).max(1_000);

export const LocalEchoToolInput = z.object({
  deviceId,
  value: z.unknown(),
});

export const LocalSystemInfoToolInput = z.object({ deviceId });

export const LocalFilesListToolInput = z.object({
  deviceId,
  path: relativePath.optional(),
});

export const LocalFilesReadToolInput = z.object({
  deviceId,
  path: relativePath,
});

export const LocalFilesWriteToolInput = z.object({
  deviceId,
  path: relativePath,
  content: z.string().max(256 * 1024),
  mode: z.enum(["create", "overwrite"]).default("create"),
});

export const LocalClipboardReadToolInput = z.object({ deviceId });

export const LocalClipboardWriteToolInput = z.object({
  deviceId,
  content: z.string().max(128 * 1024),
});

export const LocalNotificationToolInput = z.object({
  deviceId,
  title: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(2_000),
});

export const LocalEchoActionInput = z.object({ value: z.unknown() });
export const LocalSystemInfoActionInput = z.object({});
export const LocalFilesListActionInput = z.object({
  path: relativePath.default("."),
});
export const LocalFilesReadActionInput = z.object({ path: relativePath });
export const LocalFilesWriteActionInput = z.object({
  path: relativePath,
  content: z.string().max(256 * 1024),
  mode: z.enum(["create", "overwrite"]).default("create"),
});
export const LocalClipboardReadActionInput = z.object({});
export const LocalClipboardWriteActionInput = z.object({
  content: z.string().max(128 * 1024),
});
export const LocalNotificationActionInput = z.object({
  title: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(2_000),
});