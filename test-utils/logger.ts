/** Loggers for tests that count the warnings a store gives. */

type Warn = (message: string) => void;

/**
 * `warn` without the notice every store created with `chunkSize` gives, for
 * tests about other warnings. Remove it along with `chunkSize` in 7.0.0.
 */
export function ignoreChunkSizeNotice(warn: Warn): Warn {
  return (message) => {
    if (!message.startsWith("[Reed] chunkSize is deprecated")) warn(message);
  };
}
