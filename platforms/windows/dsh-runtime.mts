import { WindowsElectronRuntime } from "./claude-runtime.mjs";
import { ContractError } from "../../contracts/manager.mjs";
import type { ClaudeRuntimeObservation, ClaudeRuntimePort } from "../../core/ports/claude.mjs";
import { dshProcess, type DshTarget } from "./dsh-process.mjs";
import { needsWindowSkin, WorkBuddyWindowSkin } from "./workbuddy-window.mjs";

export class WindowsDshRuntime extends WindowsElectronRuntime {
  private preparing: Promise<boolean> | null = null;
  private readinessDeadline = 0;
  private windowSkin?: WorkBuddyWindowSkin;
  constructor(root: string, private readonly dshTarget: DshTarget = "dsh") { super(root, dshTarget); }
  private get dshLabel(): string { return this.config.label; }
  private get dshPrefix(): string { return this.config.prefix; }
  private get workBuddy(): boolean { return this.dshTarget === "workbuddy" || this.dshTarget === "workbuddy-ai"; }

  protected override async connect(): Promise<ClaudeRuntimeObservation | null> {
    // A status probe must join preparation rather than connect to the process
    // that is being replaced and publish that stale session afterwards.
    if (this.preparing) await this.preparing;
    return this.connectForSkin();
  }

  private async connectForSkin(): Promise<ClaudeRuntimeObservation | null> {
    const connection = await super.connect();
    if (!this.workBuddy) return connection;
    const executable = this.application?.executable ?? (this.installations.length === 1 ? this.installations[0] : undefined);
    if (connection && executable && await needsWindowSkin(executable)) {
      this.windowSkin ??= new WorkBuddyWindowSkin(this.root, this.dshTarget, this.config);
      return this.windowSkin.inspect(this.application, connection);
    }
    delete this.windowSkin;
    if (!connection) return null;
    if (connection.diagnostics.some(item => item.code === `${this.dshPrefix}_NOT_RUNNING`) && this.installations.length !== 1) {
      const message = this.installations.length === 0
        ? `No registered ${this.dshLabel} installation was found.`
        : `Expected one registered ${this.dshLabel} installation before starting it.`;
      return { ...connection, diagnostics: [{ code: `${this.dshPrefix}_INSTALLATION_REQUIRED`, message }] };
    }
    // Ordinary close only hides the client to the system tray.
    if (connection.diagnostics.some(item => [`${this.dshPrefix}_DEBUGGER_REQUIRED`, `${this.dshPrefix}_DEBUGGER_UNVERIFIED`].includes(item.code))) {
      return { ...connection, diagnostics: [{ code: `${this.dshPrefix}_EXIT_REQUIRED`, message: `Save your work, quit ${this.dshLabel} from the system tray, then apply the skin again.` }] };
    }
    return connection;
  }

  prepareApply(): Promise<boolean> {
    if (this.preparing) return this.preparing;
    const job = this.prepare();
    this.preparing = job;
    void job.finally(() => { if (this.preparing === job) this.preparing = null; }).catch(() => {});
    return job;
  }

  private async prepare(): Promise<boolean> {
    // Leave room for the existing startup configuration and apply evaluations
    // within the manager client's one-minute request deadline.
    this.readinessDeadline = Date.now() + (this.dshTarget === "antigravity" ? 50000 : 35000);
    const connection = await this.beforeDeadline(this.connectForSkin());
    if (!connection || connection.connection === "connected") return false;
    if (!connection.diagnostics.some(item => [`${this.dshPrefix}_NOT_RUNNING`, `${this.dshPrefix}_DEBUGGER_REQUIRED`, `${this.dshPrefix}_DEBUGGER_UNVERIFIED`].includes(item.code))) {
      throw new ContractError("RUNTIME_UNAVAILABLE", connection.diagnostics[0]?.message ?? `${this.dshLabel} main process debugger is unavailable.`, true);
    }
    const app = this.application;
    let executable = app?.executable;
    if (!app && this.workBuddy) {
      // The inventory just identified a single launcher. The prepare action
      // rechecks both the installation and the process before launching it.
      executable = this.installations[0]!;
    } else if (!app) {
      const fresh = await dshProcess(this.root, "inventory", undefined, this.readinessDeadline - Date.now(), this.dshTarget);
      if (fresh.applications.length) throw new ContractError("RUNTIME_CHANGED", `${this.dshLabel} process changed before preparation; retry applying the skin.`, true);
      if (fresh.installations.length !== 1) throw new ContractError("RUNTIME_UNAVAILABLE", `Expected one registered ${this.dshLabel} installation before starting it.`);
      executable = fresh.installations[0]!;
    }
    const windowMode = !!this.windowSkin;
    await dshProcess(this.root, windowMode ? "launch-window" : "prepare", { executable: executable!, pid: app?.pid ?? 0, startTime: app?.startTime ?? "0" }, this.readinessDeadline - Date.now(), this.dshTarget);
    while (Date.now() < this.readinessDeadline) {
      const pending = await this.beforeDeadline(windowMode ? this.connectForSkin() : super.connect());
      if (!pending || pending.connection === "connected") return true;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (windowMode) throw new ContractError("TIMEOUT", this.config.pageRequired, true);
    throw new ContractError("TIMEOUT", `${this.dshLabel} started, but its main process debugger did not become ready.`, true);
  }

  private beforeDeadline<T>(job: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ContractError("TIMEOUT", `${this.dshLabel} preparation timed out; retry applying the skin.`, true)), Math.max(0, this.readinessDeadline - Date.now()));
      job.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
  }

  override async apply(payload: Parameters<ClaudeRuntimePort["apply"]>[0], options?: Parameters<ClaudeRuntimePort["apply"]>[1]): Promise<ClaudeRuntimeObservation> {
    if (this.preparing) await this.preparing;
    if (this.windowSkin) {
      if (!this.application) throw new ContractError("RUNTIME_UNAVAILABLE", this.config.pageRequired, true);
      return this.windowSkin.apply(this.application, payload, !!options?.playStartup, options?.refreshOnly);
    }
    if (options?.playStartup) {
      while (true) {
        const observed = await this.beforeDeadline(super.inspect());
        if (!observed.diagnostics.some(item => item.code === `${this.dshPrefix}_PAGE_REQUIRED`)) {
          if (observed.connection !== "connected") throw new ContractError("RUNTIME_UNAVAILABLE", observed.diagnostics[0]?.message ?? `${this.dshLabel} main process debugger is unavailable.`, true);
          break;
        }
        if (Date.now() >= this.readinessDeadline) throw new ContractError("TIMEOUT", `${this.dshLabel} started, but its main application page did not become ready.`, true);
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    return super.apply(payload, options);
  }

  override async configureStartup(payload: Parameters<ClaudeRuntimePort["configureStartup"]>[0]) {
    if (this.workBuddy) {
      if (!this.windowSkin && !this.application) await this.connect();
      if (this.windowSkin) { this.windowSkin.configureStartup(payload); return {}; }
      // The settings are already saved. A cold launch configures its new session.
      if (!this.application || !this.application.listeners.length) return {};
    }
    return super.configureStartup(payload);
  }

  override async remove() {
    if (this.workBuddy && !this.windowSkin && !this.application) await this.connect();
    return this.windowSkin ? this.windowSkin.remove(this.application) : super.remove();
  }
}
