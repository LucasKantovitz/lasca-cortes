// Long jobs (ticket 33). A slot holds one job at a time: starting another cancels the one before, and a
// job leaves the slot when it ends, unless a newer one took it already. Cancelling ends the job with
// canceled(), whose message is how the page tells a cancel from an error (isCanceled in renderer/app.js):
// errors cross IPC as their message only.
const CANCELED = "Cancelado";
const canceled = () => new Error(CANCELED);

function slot() {
  let current = null;
  return {
    async run(fn) {
      current?.abort();
      const mine = new AbortController();
      current = mine;
      try {
        return await fn(mine.signal);
      } finally {
        if (current === mine) current = null;
      }
    },
    cancel: () => current?.abort(),
  };
}

module.exports = { slot, canceled };
