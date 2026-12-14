// Dev-only: an in-memory GitHub API (just the endpoints github.js uses), so saving can be
// tested without a real repo or token. Not part of the app.

export function installMockGitHub({ owner = 'o', repo = 'r', files = {} } = {}) {
  let n = 0;
  const id = (p) => `${p}${++n}`;
  const blobs = new Map(); // sha -> utf8 string or {b64}
  const trees = new Map(); // sha -> Map(path -> blobSha)
  const commits = new Map(); // sha -> { tree, message, parents }
  const t0 = new Map();
  for (const [p, c] of Object.entries(files)) {
    const s = id('b');
    blobs.set(s, c);
    t0.set(p, s);
  }
  const tree0 = id('t');
  trees.set(tree0, t0);
  let head = id('c');
  commits.set(head, { tree: tree0, message: 'init', parents: [] });
  const log = [];
  const realFetch = window.fetch.bind(window);
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith(base)) return realFetch(input, init);
    const u = new URL(url);
    const path = u.pathname.slice(`/repos/${owner}/${repo}`.length);
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    await new Promise((r) => setTimeout(r, 30));

    if (path === '' && method === 'GET') return json({ full_name: `${owner}/${repo}`, permissions: { push: true } });
    if (path.startsWith('/contents/')) {
      const p = decodeURIComponent(path.slice('/contents/'.length));
      const ref = u.searchParams.get('ref') || 'main';
      const c = commits.get(ref === 'main' ? head : ref);
      const sha = trees.get(c.tree).get(p);
      if (!sha) return json({ message: 'Not Found' }, 404);
      const v = blobs.get(sha);
      if (typeof v === 'string') return new Response(v, { status: 200 });
      const bin = Uint8Array.from(atob(v.b64), (ch) => ch.charCodeAt(0));
      return new Response(bin, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (path === '/git/ref/heads/main') return json({ object: { sha: head } });
    if (path.startsWith('/git/commits/') && method === 'GET') {
      const c = commits.get(path.split('/').pop());
      return json({ sha: path.split('/').pop(), tree: { sha: c.tree } });
    }
    if (path === '/git/blobs' && method === 'POST') {
      const s = id('b');
      blobs.set(s, body.encoding === 'base64' ? { b64: body.content } : body.content);
      return json({ sha: s }, 201);
    }
    if (path === '/git/trees' && method === 'POST') {
      const t = new Map(trees.get(body.base_tree));
      for (const e of body.tree) {
        if (e.sha === null) {
          if (!t.has(e.path)) return json({ message: `GitRPC::BadObjectState ${e.path}` }, 422);
          t.delete(e.path);
        } else t.set(e.path, e.sha);
      }
      const s = id('t');
      trees.set(s, t);
      return json({ sha: s }, 201);
    }
    if (path.startsWith('/git/trees/') && method === 'GET') {
      // Hierarchical listing for pathExists: "<tree>" or "<tree>|<prefix/>"
      const key = decodeURIComponent(path.slice('/git/trees/'.length));
      const [t, prefix = ''] = key.split('|');
      const seen = new Map();
      for (const p of trees.get(t).keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const name = rest.split('/')[0];
        const isDir = rest.includes('/');
        seen.set(name, { path: name, type: isDir ? 'tree' : 'blob', sha: isDir ? `${t}|${prefix}${name}/` : 'x' });
      }
      return json({ tree: [...seen.values()] });
    }
    if (path === '/git/commits' && method === 'POST') {
      const s = id('c');
      commits.set(s, { tree: body.tree, message: body.message, parents: body.parents });
      return json({ sha: s }, 201);
    }
    if (path === '/git/refs/heads/main' && method === 'PATCH') {
      const c = commits.get(body.sha);
      if (c.parents[0] !== head) return json({ message: 'Update is not a fast forward' }, 422);
      head = body.sha;
      log.push(c.message);
      return json({ object: { sha: head } });
    }
    if (path.includes('/dispatches')) return new Response(null, { status: 204 });
    return json({ message: `mock: unhandled ${method} ${path}` }, 500);
  };

  const filesAtHead = () => {
    const t = trees.get(commits.get(head).tree);
    return Object.fromEntries([...t.entries()].map(([p, s]) => [p, typeof blobs.get(s) === 'string' ? blobs.get(s) : '<binary>']));
  };
  /** Simulates another writer (the price job) committing a file. */
  const externalCommit = (p, content) => {
    const s = id('b');
    blobs.set(s, content);
    const t = new Map(trees.get(commits.get(head).tree));
    t.set(p, s);
    const ts = id('t');
    trees.set(ts, t);
    const cs = id('c');
    commits.set(cs, { tree: ts, message: 'external', parents: [head] });
    head = cs;
  };
  return { log, filesAtHead, externalCommit, restore: () => (window.fetch = realFetch) };
}
