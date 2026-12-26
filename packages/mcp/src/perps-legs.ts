/**
 * An open whose own order landed while Hyperliquid refused a take-profit or stop-loss leg of the
 * same action. Both clients that submit an open (`candle perps open` and `candle_perps_open`) answer
 * it in these words, never as a refused open, so the caller attaches the leg instead of opening again.
 */
import type { HyperliquidSubmitOutcome } from "./hyperliquid"

/** A take-profit or stop-loss leg of an open that Hyperliquid refused while the open itself landed. */
export interface HyperliquidRefusedLeg {
  leg: "take-profit" | "stop-loss"
  cloid: string | null
  error: string
}

/**
 * An open's own order that filled or rests while a take-profit or stop-loss leg of the same action
 * was refused: Hyperliquid answers one status per order, in the action's order, so the position is
 * open without that leg. Null for any other answer, a leg this cannot name included.
 */
export function hyperliquidLandedWithRefusedLegs(
  action: unknown,
  outcome: HyperliquidSubmitOutcome,
): { landed: "filled" | "resting"; refused: HyperliquidRefusedLeg[] } | null {
  if (outcome.status !== "rejected") return null
  const orders = (action as { type?: unknown; orders?: unknown } | null)?.orders
  if ((action as { type?: unknown }).type !== "order" || !Array.isArray(orders) || orders.length < 2) return null
  if (outcome.legs.length !== orders.length) return null
  const first = outcome.legs[0]
  if (!first || typeof first !== "object") return null
  const landed = "filled" in first ? "filled" : "resting" in first ? "resting" : null
  if (landed === null) return null
  const refused: HyperliquidRefusedLeg[] = []
  for (let i = 1; i < orders.length; i++) {
    const status = outcome.legs[i]
    if (!status || typeof status !== "object" || !("error" in status)) continue
    const order = orders[i] as { c?: unknown; t?: { trigger?: { tpsl?: unknown } } } | null
    const tpsl = order?.t?.trigger?.tpsl
    if (tpsl !== "tp" && tpsl !== "sl") return null
    refused.push({
      leg: tpsl === "tp" ? "take-profit" : "stop-loss",
      cloid: typeof order?.c === "string" ? order.c : null,
      error: String((status as { error: unknown }).error),
    })
  }
  return refused.length > 0 ? { landed, refused } : null
}

/**
 * What an open whose leg was refused says, in words both clients print. An order that rests has
 * made no position yet, and tpsl is refused until there is one, so it is told to attach the leg
 * once any of the order fills, or to cancel the order.
 */
export function hyperliquidRefusedLegsMessage(
  coin: string,
  partial: { landed: "filled" | "resting"; refused: HyperliquidRefusedLeg[] },
): string {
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
