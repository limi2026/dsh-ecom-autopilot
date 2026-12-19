// Short-Video (带货视频) content adapter (core/adapters/video.mjs)
// Thin declarative adapter over the single-core loop: mount-product & video hard lock + cleanup guard.
import {
  assertVideoCleanupAllowed,
  assertVideoPublishReadiness,
  checkVideoPublishReadiness,
  evaluateVideoCleanupEligibility,
} from '../guards.mjs';

export const videoAdapter = {
  contentType: 'video',
  label: '视频',
  validateQueueItem({ queueItem, profile, video, requirePublishedProduct = true, requireVideoFile = true, resolveVideoFile = null, extraRedlines = [] }) {
    const resolvedVideo = video || {
      title: queueItem?.title,
      videoFile: '',
      douyinProductId: queueItem?.douyinProductId,
    };
    return checkVideoPublishReadiness(resolvedVideo, profile, { requirePublishedProduct, requireVideoFile, resolveVideoFile, extraRedlines });
  },
  assertQueueItem({ queueItem, profile, video, requirePublishedProduct = true, requireVideoFile = true, resolveVideoFile = null, extraRedlines = [] }) {
    const resolvedVideo = video || {
      title: queueItem?.title,
      videoFile: '',
      douyinProductId: queueItem?.douyinProductId,
    };
    return assertVideoPublishReadiness(resolvedVideo, profile, { requirePublishedProduct, requireVideoFile, resolveVideoFile, extraRedlines });
  },
  evaluateCleanup({ video, metric, cleanDays, skipCleanDays }) {
    return evaluateVideoCleanupEligibility({ video, metric, cleanDays, skipCleanDays });
  },
  assertCleanup({ video, metric, cleanDays, skipCleanDays }) {
    return assertVideoCleanupAllowed({ video, metric, cleanDays, skipCleanDays });
  },
};
