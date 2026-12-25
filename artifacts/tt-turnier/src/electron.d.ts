export {};

declare global {
  interface Window {
    ttTurnierDesktop?: {
      isWindows: boolean;
      loadTournamentStorage: () => { ok: boolean; raw?: string | null; message?: string };
      saveTournamentStorage: (snapshot: string) => { ok: boolean; message?: string };
      getAppVersion: () => Promise<string>;
      fetchPublicHtml: (url: string) => Promise<string>;
      checkForUpdate: (releaseNotesUrl: string) => Promise<{
        status: 'available' | 'current' | 'rate-limited' | 'unavailable' | 'unsupported';
        retryAfterMs?: number;
        currentVersion?: string;
        latestVersion?: string;
        installerSigned?: boolean;
        downloadUrl?: string;
        checksumStatus?: 'available' | 'missing' | 'unavailable';
        checksumUrl?: string;
        checksum?: string;
      }>;
      openExternal: (url: string) => Promise<{ success: boolean; message?: string }>;
      openCurrentAppFolder: () => Promise<string>;
      onPortableUpdateProgress: (callback: (progress: {
        stage: 'checksum' | 'extraction' | 'validation' | 'launch';
        message: string;
      }) => void) => () => void;
      installPortableUpdate: () => Promise<{
        status: 'started' | 'launch-failed' | 'failed' | 'cancelled' | 'unsupported';
        version?: string;
        folder?: string;
        recoveryFolder?: string;
        stage?: 'checksum' | 'extraction' | 'validation' | 'launch';
        message?: string;
      }>;
    };
  }
}
