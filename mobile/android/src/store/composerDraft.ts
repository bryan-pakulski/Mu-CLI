// Text another screen hands to the chat composer (Workspace → History → Ask in chat). The chat
// screen takes it once, appends it to whatever is typed, and clears it.

import { create } from 'zustand';

type ComposerDraftState = {
  draft: string | null;
  setDraft: (text: string) => void;
  take: () => string | null;
};

export const useComposerDraft = create<ComposerDraftState>((set, get) => ({
  draft: null,
  setDraft: text => set({ draft: text }),
  take: () => {
    const { draft } = get();
    if (draft !== null) set({ draft: null });
    return draft;
  },
}));

/** Append a draft to the composer's current text with one separating space. */
export function mergeDraft(current: string, draft: string): string {
  if (!current) return draft;
  return /\s$/.test(current) ? `${current}${draft}` : `${current} ${draft}`;
}
