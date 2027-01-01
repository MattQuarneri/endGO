// Sample endpoint package (Workers shape): endpoints + middleware in
// one precompiled JS module. Used two ways:
//   bundle+redeploy: imported by src/worker-bundled.ts at build time
//   Dynamic Worker Loader: uploaded as package files at runtime
// Keep VERSION in sync with the package versionLabel you upload.
const VERSION = '1.0.0';
const notes = [];

function stamp(response) {
  const headers = new Headers(response.headers);
  headers.set('x-package-version', VERSION);
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const json = (status, body) =>
      stamp(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    if (url.pathname === '/api/health') return json(200, { ok: true, version: VERSION });
    if (url.pathname === '/api/notes' && request.method === 'GET') return json(200, notes);
    if (url.pathname === '/api/notes' && request.method === 'POST') {
      const note = { id: notes.length + 1, ...(await request.json()) };
      notes.push(note);
      return json(201, note);
    }
    return json(404, { error: 'not found' });
  },
};
