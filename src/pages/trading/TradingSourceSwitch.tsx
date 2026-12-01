import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "../../lib/utils.ts";
import { useDrillStore } from "../../services/drill/store.ts";
import { fetchIbkrBrokerAccounts, isIbkrSymbol } from "../../services/ibkr/broker.ts";
import { useTradingStore } from "../../services/store.tsx";
import { toast } from "../../services/toast.ts";
import { type TradingSource, useTradingSourceStore } from "../../services/trading-source.ts";

const SOURCE_OPTIONS: { value: TradingSource; label: string }[] = [
  { value: "sim", label: "模拟训练" },
  { value: "ibkr", label: "IBKR 接口" },
];

const IBKR_DEFAULT_SYMBOL = "MES";
const SIM_DEFAULT_SYMBOL = "BTCUSD";

const TONE = {
  sim: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  connected: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  disconnected: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  pending: "border-border bg-secondary/40 text-muted-foreground",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Switches the trading terminal between the simulated training account and the
 * IBKR paper account, and shows which one is currently in use.
 */
export function TradingSourceSwitch() {
  const source = useTradingSourceStore((s) => s.source);
  const setSource = useTradingSourceStore((s) => s.setSource);
  const drillAccountId = useDrillStore((s) => s.accountId);
  const queryClient = useQueryClient();
  const broker = useQuery({
    queryKey: ["ibkr", "broker-accounts"],
    queryFn: fetchIbkrBrokerAccounts,
    retry: false,
    refetchInterval: 15_000,
  });

  async function switchTo(next: TradingSource) {
    if (next === source) return;
    if (next === "ibkr") useDrillStore.getState().reset();
    setSource(next);
    queryClient.invalidateQueries();
    try {
      await Promise.all([
        useTradingStore.getState().loadSymbols(),
        useTradingStore.getState().loadAccounts(),
      ]);
    } catch (error) {
      toast.error("切换失败", errorMessage(error));
    }
    const { selectedSymbol, symbols, setSelectedSymbol } = useTradingStore.getState();
    if (next === "ibkr" && !isIbkrSymbol(selectedSymbol)) setSelectedSymbol(IBKR_DEFAULT_SYMBOL);
    if (next === "sim" && isIbkrSymbol(selectedSymbol)) {
      setSelectedSymbol(symbols[0]?.name ?? SIM_DEFAULT_SYMBOL);
    }
    queryClient.invalidateQueries();
  }

  const ibkrAccountId = broker.data?.[0]?.id;
  let status: { text: string; tone: string; title?: string };
  if (source === "sim") {
    status = {
      text: drillAccountId
        ? `正在使用：模拟训练账户 · ${drillAccountId}`
        : "正在使用：模拟训练账户",
      tone: TONE.sim,
    };
  } else if (broker.isError) {
    status = {
      text: "正在使用：IBKR 接口 · 未连接",
      tone: TONE.disconnected,
      title: errorMessage(broker.error),
    };
  } else if (broker.isSuccess && ibkrAccountId) {
    status = { text: `正在使用：IBKR 接口 · ${ibkrAccountId} · 已连接`, tone: TONE.connected };
  } else if (broker.isSuccess) {
    status = {
      text: "正在使用：IBKR 接口 · 无纸面账户",
      tone: TONE.disconnected,
      title: "IBKR 中没有 DU 开头的纸面账户",
    };
  } else {
    status = { text: "正在使用：IBKR 接口 · 检测中…", tone: TONE.pending };
  }

  return (
    <div className="flex items-center gap-1.5 shrink-0">
      <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
        {SOURCE_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={source === option.value}
            onClick={() => void switchTo(option.value)}
            className={cn(
              "px-1.5 py-0.5 rounded text-[10px] font-medium transition-all",
              source === option.value
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:bg-secondary/80 hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
      <span
        title={status.title}
        className={cn(
          "px-1.5 py-0.5 rounded border text-[10px] font-medium whitespace-nowrap",
          status.tone,
        )}
      >
        {status.text}
      </span>
    </div>
  );
}
