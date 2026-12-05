export function attemptTimeKey(id: string) {
  return `rns-attempt-time:${id}`;
}

export function trackAttemptTime(id: string, onStorageError: () => void) {
  const key = attemptTimeKey(id);
  let savedMilliseconds = 0;
  let startedAt: number | null = null;
  let pagePresent = true;
  let suspended = false;

  function readSavedTime() {
    try {
      const value = Number(localStorage.getItem(key));
      if (Number.isFinite(value) && value >= 0)
        savedMilliseconds = Math.max(savedMilliseconds, value);
    } catch {
      onStorageError();
    }
  }

  function checkpoint() {
    if (startedAt === null) return;
    const now = performance.now();
    readSavedTime();
    savedMilliseconds += now - startedAt;
    startedAt = now;
    try {
      localStorage.setItem(key, String(savedMilliseconds));
    } catch {
      onStorageError();
    }
  }

  function pause() {
    checkpoint();
    startedAt = null;
  }

  function sync() {
    if (
      pagePresent &&
      !suspended &&
      document.visibilityState === "visible" &&
      document.hasFocus()
    ) {
      startedAt ??= performance.now();
    } else {
      pause();
    }
  }

  function pageHide() {
    pagePresent = false;
    pause();
  }

  function pageShow() {
    pagePresent = true;
    sync();
  }

  document.addEventListener("visibilitychange", sync);
  window.addEventListener("focus", sync);
  window.addEventListener("blur", pause);
  window.addEventListener("pagehide", pageHide);
  window.addEventListener("pageshow", pageShow);
  const saveInterval = window.setInterval(checkpoint, 15_000);
  sync();

  return {
    suspend() {
      suspended = true;
      pause();
      readSavedTime();
      return Math.floor(savedMilliseconds / 1000);
    },
    resume() {
      suspended = false;
      sync();
    },
    dispose() {
      pause();
      window.clearInterval(saveInterval);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", pause);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
    },
  };
}
