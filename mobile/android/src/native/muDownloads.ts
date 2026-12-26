// The app's MuDownloads native module (modules/mu-downloads): puts a finished download into the
// phone's Downloads folder and opens it with the app Android picks for its type.
import { requireNativeModule } from 'expo-modules-core';

export type OpenResult = 'opened' | 'needs-install-permission' | 'no-app';

type MuDownloadsModule = {
  /** Copies a file:// cache copy into Downloads/Mu; resolves to its content:// URI. */
  saveToDownloads(source: string, name: string, mimeType: string): Promise<string>;
  open(uri: string, mimeType: string): Promise<OpenResult>;
};

export const MuDownloads = requireNativeModule<MuDownloadsModule>('MuDownloads');
