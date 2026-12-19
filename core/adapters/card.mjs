// Product-Card content adapter (core/adapters/card.mjs)
// Thin declarative adapter over the single-core loop: validation + cleanup guard.
import {
  assertDelistAllowed,
  assertQueueItemConsistency,
  checkQueueItemConsistency,
  evaluateDelistEligibility,
} from '../guards.mjs';

export const cardAdapter = {
  contentType: 'card',
  label: '商品卡',
  validateQueueItem({ queueItem, profile, extraRedlines = [] }) {
    return checkQueueItemConsistency(queueItem, profile, '全款式通用', extraRedlines);
  },
  assertQueueItem({ queueItem, profile, extraRedlines = [] }) {
    return assertQueueItemConsistency(queueItem, profile, '全款式通用', extraRedlines);
  },
  evaluateCleanup({ profile, metric, cleanDays, skipCleanDays, mainCardCodes }) {
    return evaluateDelistEligibility({ profile, metric, cleanDays, skipCleanDays, mainCardCodes });
  },
  assertCleanup({ profile, metric, cleanDays, skipCleanDays, mainCardCodes }) {
    return assertDelistAllowed({ profile, metric, cleanDays, skipCleanDays, mainCardCodes });
  },
};
