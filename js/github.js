// The repository *is* the database.
//
// Reads go through the Contents API (raw media type, up to 100 MB per file, no Pages
// CDN delay). Writes go through the Git Data API so that one user action - e.g.
// "add card" = full photo + thumbnail + collection.json - lands as ONE commit. With the
// simpler Contents API that would be three commits, and a dropped connection between
// them could leave collection.json pointing at a photo that was never uploaded.

const API = 'https://api.github.com';

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export class GitHubRepo {
  constructor({ owner, repo, branch = 'main', token }) {
    Object.assign(this, { owner, repo, branch, token });
  }

  async api(path, { method = 'GET', body, accept = 'application/vnd.github+json', raw = false } = {}) {
    const res = await fetch(`${API}/repos/${this.owner}/${this.repo}${path}`, {
      method,
      cache: 'no-store',
      headers: {
        Accept: accept,
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        msg = (await res.json()).message || msg;
      } catch {}
      throw new GitHubError(msg, res.status);
    }
    if (raw) return res;
    return res.status === 204 ? null : res.json();
  }

  /** Checks the token can see and push to the repo. */
  async verify() {
    const info = await this.api('');
    if (!info.permissions?.push) throw new GitHubError('This token cannot write to the repository.', 403);
    return info;
  }

  /** Raw file content at `ref` (default: the branch tip). Returns null if the file doesn't exist. */
  async readRaw(path, ref = this.branch) {
    try {
      return await this.api(`/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, {
        accept: 'application/vnd.github.raw+json',
        raw: true,
      });
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async readJSON(path, fallback, ref) {
    const res = await this.readRaw(path, ref);
    return res ? res.json() : fallback;
  }

  async createBlob(content, encoding) {
    const { sha } = await this.api('/git/blobs', { method: 'POST', body: { content, encoding } });
    return sha;
  }

  /**
   * Atomic read-modify-write of a JSON file plus any extra files, as a single commit.
   *
   * `mutate(currentJson)` receives the file as it is at the branch tip and returns the new
   * value. If the branch moves underneath us (the daily price job committed in between),
   * the fast-forward update fails with 422 and we start again from the new tip - re-running
   * `mutate` on fresh data instead of overwriting someone else's change. The price job only
   * ever writes prices.json/history.json, and the app only writes collection.json and photos,
   * so the retry always succeeds without real conflicts.
   *
   * extraFiles: [{ path, base64 }] binary uploads, or [{ path, delete: true }] removals.
   */
  async commitJSON({ path, mutate, fallback, extraFiles = [], message }) {
    const uploaded = await Promise.all(
      extraFiles.map(async (f) =>
        f.delete
          ? { path: f.path, mode: '100644', type: 'blob', sha: null }
          : { path: f.path, mode: '100644', type: 'blob', sha: await this.createBlob(f.base64, 'base64') },
      ),
    );

    for (let attempt = 0; attempt < 4; attempt++) {
      const ref = await this.api(`/git/ref/heads/${encodeURIComponent(this.branch)}`);
      const headSha = ref.object.sha;
      const head = await this.api(`/git/commits/${headSha}`);
      const current = await this.readJSON(path, structuredClone(fallback), headSha);
      const next = await mutate(current);
      const jsonSha = await this.createBlob(JSON.stringify(next, null, 1) + '\n', 'utf-8');

      // Deleting a file that's already gone makes the whole tree call fail, so only
      // delete paths that exist at this commit.
      const memo = new Map();
      const changes = [];
      for (const u of uploaded) {
        if (u.sha !== null || (await this.pathExists(head.tree.sha, u.path, memo))) changes.push(u);
      }
      const tree = await this.api('/git/trees', {
        method: 'POST',
        body: { base_tree: head.tree.sha, tree: [{ path, mode: '100644', type: 'blob', sha: jsonSha }, ...changes] },
      });
      const commit = await this.api('/git/commits', {
        method: 'POST',
        body: { message, tree: tree.sha, parents: [headSha] },
      });
      try {
        await this.api(`/git/refs/heads/${encodeURIComponent(this.branch)}`, {
          method: 'PATCH',
          body: { sha: commit.sha, force: false },
        });
        return { value: next, commit: commit.sha };
      } catch (e) {
        if (e.status !== 422 && e.status !== 409) throw e;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    throw new GitHubError('The branch kept changing while saving. Try again.', 409);
  }

  /** Walks the tree one folder at a time (data -> photos -> file), caching listings. */
  async pathExists(treeSha, path, memo = new Map()) {
    let sha = treeSha;
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      if (!memo.has(sha)) memo.set(sha, this.api(`/git/trees/${sha}`));
      const entry = (await memo.get(sha)).tree.find((e) => e.path === parts[i]);
      if (!entry) return false;
      if (i === parts.length - 1) return true;
      sha = entry.sha;
    }
    return false;
  }

  /** Starts the price-snapshot workflow now (needs Actions: read & write on the token). */
  dispatchWorkflow(file = 'price-snapshot.yml') {
    return this.api(`/actions/workflows/${file}/dispatches`, { method: 'POST', body: { ref: this.branch } });
  }
}

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
