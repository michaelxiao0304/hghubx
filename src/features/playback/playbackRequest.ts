import { tr } from "../../shared/i18n";

/** A stalled IPC must not retain the feed's single-flight entry forever. Late results are ignored. */
export function playbackRequest<T>(request: Promise<T>, interactive = false): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Foreground requests may queue behind an open verification and then show their own.
    const timeoutMs = interactive ? 240_000 : 30_000;
    const timeout = window.setTimeout(() => reject(new Error(tr("playback.urlTimeout"))), timeoutMs);
    request.then(resolve, reject).finally(() => window.clearTimeout(timeout));
  });
}
