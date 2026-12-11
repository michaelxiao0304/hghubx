import { tr, trDynamic } from "../../shared/i18n";
import { useEffect, useState } from "react";
import { AUTH_EXPIRED_MESSAGE } from "../../shared/api/authFailure";
import { Button } from "../../shared/ui/ios/controls";
import { BufferingIndicator } from "./BufferingIndicator";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { IClose } from "../../shared/ui/icons";

/** A dismissible player notice, leaving navigation and video selection available. */
export function PlaybackFeedback({ error, waiting, status, recoveryKey, delayMs, onSiteAccessResolved, onRetry, onLogin, onNetwork }: {
  error: string; waiting: boolean; status?: string; recoveryKey?: string; delayMs?: number; onSiteAccessResolved?: () => void;
  onRetry: () => void; onLogin?: () => void; onNetwork?: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => { setCollapsed(false); }, [error]);
  if (error) return <div className={`absolute z-30 flex justify-center pointer-events-none ${collapsed ? "inset-x-2 top-2" : "inset-0 items-center px-3 pb-[18%]"}`}>
    <div className="relative max-w-sm rounded-[22px] border border-white/15 bg-[rgba(24,24,28,.92)] px-6 py-5 text-white text-center shadow-2xl pointer-events-auto">
      {collapsed ? <Button className="min-h-11 px-3" onClick={() => setCollapsed(false)}>{tr("playback.showError")}</Button> : <>
        <Button className="absolute right-0 top-0 min-h-11 min-w-11" aria-label={tr("playback.dismissError")} onClick={() => setCollapsed(true)}><IClose size={18} /></Button>
        <h2 className="px-8 text-[15px] font-bold">{tr("feed.videoTemporarilyUnavailable")}</h2>
        <p role="alert" className="mt-3 text-[13px] leading-relaxed break-words">{trDynamic(error)}</p>
      </>}
      <div className="flex flex-wrap items-center justify-center gap-2 mt-2">
        {(error === AUTH_EXPIRED_MESSAGE || error === tr(AUTH_EXPIRED_MESSAGE)) && onLogin && <Button className="min-h-11 px-3" onClick={onLogin}>{tr("account.signInAgain")}</Button>}
        <Button className="min-h-11 px-3" onClick={onRetry}>{tr("common.retry")}</Button>
        {onNetwork && <Button className="min-h-11 px-3" onClick={onNetwork}>{tr("network.settings")}</Button>}
      </div>
      {!collapsed && <ErrorRecoveryActions variant="overlay" compact error={error} onRetry={onRetry} onSiteAccessResolved={onSiteAccessResolved} recoveryKey={recoveryKey} />}
    </div>
  </div>;
  if (!waiting) return null;
  return <div className="absolute inset-0 z-10 flex flex-col gap-3 items-center justify-center pointer-events-none text-white">
    <progress className="sr-only" aria-label={status || tr("playback.loadingVideo")} />
    <BufferingIndicator key={recoveryKey} delayMs={delayMs} />
    {status && <p className="rounded-lg bg-black/70 px-3 py-2 text-[13px] text-center">{status}</p>}
  </div>;
}
