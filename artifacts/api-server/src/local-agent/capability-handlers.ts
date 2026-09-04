import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import clipboard from "clipboardy";
import notifier from "node-notifier";
import {
  LOCAL_CAPABILITIES,
  LocalClipboardReadActionInput,
  LocalClipboardWriteActionInput,
  LocalEchoActionInput,
  LocalFilesListActionInput,
  LocalFilesReadActionInput,
  LocalFilesWriteActionInput,
  LocalNotificationActionInput,
  LocalSystemInfoActionInput,
  type LocalCapability,
} from "../modules/local/capabilities";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_CLIPBOARD_BYTES = 128 * 1024;

const isInside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const normalizeRelativePath = (value: string, field: string) => {
  if (value.includes("\0") || path.isAbsolute(value)) {
    throw new Error(`${field} must be a relative path`);
  }
  const segments = value.replaceAll("\\", "/").split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new Error(`${field} must not contain path traversal`);
  }
  return value || ".";
};

async function configuredRoot() {
  const configured = process.env.AGENT_LOCAL_ROOT;
  if (!configured) {
    throw new Error("AGENT_LOCAL_ROOT is not configured");
  }
  const root = await realpath(configured);
  const rootStats = await stat(root);
  if (!rootStats.isDirectory()) {
    throw new Error("AGENT_LOCAL_ROOT must be a directory");
  }
  return root;
}

async function existingPath(relativePath: string) {
  const root = await configuredRoot();
  const candidate = path.resolve(root, normalizeRelativePath(relativePath, "path"));
  if (!isInside(root, candidate)) {
    throw new Error("Path is outside AGENT_LOCAL_ROOT");
  }
  const resolved = await realpath(candidate);
  if (!isInside(root, resolved)) {
    throw new Error("Symlink escape outside AGENT_LOCAL_ROOT is not allowed");
  }
  return { root, candidate: resolved };
}

async function writablePath(relativePath: string) {
  const root = await configuredRoot();
  const normalized = normalizeRelativePath(relativePath, "path");
  const candidate = path.resolve(root, normalized);
  if (!isInside(root, candidate)) {
    throw new Error("Path is outside AGENT_LOCAL_ROOT");
  }

  const parent = path.dirname(candidate);
  const resolvedParent = await realpath(parent);
  if (!isInside(root, resolvedParent)) {
    throw new Error("Symlink escape outside AGENT_LOCAL_ROOT is not allowed");
  }

  let existing;
  try {
    existing = await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing?.isSymbolicLink()) {
    throw new Error("Writing through a symlink is not allowed");
  }
  if (existing) {
    const resolved = await realpath(candidate);
    if (!isInside(root, resolved)) {
      throw new Error("Symlink escape outside AGENT_LOCAL_ROOT is not allowed");
    }
  }
  return { root, candidate, relativePath: path.relative(root, candidate) || "." };
}

async function listFiles(input: unknown) {
  const parsed = LocalFilesListActionInput.parse(input);
  const { root, candidate } = await existingPath(parsed.path);
  const directory = await stat(candidate);
  if (!directory.isDirectory()) throw new Error("path must point to a directory");

  const entries = [];
  for (const entry of await readdir(candidate, { withFileTypes: true })) {
    const entryPath = path.join(candidate, entry.name);
    const safeEntry = await existingPath(path.relative(root, entryPath));
    const entryStats = await stat(safeEntry.candidate);
    entries.push({
      name: entry.name,
      relativePath: path.relative(root, safeEntry.candidate) || ".",
      type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "symlink",
      size: entryStats.size,
      modifiedAt: entryStats.mtime.toISOString(),
    });
  }
  return {
    path: path.relative(root, candidate) || ".",
    entries,
  };
}

async function readFile(input: unknown) {
  const parsed = LocalFilesReadActionInput.parse(input);
  const { root, candidate } = await existingPath(parsed.path);
  const fileStats = await stat(candidate);
  if (!fileStats.isFile()) throw new Error("path must point to a file");
  if (fileStats.size > MAX_FILE_BYTES) {
    throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte read limit`);
  }
  const handle = await open(candidate, "r");
  try {
    const content = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte read limit`);
    }
    if (content.includes("\0")) throw new Error("Only text files are supported");
    return {
      path: path.relative(root, candidate) || ".",
      content,
      size: Buffer.byteLength(content, "utf8"),
    };
  } finally {
    await handle.close();
  }
}

async function writeFile(input: unknown) {
  const parsed = LocalFilesWriteActionInput.parse(input);
  const { candidate, relativePath } = await writablePath(parsed.path);
  const size = Buffer.byteLength(parsed.content, "utf8");
  if (size > MAX_FILE_BYTES) {
    throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte write limit`);
  }

  const flags =
    (parsed.mode === "create" ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL : constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC) |
    (constants.O_NOFOLLOW ?? 0);
  const handle = await open(candidate, flags, 0o600);
  try {
    await handle.writeFile(parsed.content, { encoding: "utf8" });
  } finally {
    await handle.close();
  }
  return { path: relativePath, size, mode: parsed.mode };
}

const platformHasClipboard = () =>
  process.platform === "darwin" ||
  process.platform === "win32" ||
  (process.platform === "linux" &&
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));

const platformHasNotification = () =>
  process.platform === "darwin" ||
  process.platform === "win32" ||
  (process.platform === "linux" &&
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));

async function readClipboard() {
  LocalClipboardReadActionInput.parse({});
  const content = await clipboard.read();
  return { content, size: Buffer.byteLength(content, "utf8") };
}

async function writeClipboard(input: unknown) {
  const parsed = LocalClipboardWriteActionInput.parse(input);
  const size = Buffer.byteLength(parsed.content, "utf8");
  if (size > MAX_CLIPBOARD_BYTES) {
    throw new Error(`Clipboard content exceeds the ${MAX_CLIPBOARD_BYTES}-byte limit`);
  }
  await clipboard.write(parsed.content);
  return { size };
}

async function showNotification(input: unknown) {
  const parsed = LocalNotificationActionInput.parse(input);
  await new Promise<void>((resolve, reject) => {
    notifier.notify(
      { title: parsed.title, message: parsed.message },
      (error) => (error ? reject(error) : resolve()),
    );
  });
  return { delivered: true };
}

export async function getSupportedLocalCapabilities(): Promise<LocalCapability[]> {
  const supported: LocalCapability[] = ["local.echo", "local.system_info"];
  if (process.env.AGENT_LOCAL_ROOT) {
    try {
      await configuredRoot();
      supported.push(
        "local.files.list",
        "local.files.read",
        "local.files.write",
      );
    } catch {
      // Do not advertise file capabilities without a usable configured root.
    }
  }
  if (platformHasClipboard()) {
    supported.push("local.clipboard.read", "local.clipboard.write");
  }
  if (platformHasNotification()) supported.push("local.notification");
  return supported.filter((capability) => LOCAL_CAPABILITIES.includes(capability));
}

export async function executeLocalCapability(
  capability: string,
  input: unknown,
): Promise<unknown> {
  switch (capability) {
    case "local.echo":
      return { value: LocalEchoActionInput.parse(input).value };
    case "local.system_info":
      LocalSystemInfoActionInput.parse(input);
      return {
        platform: process.platform,
        architecture: process.arch,
        hostname: os.hostname(),
      };
    case "local.files.list":
      return listFiles(input);
    case "local.files.read":
      return readFile(input);
    case "local.files.write":
      return writeFile(input);
    case "local.clipboard.read":
      return readClipboard();
    case "local.clipboard.write":
      return writeClipboard(input);
    case "local.notification":
      return showNotification(input);
    default:
      throw new Error(`Unsupported capability: ${capability}`);
  }
}