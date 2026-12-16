import type { PermittedEventLegs } from '../commands/send.ts';
import type { WalkLeg } from './walk-cascade.ts';

/** A read-only prediction of the first eligible leg, never a successful delivery claim. */
export type DeliveryReach = WalkLeg | 'unknown';

export function reachFromPlan(plan: PermittedEventLegs, socketUsable: boolean): { reach: DeliveryReach; reason?: string } {
  if (plan.walk === undefined || plan.candidates === undefined) {
    return { reach: 'unknown', reason: plan.why ?? 'the receiving delivery plan could not be read' };
  }
  const first = plan.candidates.find(row => row.eligible === true && plan.walk!.includes(row.leg)
    && (row.leg !== 'socket' || socketUsable));
  return first === undefined
    ? { reach: 'unknown', reason: 'the resolved delivery plan has no eligible leg' }
    : { reach: first.leg };
}
