// Hands the app's appearance to the Notes page, under the web's own preference names.

import { webBasePreference, type BaseColors } from '../theme/baseColor';

export type NotesPreferences = {
  themeName: string;
  palette: string | null;
  scenery: string | null;
  accent: string | null;
  textScale: number;
  baseColors: BaseColors;
};

/** Safe to run at any point: once the page has loaded it reloads, only if something changed. */
export function notesPreferencesScript(p: NotesPreferences): string {
  const values: Record<string, string | null> = {
    'mucli-theme': p.themeName,
    'mucli-palette': p.palette,
    'mucli-scenery': p.scenery,
    'mucli-accent': p.accent,
    'mucli-text-scale': String(p.textScale),
    'mucli-base': webBasePreference(p.baseColors),
  };
  return `(function(){try{var v=${JSON.stringify(values)},changed=false;Object.keys(v).forEach(function(n){`
    + 'if(localStorage.getItem(n)===v[n])return;changed=true;'
    + 'if(v[n]===null)localStorage.removeItem(n);else localStorage.setItem(n,v[n]);});'
    + "if(changed&&document.readyState!=='loading')location.reload();}catch(e){}})();true;";
}
