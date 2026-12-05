// PixelUnion: a small HTTP load generator for the shared mode measurements. It runs as its own
// process so that the CPU time of the server process is the server's alone.
//
// node load-generator.mjs <port> <hosts,comma,separated> <path> <api key or -> <connections> <seconds>
import http from 'node:http';

const [port, hostList, path, apiKey, connections, seconds] = process.argv.slice(2);
const hosts = hostList.split(',');
const deadline = Date.now() + Number(seconds) * 1000;
const latencies = [];
let requests = 0;
let errors = 0;
let next = 0;

const one = (agent) =>
  new Promise((resolve) => {
    const host = hosts[next++ % hosts.length];
    const started = process.hrtime.bigint();
    const request = http.request(
      {
        host: '127.0.0.1',
        port: Number(port),
        path,
        agent,
        headers: { host, ...(apiKey !== '-' && { 'x-api-key': apiKey }) },
      },
      (response) => {
        response.resume();
        response.on('end', () => {
          requests++;
          if (response.statusCode !== 200) {
            errors++;
          }
          latencies.push(Number(process.hrtime.bigint() - started) / 1e6);
          resolve();
        });
      },
    );
    request.on('error', () => {
      errors++;
      resolve();
    });
    request.end();
  });

const worker = async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  while (Date.now() < deadline) {
    await one(agent);
  }
  agent.destroy();
};

const started = Date.now();
await Promise.all(Array.from({ length: Number(connections) }, () => worker()));
const elapsed = (Date.now() - started) / 1000;
latencies.sort((a, b) => a - b);
const percentile = (p) => latencies[Math.min(latencies.length - 1, Math.floor((latencies.length * p) / 100))] ?? 0;
console.log(
  JSON.stringify({
    requests,
    errors,
    seconds: elapsed,
    p50Ms: Number(percentile(50).toFixed(2)),
    p99Ms: Number(percentile(99).toFixed(2)),
  }),
);
