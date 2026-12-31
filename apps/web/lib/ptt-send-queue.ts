/** One queue per recording. Encoding starts immediately, but only the next
 * sequence may write to the socket. A false return stops a cancelled turn. */
export function createPttSendQueue(send: (sequence: number, chunk?: string) => boolean) {
  let nextSequence = 0;
  let tail = Promise.resolve(true);

  return {
    enqueue(encoded: Promise<string>): void {
      const sequence = nextSequence++;
      tail = Promise.all([tail, encoded]).then(
        ([active, chunk]) => active && send(sequence, chunk)
      );
      // Observe failures now, retaining the rejected chain for the stop event.
      void tail.catch(() => {});
    },
    async finish(): Promise<boolean> {
      return (await tail) && send(nextSequence);
    }
  };
}
