// The Worker writes one JSON line per API request (worker/requestLog.ts). The simulations send
// thousands of requests, so those lines are kept here instead of being printed; r21.test.ts reads them.
export const requestLogs: string[] = [];

const isRequestLog = (args: unknown[]) =>
  args.length === 1 && typeof args[0] === "string" && args[0].startsWith('{"method":');

const keep = (line: string) => {
  requestLogs.push(line);
  if (requestLogs.length > 5000) requestLogs.splice(0, requestLogs.length - 5000);
};

const log = console.log.bind(console);
const error = console.error.bind(console);
console.log = (...args: unknown[]) => (isRequestLog(args) ? keep(args[0] as string) : log(...args));
console.error = (...args: unknown[]) => (isRequestLog(args) ? keep(args[0] as string) : error(...args));
