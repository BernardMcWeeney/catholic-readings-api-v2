const KINDS = ["day", "week", "rosary-days"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SERIES = ["Glorious", "Joyful", "Luminous", "Sorrowful"];

export function parseLiturgyPath(path, today) {
  const match = /^\/api\/v1\/liturgy\/(day|week|rosary-days|rosary-week)(?:\/([^/]+))?$/.exec(path);
  if (!match) return null;
  const date = match[2] ?? today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
    return { error: "Date must be a valid calendar date in YYYY-MM-DD format." };
  }
  return { kind: match[1] === "rosary-week" ? "rosary-days" : match[1], date };
}

function validPayload(value, kind, date) {
  if (!value || value.date !== date || !["Advent", "Christmas", "Lent", "Easter", "Ordinary Time"].includes(value.season)) return false;
  if (kind === "rosary-days") {
    return SERIES.every(series => Array.isArray(value["rosary-days"]?.[series]) && value["rosary-days"][series].length > 0 && value["rosary-days"][series].every(day => DAYS.includes(day)));
  }
  if (!["A", "B", "C"].includes(value["sunday-cycle"]) || !["I", "II", "Season"].includes(value["weekday-cycle"]) || !["I", "II", "III", "IV"].includes(value["loth-volume"])) return false;
  return kind === "day" ? SERIES.includes(value["rosary-series"]) : DAYS.every(day => SERIES.includes(value["rosary-week"]?.[day]));
}

export class LiturgyUpstreamError extends Error {
  constructor(status, payload) {
    super("Liturgy.day request failed");
    this.status = status;
    this.payload = payload;
  }
}

export async function fetchLiturgy(kind, date) {
  const response = await fetch(`https://liturgy.day/api/${kind}/${date}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
    redirect: "manual"
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error("Unexpected liturgy redirect");
  }
  // The expected response is under 1 KB; bound buffering even if upstream fails.
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty liturgy response");
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 65536) { await reader.cancel(); throw new Error("Liturgy response too large"); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const payload = JSON.parse(new TextDecoder().decode(bytes));
  if (!response.ok) {
    if (response.status === 400 && typeof payload?.error === "string") throw new LiturgyUpstreamError(400, payload);
    throw new Error(`Liturgy upstream HTTP ${response.status}`);
  }
  if (!validPayload(payload, kind, date)) throw new Error("Invalid liturgy response");
  return payload;
}

export function getLiturgy(db, kind, date, getContent, now = Date.now()) {
  return getContent(db, `liturgy:${kind}:${date}`, now, () => fetchLiturgy(kind, date), 48 * 60 * 60 * 1000);
}

export async function refreshLiturgy(db, getContent, today) {
  const results = await Promise.allSettled(KINDS.map(kind => getLiturgy(db, kind, today, getContent)));
  if (results.some(result => result.status === "rejected" || result.value.stale)) throw new Error("Daily liturgy refresh failed");
}
