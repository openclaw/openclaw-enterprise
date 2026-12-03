// Process entrypoint for the Controller Worker. Startup and shutdown run in worker-startup.ts.
import { startWorker } from "./worker-startup.ts";

await startWorker(process.env);
