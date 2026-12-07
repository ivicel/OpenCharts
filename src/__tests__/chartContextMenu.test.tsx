import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChartContextMenu } from "../pages/trading/ChartContextMenu.tsx";

function renderMenu(price: number, onQuickOrder = vi.fn()) {
  render(
    <ChartContextMenu
      x={20}
      y={20}
      price={price}
      pipDigits={2}
      symbol="MES"
      tick={{ bid: 5000, ask: 5000.25 }}
      drawingsCount={0}
      indicatorsCount={0}
      onClose={vi.fn()}
      onResetView={vi.fn()}
      onCopyPrice={vi.fn()}
      onQuickOrder={onQuickOrder}
      onOpenObjectTree={vi.fn()}
      onOpenSettings={vi.fn()}
    />,
  );
  return onQuickOrder;
}

describe("ChartContextMenu", () => {
  it("places a buy stop when the clicked price is above the ask", async () => {
    const user = userEvent.setup();
    const onQuickOrder = renderMenu(5001);

    await user.click(screen.getByRole("button", { name: "Buy 1 MES · STOP @ 5001.00" }));

    expect(onQuickOrder).toHaveBeenCalledWith("BUY", "STOP", 5001);
  });

  it("places a sell stop when the clicked price is below the bid", async () => {
    const user = userEvent.setup();
    const onQuickOrder = renderMenu(4999);

    await user.click(screen.getByRole("button", { name: "Sell 1 MES · STOP @ 4999.00" }));

    expect(onQuickOrder).toHaveBeenCalledWith("SELL", "STOP", 4999);
  });
});
