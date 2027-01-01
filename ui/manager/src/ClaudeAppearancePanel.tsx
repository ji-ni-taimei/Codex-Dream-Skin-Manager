import { applicationNames } from "./ApplicationTarget";
import { useEffect, useState } from "react";
import type { AppearanceSnapshot, AppearanceTarget, AppearanceMutationMethod, HelloResult, ThemeDetails, ThemeParameters, ThemeSummary } from "../../../contracts/manager.mjs";
import type { ManagerClient } from "./client";
import { useMessage, useText } from "./desktop";
import { ThemeDetailsPanel } from "./ThemeDetailsPanel";
import { emptyParameters } from "./preview-model";
import { diagnosticMessage } from "./ui-message";
import { launchLabels, type LaunchState } from "./useClaudeAppearance";

export function AppearancePanel({
  target,
  client,
  hello,
  theme,
  selectedPreview,
  activeTheme,
  snapshot,
  launchState,
  supported,
  busy,
  draftDirty,
  visible,
  onApply,
  onOriginal,
  onControl,
  onRefresh,
  onPoll,
  onEdit,
  onQuickSave,
  onStartupBusy,
}: {
  target: AppearanceTarget;
  client: ManagerClient | null;
  hello: HelloResult | null;
  theme: ThemeDetails | null;
  selectedPreview: ThemeSummary | null;
  activeTheme: ThemeSummary | null;
  snapshot: AppearanceSnapshot | null;
  launchState: LaunchState;
  supported: boolean;
  busy: boolean;
  draftDirty: boolean;
  visible: boolean;
  onEdit(): void;
  onApply(): void;
  onOriginal(action: "files.saveOriginal" | "files.playOriginal" | "files.exportPackage"): void;
  onControl(method: Exclude<AppearanceMutationMethod, "claude.apply" | "dsh.apply" | "dsh-next.apply" | "antigravity.apply" | "workbuddy.apply" | "workbuddy-ai.apply">): void;
  onRefresh(): void;
  onPoll(): Promise<void>;
  onQuickSave?: ((parameters: Partial<ThemeParameters>) => Promise<void>) | undefined;
  onStartupBusy(value: boolean): void;
}) {
  const tr = useText(), msg = useMessage();
  const applied = snapshot?.connection === "connected" && !snapshot.paused && snapshot.renderer === "applied";
  const workBuddy = target === "workbuddy" || target === "workbuddy-ai";
  const windowSkin = snapshot?.diagnostics.find(item => item.code.endsWith("_WINDOW_SKIN"));
  const blocked = launchState === "checking" || launchState === "missing" || launchState === "hidden" ||
    (target === "workbuddy" && !launchState && snapshot?.connection !== "connected");
  const launchLabel = launchState && tr(target === "workbuddy" && launchState === "hidden" ? "已隐藏到托盘" : launchLabels[launchState]);
  const selected = theme ?? selectedPreview;
  const selection = (selected || snapshot?.theme) && JSON.stringify([hello?.backendSessionId, target,
    selected?.ref.source, selected?.ref.id, selected?.revision, snapshot?.theme?.source, snapshot?.theme?.id, snapshot?.themeRevision]);
  const [waiting, setWaiting] = useState<{ selection: string; until: number; action: "apply" | "resume" } | null>(null);
  const [waitExpired, setWaitExpired] = useState(false);
  useEffect(() => setWaitExpired(false), [selection, visible]);
  // Normal status polling pauses when Dream Skin is minimized. Keep only the
  // selected client's explicitly requested wait alive until its deadline.
  useEffect(() => {
    if (!waiting) return;
    setWaitExpired(false);
    const timer = window.setTimeout(() => { setWaiting(null); setWaitExpired(true); }, waiting.until - Date.now());
    const poll = window.setInterval(() => { if (document.hidden) void onPoll(); }, 5000);
    return () => { window.clearTimeout(timer); window.clearInterval(poll); };
  }, [waiting, onPoll]);
  useEffect(() => {
    if (!waiting) return;
    const valid = visible && !busy && supported && waiting.selection === selection && Date.now() < waiting.until;
    if (valid && launchState === "exitRequired") return;
    setWaiting(null);
    if (valid && launchState === "idle") {
      if (waiting.action === "resume") onControl(`${target}.resume`);
      else onApply();
    }
  }, [waiting, selection, visible, busy, supported, launchState, onApply, onControl, target]);
  function waitForExit(action: "apply" | "resume") {
    if (selection) setWaiting({ selection, until: Date.now() + 60000, action });
  }
  const launchDiagnostic = snapshot?.diagnostics.find(item => /_(EXIT_REQUIRED|INSTALLATION_REQUIRED|WINDOW_REQUIRED|PAGE_REQUIRED)$/.test(item.code)) ?? windowSkin;
  const diagnosticHint = launchDiagnostic && launchState !== "connecting" ? msg(diagnosticMessage(launchDiagnostic)) : undefined;
  return (
    <ThemeDetailsPanel
      client={client}
      hello={hello}
      theme={theme}
      selectedPreview={selectedPreview}
      loading={!!selectedPreview && !theme && supported}
      visible={visible}
      busy={busy}
      draftDirty={draftDirty}
      canApply={supported && !blocked}
      onApply={() => {
        if (waiting) setWaiting(null);
        else if (launchState === "exitRequired") waitForExit(theme ? "apply" : "resume");
        else onApply();
      }}
      onOriginal={onOriginal}
      onEdit={onEdit}
      onRefresh={onRefresh}
      onQuickSave={onQuickSave}
      onStartupBusy={onStartupBusy}
      targetControls={{
        application: target,
        windowSkin: !!windowSkin,
        activeTheme,
        activeParameters: snapshot?.parameters ? { ...emptyParameters, ...snapshot.parameters, taskMode: "full" } : null,
        currentName: applied && snapshot.theme
          ? activeTheme?.ref.source === snapshot.theme.source && activeTheme.ref.id === snapshot.theme.id ? activeTheme.name : snapshot.theme.id
          : launchLabel ?? tr(!snapshot ? "状态暂不可用" : snapshot.connection !== "connected" ? "未连接" : snapshot.paused ? "已暂停"
            : workBuddy && snapshot.renderer === "removed" ? "原生面板" : "尚未核验"),
        applyLabel: waiting ? tr("取消等待") : launchState === "connecting" ? tr(launchLabels.connecting)
          : windowSkin && snapshot?.theme && !selected && !blocked ? tr("继续窗口贴肤")
          : windowSkin && theme && !blocked && (!applied || snapshot.theme?.source !== theme.ref.source || snapshot.theme.id !== theme.ref.id)
            ? tr(launchState === "idle" ? "启动并使用窗口贴肤" : "使用窗口贴肤（文字会叠色）")
          : !selection ? undefined : launchState === "exitRequired" ? tr("退出后自动应用")
          : launchState === "idle" ? tr(`启动并应用到 ${applicationNames[target]}`) : blocked ? launchLabel ?? undefined : undefined,
        applyHint: waiting ? tr(waiting.action === "resume"
          ? "请在 1 分钟内从“关于”菜单或系统托盘退出客户端。重新启动后会继续上次的皮肤。"
          : "请在 1 分钟内从“关于”菜单或系统托盘退出客户端。重新启动后会应用所选皮肤。")
          : waitExpired && launchState === "exitRequired" ? tr("等待已超时。请完全退出客户端，然后点击启动并应用。")
          : workBuddy && applied && !windowSkin ? tr("关闭管理器后，皮肤将保留到你完全退出 WorkBuddy。")
          : diagnosticHint,
        paused: snapshot?.paused ?? false,
        applied,
        allowed: action => {
          if (!supported || !hello?.capabilities.methods.includes(`${target}.${action}`)) return false;
          if (!workBuddy) return true;
          if (launchState === "hidden" && windowSkin) return action === "restore" && !!snapshot?.theme;
          if (blocked) return false;
          if (action === "pause") return applied;
          if (action === "resume") return !!snapshot?.theme;
          if (action === "restore") return !!snapshot && snapshot.connection === "connected" && (!!snapshot.theme || snapshot.renderer !== "removed");
          return launchState !== "exitRequired";
        },
        onControl: action => {
          if (action === "resume" && launchState === "exitRequired") {
            if (waiting) setWaiting(null);
            else waitForExit("resume");
          } else onControl(`${target}.${action}`);
        },
        notice: (
          <>
            {snapshot?.diagnostics
              .filter(item => item !== launchDiagnostic && item !== windowSkin && (target === "claude" || !/_(NOT_RUNNING|DEBUGGER_REQUIRED|DEBUGGER_UNVERIFIED)$/.test(item.code)))
              .map((item, index) => (
                <p className="notice" role="status" key={index}>{msg(diagnosticMessage(item))}</p>
              ))}
            {!supported && (
              <p className="muted">
                {hello?.platform === "macos" ? tr("当前管理器未提供此应用的换肤功能。") : tr(target === "claude" ? "Claude Desktop 换肤目前仅支持 Windows。" : `${applicationNames[target]} 换肤目前仅支持 Windows，macOS 暂不支持。`)}
              </p>
            )}
          </>
        ),
      }}
    />
  );
}
