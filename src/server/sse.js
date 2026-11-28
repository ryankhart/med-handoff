// Server-Sent Events hub: one stream per signed-in device, grouped by household.
// Events only say "something changed"; clients refetch state.

export function createHub() {
  const byHousehold = new Map(); // householdId -> Set<{res, sessionId}>
  const heartbeat = setInterval(() => {
    for (const set of byHousehold.values()) for (const c of set) safeWrite(c.res, ': ping\n\n');
  }, 25000);
  heartbeat.unref();

  return {
    attach(req, res, { householdId, sessionId, version }) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ version })}\n\n`);
      const client = { res, sessionId };
      let set = byHousehold.get(householdId);
      if (!set) byHousehold.set(householdId, (set = new Set()));
      set.add(client);
      req.on('close', () => set.delete(client));
    },
    publish(householdId, event, data) {
      const set = byHousehold.get(householdId);
      if (!set) return;
      const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const c of set) safeWrite(c.res, msg);
    },
    /** End streams for a revoked session. */
    dropSession(sessionId) {
      for (const set of byHousehold.values()) {
        for (const c of set) {
          if (c.sessionId === sessionId) {
            safeWrite(c.res, `event: revoked\ndata: {}\n\n`);
            c.res.end();
            set.delete(c);
          }
        }
      }
    },
    count(householdId) {
      return byHousehold.get(householdId)?.size ?? 0;
    },
    close() {
      clearInterval(heartbeat);
      for (const set of byHousehold.values()) for (const c of set) c.res.end();
      byHousehold.clear();
    },
  };
}

function safeWrite(res, s) {
  try { res.write(s); } catch { /* closed */ }
}
