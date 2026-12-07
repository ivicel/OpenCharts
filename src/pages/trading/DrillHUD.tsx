import { Eye, EyeOff, Pause, Play, RotateCcw, SkipForward, Square, Target, X } from "lucide-react";
import { cn } from "../../lib/utils.ts";
import { useDrillStore } from "../../services/drill/store.ts";
import { etClock } from "../../services/drill/time.ts";
import { useTradingStore } from "../../services/store.tsx";

const SPEEDS = [1, 2, 5, 10] as const;

function formatPoints(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
}

function formatUsd(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${Math.abs(value).toFixed(0)}`;
}

/**
 * Drill transport bar: new scenario, one-bar-at-a-time stepping, optional
 * auto-play, and the result of the last run.
 *
 * The contract/date stay hidden until the run is finished (trainer's choice:
 * knowing the date lets you remember what happened next).
 */
export function DrillHUD() {
  const session = useDrillStore((s) => s.session);
  const selectedSymbol = useTradingStore((s) => s.selectedSymbol);
  const loading = useDrillStore((s) => s.loading);
  const error = useDrillStore((s) => s.error);
  const playing = useDrillStore((s) => s.playing);
  const speed = useDrillStore((s) => s.speed);
  const synthetic = useDrillStore((s) => s.synthetic);
  const revealIdentity = useDrillStore((s) => s.revealIdentity);
  const history = useDrillStore((s) => s.history);
  const start = useDrillStore((s) => s.start);
  const next = useDrillStore((s) => s.next);
  const play = useDrillStore((s) => s.play);
  const pause = useDrillStore((s) => s.pause);
  const setSpeed = useDrillStore((s) => s.setSpeed);
  const finish = useDrillStore((s) => s.finish);
  const reset = useDrillStore((s) => s.reset);
  const toggleIdentity = useDrillStore((s) => s.toggleIdentity);

  const active = session.status === "active";
  const finished = session.status === "finished";
  const labelSymbol = active ? (session.symbol ?? selectedSymbol) : selectedSymbol;
  const scenario = session.scenario;
  const revealed = scenario ? session.cursor - scenario.anchor : 0;
  const maxReveal = scenario?.forwardBars ?? 0;
  const currentBar = scenario?.bars[session.cursor];
  const last = history[0];

  return (
    <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-cyan-500/10 border border-cyan-500/30 shrink-0">
      <span className="text-cyan-400 text-[10px] font-bold tracking-wider uppercase hidden sm:inline">
        {labelSymbol} 5m 训练
      </span>

      {synthetic && (
        <span
          className="text-[9px] px-1 rounded bg-red-500/20 text-red-400 font-bold"
          title="当前数据集是合成 fixture，只能用于联调，不能用于真实训练"
        >
          合成数据
        </span>
      )}

      {!active && (
        <button
          onClick={() => void start(undefined, selectedSymbol)}
          disabled={loading}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-cyan-500/20 text-cyan-300 hover:bg-cyan-500/30 disabled:opacity-40"
          title="随机抽取一段历史并开始训练"
        >
          <Target className="h-3 w-3" />
          {loading ? "抽取中…" : finished ? "再抽一题" : "新训练"}
        </button>
      )}

      {active && (
        <>
          <button
            onClick={next}
            className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-cyan-500/20 text-cyan-300 hover:bg-cyan-500/30"
            title="揭示下一根 5 分钟 K 线"
          >
            <SkipForward className="h-3 w-3" />
            下一根
          </button>

          <button
            onClick={() => (playing ? pause() : play())}
            className="p-0.5 rounded hover:bg-cyan-500/20 text-cyan-300"
            title={playing ? "暂停" : "自动播放"}
          >
            {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 fill-current" />}
          </button>

          <div className="flex items-center gap-0.5">
            {SPEEDS.map((value) => (
              <button
                key={value}
                onClick={() => setSpeed(value)}
                className={cn(
                  "px-1 py-0.5 rounded text-[10px] font-medium",
                  speed === value
                    ? "bg-cyan-500 text-slate-900"
                    : "text-cyan-300/70 hover:bg-cyan-500/20",
                )}
              >
                {value}×
              </button>
            ))}
          </div>

          <button
            onClick={finish}
            className="p-0.5 rounded hover:bg-red-500/20 text-red-400"
            title="结束本题（按当前价平仓并记录）"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>

          <span className="text-[10px] font-mono text-cyan-300/80 tabular-nums">
            {revealed}/{maxReveal}
          </span>
          {currentBar && (
            <span className="text-[10px] font-mono text-muted-foreground tabular-nums">
              {revealIdentity ? etClock(currentBar.t) : `T+${revealed}`}
            </span>
          )}
        </>
      )}

      {active && session.positionCount > 0 && (
        <span className="text-[10px] text-foreground/80 font-mono">
          {session.positionCount} 笔持仓 · 净 {session.netQuantity > 0 ? "+" : ""}
          {session.netQuantity} 手
        </span>
      )}
      {active && session.pendingOrderCount > 0 && (
        <span className="text-[10px] text-amber-400 font-medium">
          {session.pendingOrderCount} 笔挂单
        </span>
      )}

      {finished && session.result && session.result.side && (
        <span
          className={cn(
            "text-[10px] font-mono font-bold tabular-nums",
            session.result.netPnl >= 0 ? "text-[#0ecb81]" : "text-[#f6465d]",
          )}
          title={`${session.result.outcome} · MFE ${formatPoints(session.result.mfePoints)} / MAE ${formatPoints(session.result.maePoints)}`}
        >
          {formatPoints(
            ((session.result.exitPrice ?? 0) - (session.result.entryPrice ?? 0)) *
              (session.result.side === "LONG" ? 1 : -1),
          )}{" "}
          点 · {formatUsd(session.result.netPnl)}
        </span>
      )}

      <button
        onClick={toggleIdentity}
        className="p-0.5 rounded hover:bg-cyan-500/20 text-cyan-300/70"
        title={revealIdentity ? "隐藏日期与合约" : "揭示日期与合约（训练结束后建议先自己想）"}
      >
        {revealIdentity ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
      </button>

      {revealIdentity && scenario && (
        <span className="text-[10px] font-mono text-muted-foreground">
          {scenario.contract} · {scenario.sessionDay}
        </span>
      )}

      {finished && last && (
        <button
          onClick={() => void start()}
          className="p-0.5 rounded hover:bg-cyan-500/20 text-cyan-300/70"
          title="用新的随机种子再来一题"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
      )}

      {finished && (
        <button
          onClick={reset}
          className="p-0.5 rounded hover:bg-secondary text-muted-foreground"
          title="退出训练模式，回到原来的图表"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}

      {error && (
        <span className="text-[10px] text-red-400 max-w-[220px] truncate" title={error}>
          {error}
        </span>
      )}
    </div>
  );
}
