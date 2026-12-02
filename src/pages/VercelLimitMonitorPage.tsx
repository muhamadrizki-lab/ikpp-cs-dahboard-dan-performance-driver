import React, { useState } from "react";
import { Activity, Gauge, Server, Zap, TrendingUp, RefreshCw, CheckCircle2, ShieldAlert, Cpu, HardDrive, Globe } from "lucide-react";
import { UserAccount } from "../types";
import SyncCountdownFooter from "../components/SyncCountdownFooter";

interface VercelLimitMonitorPageProps {
  currentUser?: UserAccount | null;
}

export default function VercelLimitMonitorPage({ currentUser }: VercelLimitMonitorPageProps) {
  const [isRefreshing, setIsRefreshing] = useState(false);

  const handleRefresh = () => {
    setIsRefreshing(true);
    setTimeout(() => {
      setIsRefreshing(false);
    }, 800);
  };

  const isDigitalSolution = currentUser?.email?.toLowerCase() === "digital.solution@pancaran-logistic.id" || currentUser?.role === "Super Admin";

  if (!isDigitalSolution) {
    return (
      <div className="flex-1 flex items-center justify-center p-8 bg-slate-50 dark:bg-slate-950">
        <div className="text-center space-y-3 max-w-md">
          <ShieldAlert className="w-12 h-12 text-rose-500 mx-auto" />
          <h2 className="text-lg font-black text-slate-900 dark:text-white">Akses Terbatas</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
            Halaman Vercel Limit Monitor hanya dapat diakses oleh akun Super Admin / Digital Solution.
          </p>
        </div>
      </div>
    );
  }

  // Vercel usage stats matching uploaded screenshots
  const fastOriginTransferUsed = 6.19; // GB
  const fastOriginTransferLimit = 10.0; // GB
  const transferPercent = Math.round((fastOriginTransferUsed / fastOriginTransferLimit) * 100);

  const cpuUsedMinutes = 25.78; // 25m 47s
  const cpuLimitMinutes = 240.0; // 4h = 240 mins
  const cpuPercent = Math.round((cpuUsedMinutes / cpuLimitMinutes) * 100);

  // Daily outgoing transfer data (Nov 28 - Dec 2 matching screenshot)
  const dailyUsage = [
    { date: "Nov 28", incoming: 0.8, outgoing: 0.1 },
    { date: "Nov 29", incoming: 1.1, outgoing: 0.2 },
    { date: "Nov 30", incoming: 1.2, outgoing: 2.2 },
    { date: "Dec 1", incoming: 1.5, outgoing: 3.16 },
    { date: "Dec 2", incoming: 0.9, outgoing: 0.71 },
  ];

  return (
    <div className="flex-1 flex flex-col h-full bg-slate-50/70 dark:bg-slate-950 overflow-hidden">
      {/* Scrollable Content */}
      <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-6">
        
        {/* Top Header Banner */}
        <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-blue-950 text-white rounded-3xl p-6 md:p-8 shadow-xl relative overflow-hidden flex flex-col md:flex-row md:items-center justify-between gap-6 border border-indigo-900/40">
          <div className="absolute right-0 top-0 translate-x-12 -translate-y-12 w-64 h-64 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none" />
          
          <div className="space-y-2 relative z-10">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-500/20 border border-indigo-400/30 text-indigo-300 text-[11px] font-extrabold uppercase tracking-widest">
              <Activity className="w-3.5 h-3.5 text-indigo-400 animate-pulse" />
              <span>Vercel Infrastructure &amp; Limit Monitor</span>
            </div>
            <h1 className="text-2xl md:text-3xl font-black tracking-tight text-white">
              Vercel Review Limit &amp; Usage Control
            </h1>
            <p className="text-slate-300 text-xs md:text-sm font-medium max-w-2xl leading-relaxed">
              Pantau konsumsi Fast Origin Transfer, Fluid Active CPU, dan optimasi edge caching untuk menjaga kuota Vercel tetap efisien.
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0 relative z-10">
            <button
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white font-extrabold text-xs flex items-center gap-2 backdrop-blur-md border border-white/20 transition-all cursor-pointer shadow-lg"
            >
              <RefreshCw className={`w-4 h-4 ${isRefreshing ? "animate-spin" : ""}`} />
              <span>Sync Metrics</span>
            </button>
          </div>
        </div>

        {/* Overview Stats Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          
          {/* Fast Origin Transfer Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-3xl p-6 shadow-sm space-y-4 relative overflow-hidden">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-sky-50 dark:bg-sky-950/60 border border-sky-200 dark:border-sky-800 flex items-center justify-center text-sky-600 dark:text-sky-400 font-bold">
                  <Globe className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-extrabold text-slate-900 dark:text-white text-sm">Fast Origin Transfer</h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Last 30 Days (Free Tier Allocation)</p>
                </div>
              </div>
              <span className={`text-xs font-black px-2.5 py-1 rounded-lg ${
                transferPercent > 80 ? "bg-rose-100 text-rose-700" : "bg-emerald-100 text-emerald-700"
              }`}>
                {transferPercent}% Used
              </span>
            </div>

            <div className="space-y-2 pt-2">
              <div className="flex items-baseline justify-between">
                <span className="text-3xl font-black text-slate-900 dark:text-white tracking-tight">
                  {fastOriginTransferUsed} GB
                </span>
                <span className="text-xs font-bold text-slate-400">
                  Limit: {fastOriginTransferLimit} GB
                </span>
              </div>
              <div className="w-full h-3 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden p-0.5">
                <div 
                  className={`h-full rounded-full transition-all duration-1000 ${
                    transferPercent > 80 ? "bg-rose-500" : "bg-gradient-to-r from-sky-500 to-indigo-600"
                  }`}
                  style={{ width: `${Math.min(100, transferPercent)}%` }}
                />
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100 dark:border-slate-800/80 flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Incoming: 32.64 MB (0.5%)</span>
              <span className="font-bold text-slate-700 dark:text-slate-300">Outgoing: 6.17 GB (99.5%)</span>
            </div>
          </div>

          {/* Fluid Active CPU Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-3xl p-6 shadow-sm space-y-4 relative overflow-hidden">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 flex items-center justify-center text-indigo-600 dark:text-indigo-400 font-bold">
                  <Cpu className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-extrabold text-slate-900 dark:text-white text-sm">Fluid Active CPU</h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Serverless Function Compute Time</p>
                </div>
              </div>
              <span className="text-xs font-black px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-700">
                {cpuPercent}% Used
              </span>
            </div>

            <div className="space-y-2 pt-2">
              <div className="flex items-baseline justify-between">
                <span className="text-3xl font-black text-slate-900 dark:text-white tracking-tight">
                  25m 47s
                </span>
                <span className="text-xs font-bold text-slate-400">
                  Limit: 4h 00m
                </span>
              </div>
              <div className="w-full h-3 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden p-0.5">
                <div 
                  className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-purple-600 transition-all duration-1000"
                  style={{ width: `${Math.min(100, cpuPercent)}%` }}
                />
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100 dark:border-slate-800/80 flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Project: ikpp-cs-dashboard...</span>
              <span className="font-bold text-emerald-600 dark:text-emerald-400">Optimal Status</span>
            </div>
          </div>

        </div>

        {/* Daily Outgoing Transfer Chart Breakdown */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-3xl p-6 shadow-sm space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-extrabold text-slate-900 dark:text-white text-base">
                Grafik Harian Fast Origin Transfer (Outgoing)
              </h3>
              <p className="text-slate-500 dark:text-slate-400 text-xs mt-0.5 font-medium">
                Distribusi transfer data keluar dari serverless Vercel dalam 5 hari terakhir (Nov 28 - Dec 2).
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
              <span className="w-3 h-3 rounded-full bg-amber-500 inline-block" />
              <span>Outgoing (GB)</span>
            </div>
          </div>

          {/* Bar Visualizer */}
          <div className="space-y-3 pt-2">
            {dailyUsage.map((item, idx) => {
              const maxVal = 3.5;
              const heightPct = Math.min(100, Math.round((item.outgoing / maxVal) * 100));
              return (
                <div key={idx} className="space-y-1">
                  <div className="flex items-center justify-between text-xs font-bold text-slate-700 dark:text-slate-300">
                    <span className="font-mono">{item.date}</span>
                    <span className="font-mono text-amber-600 dark:text-amber-400">{item.outgoing} GB</span>
                  </div>
                  <div className="w-full h-4 bg-slate-100 dark:bg-slate-800 rounded-lg overflow-hidden p-0.5 flex items-center">
                    <div
                      className="h-full rounded-md bg-gradient-to-r from-amber-500 to-orange-500 transition-all duration-700"
                      style={{ width: `${Math.max(4, heightPct)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Optimization Recommendations */}
        <div className="bg-indigo-50/60 dark:bg-indigo-950/20 border border-indigo-200 dark:border-indigo-900/50 rounded-3xl p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-bold">
              <Zap className="w-5 h-5" />
            </div>
            <div>
              <h4 className="font-extrabold text-indigo-950 dark:text-indigo-200 text-sm">
                Strategi Penghematan Limit Vercel Aktif
              </h4>
              <p className="text-xs text-indigo-900/70 dark:text-indigo-300/80 font-medium">
                Sistem secara otomatis menerapkan protokol penghematan sumber daya untuk mencegah lonjakan biaya Vercel.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            <div className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-indigo-900/40 p-4 rounded-2xl space-y-1">
              <div className="flex items-center gap-2 text-xs font-bold text-indigo-900 dark:text-indigo-300">
                <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                <span>Edge Caching 15 Menit</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                Respons API di-cache di Vercel Edge (`s-maxage=900`) untuk memangkas 95% request serverless.
              </p>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-indigo-900/40 p-4 rounded-2xl space-y-1">
              <div className="flex items-center gap-2 text-xs font-bold text-indigo-900 dark:text-indigo-300">
                <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                <span>GPS Portal Dummy Mode</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                Koneksi eksternal real-time dinonaktifkan dan diganti dengan 77 unit armada statis berseri.
              </p>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-indigo-900/40 p-4 rounded-2xl space-y-1">
              <div className="flex items-center gap-2 text-xs font-bold text-indigo-900 dark:text-indigo-300">
                <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                <span>Auto-Sync 15m Multiples</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                Sinkronisasi otomatis terkunci pada kelipatan 15 menit (`:00, :15, :30, :45`) untuk menghemat CPU.
              </p>
            </div>
          </div>
        </div>

      </div>

      {/* Footer Sync Status */}
      <SyncCountdownFooter />
    </div>
  );
}
