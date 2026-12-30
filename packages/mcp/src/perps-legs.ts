/**
 * What an open whose own order landed while Hyperliquid refused a take-profit or stop-loss leg of
 * the same action says. Both paths that submit an open (`candle_perps_open`, and the CLI's own open,
 * which `candle mcp` runs for an agent wallet) answer it in these words, never as a refused open, so the caller attaches
 * the leg instead of opening again. The SDK reports the same legs as `landed` and `refusedLegs`.
 */
import type { HyperliquidLandedOpen } from "./hyperliquid"

/**
 * What an open whose leg was refused says, in words both clients print. An order that rests has
 * made no position yet, and tpsl is refused until there is one, so it is told to attach the leg
 * once any of the order fills, or to cancel the order.
 */
export function hyperliquidRefusedLegsMessage(coin: string, partial: HyperliquidLandedOpen): string {
  const legs = partial.refused.map((leg) => leg.leg).join(" and ")
  const reasons = partial.refused.map((leg) => `${leg.leg}: ${leg.error}`).join("; ")
  if (partial.landed === "filled")
    return `The open landed: its order filled on Hyperliquid. Hyperliquid refused its ${legs} (${reasons}), so the ${coin} position has no ${legs} from this order. Do not open it again; attach the ${legs} with candle perps tpsl (candle_perps_tpsl).`
  const one = partial.refused.length === 1
  const unprotected = partial.refused.some((leg) => leg.leg === "stop-loss")
    ? `Any fill is unprotected until ${one ? "it is" : "they are"} attached`
    : `Any fill has no take-profit until it is attached`
  return `The open landed: its order rests on the book on Hyperliquid with no ${legs}. Hyperliquid refused its ${legs} (${reasons}). ${unprotected}: attach ${one ? "it" : "them"} with candle perps tpsl (candle_perps_tpsl) once any of the order fills, since tpsl is refused while there is no ${coin} position, or cancel the order with candle perps cancel (candle_perps_cancel). Do not open it again.`
}
