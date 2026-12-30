// Notes: one tab showing the server's Notes page, which draws its own header and back links.

import { NotesScreen } from '../../screens/NotesScreen';
import type { TabSpec } from '../types';

export const notesTab: TabSpec = { name: 'Notes', component: NotesScreen, label: 'Notes', icon: 'book-open', destination: 'chat', headerShown: false };
