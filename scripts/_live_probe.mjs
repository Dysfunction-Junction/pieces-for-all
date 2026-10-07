const base = "http://127.0.0.1:39300";

async function timed(name, ms, fn) {
  const t0 = Date.now();
  try {
    const result = await fn(ms);
    console.log(`OK ${name} ${Date.now() - t0}ms ${result}`);
  } catch (err) {
    console.log(`FAIL ${name} ${Date.now() - t0}ms ${err instanceof Error ? err.message : String(err)}`);
  }
}

function summarize(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return `nonjson len=${text.length}`;
  }
  const keys = body && typeof body === "object" ? Object.keys(body).slice(0, 8).join(",") : typeof body;
  const iterable = Array.isArray(body?.iterable) ? body.iterable.length : "n/a";
  return `keys=${keys} iterable=${iterable} bytes=${text.length}`;
}

async function get(path, ms) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(ms) });
  const text = await res.text();
  return `status=${res.status} ${summarize(text)}`;
}

await timed("event-ids", 45000, (ms) => get("/workstream_events/identifiers?limit=3", ms));
await timed("assets", 45000, (ms) => get("/assets/search?query=proxy&transferables=false", ms));
await timed("summaries", 45000, (ms) =>
  fetch(base + "/workstream_summaries/search?transferables=false", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      engines: { type: "OR", iterable: [{ query: "proxy", full_text: { exact: false } }] },
    }),
    signal: AbortSignal.timeout(ms),
  }).then(async (res) => {
    const text = await res.text();
    return `status=${res.status} ${summarize(text)}`;
  })
);
