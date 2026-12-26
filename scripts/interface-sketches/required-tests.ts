import type { TestEvent } from "node:test/reporters";

// Observe the same run as the normal reporter. Node otherwise exits
// successfully when a required test is skipped or left as a TODO.
export default async function* requiredTests(events: AsyncIterable<TestEvent>) {
  for await (const event of events) {
    // Local runs can omit the Linux-only FIFO case. The hosted job requires it.
    if (process.env.CI === "true" && event.type === "test:summary" && !event.data.file) {
      const { tests, skipped, todo } = event.data.counts;
      if (!tests || skipped || todo) {
        process.exitCode = 1;
        yield `Required interface sketches: ${tests} tests, ${skipped} skipped, ${todo} todo\n`;
      }
    }
  }
}
