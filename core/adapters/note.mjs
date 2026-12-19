// Graphic-Note (带货图文) content adapter (core/adapters/note.mjs)
// Thin declarative adapter over the single-core loop: mount-product hard lock, cleanup guard, CLI mapping.
import {
  assertNoteCleanupAllowed,
  assertNotePublishReadiness,
  checkNotePublishReadiness,
  evaluateNoteCleanupEligibility,
} from '../guards.mjs';

export const noteAdapter = {
  contentType: 'note',
  label: '图文',
  executors: {
    generate: 'jimeng-gen.mjs',
    publish: 'douyin-note-publish.mjs',
    sync: 'douyin-note-metrics.mjs',
    cleanup: 'douyin-note-cleanup.mjs',
  },
  skills: {
    generate: 'generate-image',
    publish: 'publish-note',
    sync: 'fetch-note-metrics',
    cleanup: 'cleanup-note',
  },
  validateQueueItem({ queueItem, profile, note, requirePublishedProduct = true, requireMinImages = true, extraRedlines = [] }) {
    const resolvedNote = note || {
      title: queueItem?.title,
      noteType: queueItem?.noteType || 'cart',
      images: queueItem?.image ? [queueItem.image] : [],
      douyinProductId: queueItem?.douyinProductId,
    };
    return checkNotePublishReadiness(resolvedNote, profile, { requirePublishedProduct, requireMinImages, extraRedlines });
  },
  assertQueueItem({ queueItem, profile, note, requirePublishedProduct = true, requireMinImages = true, extraRedlines = [] }) {
    const resolvedNote = note || {
      title: queueItem?.title,
      noteType: queueItem?.noteType || 'cart',
      images: queueItem?.image ? [queueItem.image] : [],
      douyinProductId: queueItem?.douyinProductId,
    };
    return assertNotePublishReadiness(resolvedNote, profile, { requirePublishedProduct, requireMinImages, extraRedlines });
  },
  evaluateCleanup({ note, metric, cleanDays, skipCleanDays }) {
    return evaluateNoteCleanupEligibility({ note, metric, cleanDays, skipCleanDays });
  },
  assertCleanup({ note, metric, cleanDays, skipCleanDays }) {
    return assertNoteCleanupAllowed({ note, metric, cleanDays, skipCleanDays });
  },
};
