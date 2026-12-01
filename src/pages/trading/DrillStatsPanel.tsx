import { useMemo } from "react";
import { Trash2 } from "lucide-react";
import { cn } from "../../lib/utils.ts";
import { computeStats } from "../../services/drill/history.ts";
import { useDrillStore } from "../../services/drill/store.ts";
import { etClock } from "../../services/drill/time.ts";
import type { DrillHistoryEntry } from "../../services/drill/types.ts";

function money(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(0)}`;
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "up" | "down" }) {
  return (
    <div className="flex flex-col gap-0.5 px-2 py-1 rounded bg-secondary/60 min-w-[72px]">
      <span className="text-[9px] uppercase tracking-wider text-muted-foreground">{label}</span>
      <span
        className={cn(
          "text-xs font-mono font-semibold tabular-nums",
          tone === "up" && "text-[#0ecb81]",
          tone === "down" && "text-[#f6465d]",
        )}
      >
        {value}
      </span>
    </div>
  );
}

function outcomeLabel(entry: DrillHistoryEntry): string {
  if (entry.outcome === "none") return "未开仓";
  if (entry.outcome === "tp") return "止盈";
  if (entry.outcome === "sl") return "止损";
  if (entry.outcome === "timeout") return "超时";
  return "手动";
}

/**
 * Training log: aggregate stats on top, per-run rows below.
 * Rows are ordered newest-first and survive reloads (localStorage).
 */
export function DrillStatsPanel() {
  const history = useDrillStore((s) => s.history);
  const clearHistory = useDrillStore((s) => s.clearHistory);
  const synthetic = useDrillStore((s) => s.synthetic);
  const stats = useMemo(() => computeStats(history), [history]);

  if (history.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-1 text-muted-foreground text-xs p-4">
        <p>还没有训练记录。</p>
        <p className="text-[11px]">
          点工具栏上的「ES 5m 训练 → 新训练」抽一段历史，逐根推进并交易，结束后这里会出现统计。
        </p>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-border overflow-x-auto shrink-0">
        <Stat label="笔数" value={String(stats.trades)} />
        <Stat label="胜率" value={`${(stats.winRate * 100).toFixed(0)}%`} />
        <Stat
          label="净盈亏"
          value={money(stats.netPnl)}
          tone={stats.netPnl >= 0 ? "up" : "down"}
        />
        <Stat label="期望/笔" value={money(stats.expectancy)} tone={stats.expectancy >= 0 ? "up" : "down"} />
        <Stat label="盈亏比" value={Number.isFinite(stats.profitFactor) ? stats.profitFactor.toFixed(2) : "∞"} />
        <Stat label="均盈利" value={money(stats.avgWin)} tone="up" />
        <Stat label="均亏损" value={money(stats.avgLoss)} tone="down" />
        <Stat label="均持仓" value={`${stats.avgBarsHeld.toFixed(1)} bar`} />
        <Stat label="均MFE" value={`${stats.avgMfePoints.toFixed(2)} 点`} />
        <Stat label="均MAE" value={`${stats.avgMaePoints.toFixed(2)} 点`} tone="down" />
        <Stat label="手续费" value={money(-stats.commission)} tone="down" />
        <button
          onClick={clearHistory}
          className="ml-auto flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive shrink-0"
          title="清空训练记录"
        >
          <Trash2 className="h-3 w-3" />
          清空
        </button>
      </div>

      {synthetic && (
        <div className="px-2 py-1 text-[10px] text-red-400 bg-red-500/10 border-b border-red-500/20 shrink-0">
          当前数据集标记为 FIXTURE（合成数据）——统计只能验证流程，不能当作真实训练成绩。
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto">
        <table className="w-full text-[11px]">
          <thead className="sticky top-0 bg-card text-muted-foreground">
            <tr className="text-left">
              <th className="px-2 py-1 font-medium">时间</th>
              <th className="px-2 py-1 font-medium">合约</th>
              <th className="px-2 py-1 font-medium">方向</th>
              <th className="px-2 py-1 font-medium text-right">手数</th>
              <th className="px-2 py-1 font-medium text-right">开仓</th>
              <th className="px-2 py-1 font-medium text-right">平仓</th>
              <th className="px-2 py-1 font-medium text-right">净盈亏</th>
              <th className="px-2 py-1 font-medium text-right">bar</th>
              <th className="px-2 py-1 font-medium text-right">MFE</th>
              <th className="px-2 py-1 font-medium text-right">MAE</th>
              <th className="px-2 py-1 font-medium">结果</th>
            </tr>
          </thead>
          <tbody>
            {history.map((entry) => (
              <tr key={entry.id} className="border-t border-border/40 hover:bg-secondary/40">
                <td className="px-2 py-1 font-mono text-muted-foreground">
                  {entry.sessionDay} {etClock(entry.anchorTs)}
                </td>
                <td className="px-2 py-1 font-mono">{entry.contract}</td>
                <td
                  className={cn(
                    "px-2 py-1 font-mono",
                    entry.side === "LONG" ? "text-[#0ecb81]" : entry.side === "SHORT" ? "text-[#f6465d]" : "",
                  )}
                >
                  {entry.side ?? "—"}
                </td>
                <td className="px-2 py-1 text-right font-mono">{entry.quantity || "—"}</td>
                <td className="px-2 py-1 text-right font-mono">{entry.entryPrice?.toFixed(2) ?? "—"}</td>
                <td className="px-2 py-1 text-right font-mono">{entry.exitPrice?.toFixed(2) ?? "—"}</td>
                <td
                  className={cn(
                    "px-2 py-1 text-right font-mono font-semibold",
                    entry.netPnl > 0 ? "text-[#0ecb81]" : entry.netPnl < 0 ? "text-[#f6465d]" : "",
                  )}
                >
                  {entry.side ? money(entry.netPnl) : "—"}
                </td>
                <td className="px-2 py-1 text-right font-mono">{entry.barsHeld || "—"}</td>
                <td className="px-2 py-1 text-right font-mono text-muted-foreground">
                  {entry.side ? entry.mfePoints.toFixed(2) : "—"}
                </td>
                <td className="px-2 py-1 text-right font-mono text-muted-foreground">
                  {entry.side ? entry.maePoints.toFixed(2) : "—"}
                </td>
                <td className="px-2 py-1">
                  <span
                    className={cn(
                      "px-1 rounded text-[10px]",
                      entry.outcome === "tp" && "bg-[#0ecb81]/15 text-[#0ecb81]",
                      entry.outcome === "sl" && "bg-[#f6465d]/15 text-[#f6465d]",
                      entry.outcome === "timeout" && "bg-secondary text-muted-foreground",
                      entry.outcome === "manual" && "bg-primary/15 text-primary",
                      entry.outcome === "none" && "text-muted-foreground",
                    )}
                  >
                    {outcomeLabel(entry)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
