"use strict";

// Windows filesystems (especially OneDrive-synced folders) briefly refuse
// renames, unlinks and opens with EPERM/EBUSY/EACCES while a sync provider or
// another program releases a handle. Retry only those transient codes, only on
// Windows, for a short bounded time; callers re-check the involved identities
// and absence after each wait so a retry can never act on swapped paths.
const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_DELAYS_MS = Object.freeze([50, 100, 150, 250, 350, 500, 700, 900]);

function isWindowsTransient(error, platform = process.platform) {
  return platform === "win32" && TRANSIENT_CODES.has(error?.code);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// kill() only requests termination. Give the decoder time to release the
// project file before trying to move its parent to the recycle bin.
function stopFileReader(child) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      child.removeListener("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    child.once("close", finish);
    try { child.kill("SIGKILL"); } catch { finish(); }
  });
}

async function retryWindowsTransient(operation, {
  platform = process.platform,
  delays = DEFAULT_DELAYS_MS,
  sleep = defaultSleep,
  verify = null,
  retryUncodedTrashError = false,
} = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await operation(attempt);
    } catch (error) {
      // shell.trashItem may reject without a filesystem error code.
      const trashError = retryUncodedTrashError && platform === "win32" && !error?.code;
      if (attempt >= delays.length || (!trashError && !isWindowsTransient(error, platform))) throw error;
      await sleep(delays[attempt]);
      attempt += 1;
      if (verify) {
        try {
          await verify(error, attempt);
        } catch (verifyError) {
          if (verifyError && typeof verifyError === "object" && verifyError.cause == null) {
            verifyError.cause = error;
          }
          throw verifyError;
        }
      }
    }
  }
}

module.exports = {
  DEFAULT_DELAYS_MS,
  TRANSIENT_CODES,
  isWindowsTransient,
  retryWindowsTransient,
  stopFileReader,
};
