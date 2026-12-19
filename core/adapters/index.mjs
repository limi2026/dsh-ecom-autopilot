// Static content-type adapter registry (no heavy dynamic plugin bus — AGENTS.md §2.2).
import { cardAdapter } from './card.mjs';
import { noteAdapter } from './note.mjs';
import { videoAdapter } from './video.mjs';

export const ADAPTERS = {
  card: cardAdapter,
  note: noteAdapter,
  video: videoAdapter,
};

export function getAdapter(contentType = 'card') {
  return ADAPTERS[String(contentType || 'card').toLowerCase()] || cardAdapter;
}

export function listAdapters() {
  return Object.values(ADAPTERS);
}
