import React, { useEffect, useState } from "react";
import { Clock, RefreshCw } from "lucide-react";
import {
  SYNC_CYCLE_UPDATED_EVENT,
  getSyncCycleState,
  triggerGlobalSyncNow,
} from "../lib/clientCache";
import { retainGlobalSyncScheduler } from "../lib/polling";

export function formatCountdownMMSS(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function SyncCountdownText() {
  const [remainingMs, setRemainingMs] = useState(() => getSyncCycleState().remainingMs);

  useEffect(() => {
    const syncState = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setRemainingMs(getSyncCycleState().remainingMs);
    };
    const timer = setInterval(syncState, 1000);
    window.addEventListener(SYNC_CYCLE_UPDATED_EVENT, syncState);
    document.addEventListener("visibilitychange", syncState);
    return () => {
      clearInterval(timer);
      window.removeEventListener(SYNC_CYCLE_UPDATED_EVENT, syncState);
      document.removeEventListener("visibilitychange", syncState);
    };
  }, []);

  return <span className="font-mono tabular-nums">{formatCountdownMMSS(remainingMs)}</span>;
}

function formatClockHHMM(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function SyncCountdownFooter({ className = "" }: { className?: string }) {
  const [state, setState] = useState(() => getSyncCycleState());
  const [isManualSpinning, setIsManualSpinning] = useState(false);

  useEffect(() => {
    const releaseScheduler = retainGlobalSyncScheduler();
    const syncState = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setState(getSyncCycleState());
    };

    const timer = setInterval(syncState, 1000);
    window.addEventListener(SYNC_CYCLE_UPDATED_EVENT, syncState);
    document.addEventListener("visibilitychange", syncState);

    return () => {
      clearInterval(timer);
      window.removeEventListener(SYNC_CYCLE_UPDATED_EVENT, syncState);
      document.removeEventListener("visibilitychange", syncState);
      releaseScheduler();
    };
  }, []);

  const handleSyncNow = () => {
    setIsManualSpinning(true);
    triggerGlobalSyncNow();
    setState(getSyncCycleState());
    setTimeout(() => setIsManualSpinning(false), 900);
  };

  const nextSyncFormatted = formatClockHHMM(state.nextSyncAtMs);
  const lastSyncFormatted = formatClockHHMM(state.lastSyncAtMs);

  return (
    <div className={`w-full flex justify-end pt-3 pb-1 shrink-0 ${className}`}>
      <div
        title="Auto sync serentak setiap menit :05, :15, :25, :35, :45, :55 (hemat Vercel CPU)"
        className="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-xl bg-white/95 dark:bg-slate-900/95 border border-slate-200/90 dark:border-slate-700/80 shadow-xs text-[11px] text-slate-600 dark:text-slate-300"
      >
        <span className="inline-flex items-center gap-1.5 font-semibold">
          <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          <Clock className="w-3.5 h-3.5 text-blue-600 dark:text-sky-400 shrink-0" />
          <span className="text-slate-500 dark:text-slate-400">
            Auto Sync ({nextSyncFormatted}):
          </span>
          <span className="font-mono font-black text-slate-900 dark:text-white tabular-nums">
            {formatCountdownMMSS(state.remainingMs)}
          </span>
        </span>
        <span className="text-slate-300 dark:text-slate-600">•</span>
        <span className="text-[10px] text-slate-400 dark:text-slate-500 font-medium tabular-nums hidden sm:inline">
          Terakhir {lastSyncFormatted} WIB
        </span>
        <button
          type="button"
          onClick={handleSyncNow}
          title="Sinkronkan semua cache data sekarang"
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-100 hover:bg-blue-50 dark:bg-slate-800 dark:hover:bg-slate-700 text-blue-600 dark:text-sky-400 font-bold text-[10px] transition-colors cursor-pointer"
        >
          <RefreshCw className={`w-3 h-3 ${isManualSpinning ? "animate-spin" : ""}`} />
          <span>Sync</span>
        </button>
      </div>
    </div>
  );
}
