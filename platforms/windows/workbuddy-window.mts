import { spawn } from "node:child_process";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { createConnection } from "node:net";
import { ContractError } from "../../contracts/manager.mjs";
import type { ClaudeRuntimeObservation, ClaudeRuntimePort, ClaudeStartupPayload } from "../../core/ports/claude.mjs";
import type { Application, TargetConfig } from "../electron-appearance.mjs";

// Electron fuse wire v1: sentinel, version, count, ASCII states.
// Read only the published EnableNodeCliInspectArguments flag. No patching,
// speculative launches or probes of the client's unrelated loopback services.
const sentinel = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
const modes = new Map<string, { stamp: string; window: boolean }>();
export async function needsWindowSkin(executable: string): Promise<boolean> {
  const info = await stat(executable);
  const stamp = info.size + ":" + info.mtimeMs;
  const cached = modes.get(executable);
  if (cached?.stamp === stamp) return cached.window;
  const file = await open(executable, "r");
  let window = false;
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let offset = 0; offset < info.size; offset += buffer.length - sentinel.length - 6) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      const index = buffer.subarray(0, bytesRead).indexOf(sentinel);
      if (index < 0 || index + sentinel.length + 6 > bytesRead) continue;
      const base = index + sentinel.length;
      if (buffer[base] === 1 && buffer[base + 1]! >= 4) {
        window = buffer[base + 5] === 48 || buffer[base + 5] === 114; // disabled or removed
        break;
      }
    }
  } finally { await file.close(); }
  modes.set(executable, { stamp, window });
  return window;
}

type Payload = Parameters<ClaudeRuntimePort["apply"]>[0];
type Client = Application & { windowReady?: boolean };

// One drawing process per verified WorkBuddy lifetime. The manager holds no
// lease on it, and never starts a drawing process for a read or refresh.
export class WorkBuddyWindowSkin {
  private startup: ClaudeStartupPayload = { enabled: false, video: null };
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly root: string, private readonly target: string, private readonly config: TargetConfig) {}

  private get unavailable() {
    return new ContractError("RENDERER_UNVERIFIED", `The ${this.config.label} window skin could not be verified. Open its main window and try again.`, true);
  }

  private exchange(pipe: string, command: string): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(pipe);
      let sent = false, reply = "";
      let acknowledgement: Promise<boolean> | undefined;
      const timer = setTimeout(() => { socket.destroy(); reject(this.unavailable); }, 15000);
      socket.once("connect", () => { sent = true; socket.write(command); });
      socket.setEncoding("utf8");
      socket.on("data", data => {
        reply += data;
        if (acknowledgement || reply.length > 65) { socket.destroy(); reject(this.unavailable); }
        else if (reply.endsWith("\n")) {
          // Acknowledge delivery before the Windows server disconnects the pipe.
          if (!/^(?:hidden|removed|[a-f0-9]{64})\n$/.test(reply)) { socket.destroy(); reject(this.unavailable); return; }
          acknowledgement = new Promise(done => socket.write("\n", error => done(!error)));
        }
      });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        // DisconnectNamedPipe can report a read EPIPE before Node dispatches
        // the write callback. Wait for that callback before accepting the reply.
        if (error.code === "EPIPE" && error.syscall === "read" && acknowledgement) return;
        // An interrupted write is never replayed or turned into a second layer.
        if (!sent && error.code === "ENOENT") resolve(null);
        else reject(this.unavailable);
      });
      socket.once("close", async () => {
        if (await acknowledgement) resolve(reply.slice(0, -1));
        else reject(this.unavailable);
        clearTimeout(timer);
      });
    });
  }

  private request(app: Application, body: object, launch = false): Promise<string | null> {
    const job = this.queue.then(async () => {
      const { pid, startTime, executable } = app;
      if (!Number.isSafeInteger(pid) || pid < 1 || !startTime || !/^\d+$/.test(startTime)) throw this.unavailable;
      const pipe = `\\\\.\\pipe\\DreamSkin.Window.${this.target}.${pid}.${startTime}`;
      const command = JSON.stringify({ ...body, target: this.target, pid, startTime, executable }) + "\n";
      const existing = await this.exchange(pipe, command);
      if (existing !== null || !launch) return existing;
      const child = spawn(path.join(this.root, "DreamSkin.exe"), ["--workbuddy-window", this.target, String(pid), startTime],
        { cwd: this.root, windowsHide: true, detached: true, stdio: "ignore" });
      let failed = false;
      child.once("error", () => { failed = true; });
      child.unref();
      const deadline = Date.now() + 5000;
      do {
        await new Promise(resolve => setTimeout(resolve, 50));
        const reply = await this.exchange(pipe, command);
        if (reply !== null) return reply;
      } while (!failed && child.exitCode === null && Date.now() < deadline);
      throw this.unavailable;
    });
    this.queue = job.then(() => {}, () => {});
    return job;
  }

  private observation(revision: string | null): ClaudeRuntimeObservation {
    const diagnostics = [{ code: this.config.prefix + "_WINDOW_SKIN", message: "The overlay tints text. It stays on after you close the manager. Right-click the tray icon to remove it." }];
    if (revision === "hidden") return { connection: "unavailable", renderer: "unavailable", revision: null,
      diagnostics: [{ code: this.config.prefix + "_WINDOW_REQUIRED", message: this.config.pageRequired }, ...diagnostics] };
    return { connection: "connected", renderer: revision ? "applied" : "removed", revision, diagnostics };
  }
  async inspect(app: Client | null, disconnected: ClaudeRuntimeObservation): Promise<ClaudeRuntimeObservation> {
    if (!app) return { ...disconnected, diagnostics: [...disconnected.diagnostics, ...this.observation(null).diagnostics] };
    if (!app.windowReady) return this.observation("hidden");
    const revision = await this.request(app, { action: "inspect" });
    return this.observation(revision === "removed" ? null : revision);
  }
  configureStartup(payload: ClaudeStartupPayload) { this.startup = payload; }
  async apply(app: Application, payload: Payload, playStartup: boolean, refreshOnly = false) {
    if (!payload.mediaFilePath) throw this.unavailable;
    const revision = await this.request(app, {
      action: "apply", revision: payload.revision, file: path.basename(payload.mediaFilePath), parameters: payload.parameters,
      startup: playStartup && this.startup.enabled ? this.startup.video?.mediaFilePath ? path.basename(this.startup.video.mediaFilePath) : "default" : null,
    }, !refreshOnly);
    if (revision === "hidden" || (revision === null && refreshOnly)) return this.observation(revision);
    if (revision !== payload.revision) throw this.unavailable;
    return this.observation(revision);
  }
  async remove(app: Client | null) {
    const reply = app && await this.request(app, { action: "remove" });
    if (reply !== null && reply !== "removed") throw this.unavailable;
    const removed = this.observation(null);
    if (app && !app.windowReady) removed.diagnostics = this.observation("hidden").diagnostics;
    return removed;
  }
}
