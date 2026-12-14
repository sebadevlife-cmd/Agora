import { z } from "zod";
import type { Queryable } from "../../../lib/db.ts";
import { AppError, badRequest, conflict, notFound } from "../../../lib/errors.ts";
import { unifiedDiff } from "../diff.ts";
import { httpJson, loadMock, saveMock, shortSha, type ConnectorMode } from "../mode.ts";

export const repoName = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, "Usá el formato dueño/repositorio.");
export const branchName = z.string().min(1).max(200)
  .regex(/^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._\/-]+$/, "Nombre de rama inválido.");
export const repoPath = z.string().min(1).max(400).refine(
  (p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").some((part) => part === ".." || part === "." || part === "") && !/[\u0000:]/.test(p),
  "Usá una ruta relativa dentro del repositorio."
);

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  diff: string;
  additions: number;
  deletions: number;
  content?: string;
}

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  head: string;
  base: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  mergedSha?: string;
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
  failedSteps?: string[];
}

export interface ChecksSummary {
  sha: string;
  status: "pending" | "success" | "failure";
  checks: CheckRun[];
}

export interface GitHubApi {
  readonly mode: ConnectorMode;
  tree(repo: string, ref?: string): Promise<{ ref: string; sha: string; entries: Array<{ path: string; type: "blob" | "tree"; size?: number }> }>;
  file(repo: string, path: string, ref?: string): Promise<{ path: string; ref: string; content: string; size: number } | null>;
  createBranch(repo: string, branch: string, from?: string): Promise<{ branch: string; from: string; sha: string; created: boolean }>;
  commitFiles(repo: string, branch: string, files: Array<{ path: string; content: string | null }>, message: string, key: string): Promise<{ sha: string; url: string; files: ChangedFile[] }>;
  openPr(repo: string, input: { head: string; base?: string; title: string; body: string; draft?: boolean }): Promise<PullRequest & { created: boolean }>;
  pull(repo: string, number: number): Promise<PullRequest>;
  checks(repo: string, ref: string): Promise<ChecksSummary>;
  comment(repo: string, number: number, body: string, key: string): Promise<{ id: string; url: string }>;
  merge(repo: string, number: number, method: "merge" | "squash" | "rebase"): Promise<{ merged: boolean; sha: string; pr: PullRequest }>;
}

const MAX_FILE = 200_000;

const changed = (path: string, before: string | null, after: string | null, withContent = true): ChangedFile => {
  const { diff, additions, deletions } = unifiedDiff(path, before, after);
  return {
    path,
    status: before === null ? "added" : after === null ? "deleted" : "modified",
    diff,
    additions,
    deletions,
    ...(withContent && after !== null ? { content: after.slice(0, MAX_FILE) } : {})
  };
};

// --- Simulado ------------------------------------------------------------------------

interface MockCommit {
  sha: string;
  parent: string | null;
  message: string;
  files: Record<string, string>;
}

interface MockRepo {
  fullName: string;
  defaultBranch: string;
  branches: Record<string, string>;
  commits: Record<string, MockCommit>;
  pulls: Array<PullRequest & { comments: Array<{ id: string; body: string }> }>;
  idempotency: Record<string, string>;
}

/** Repositorio de ejemplo para las demos: un módulo con su prueba (node:test). */
export const DEMO_FILES: Record<string, string> = {
  "README.md": "# Demo de la fábrica\n\nRepositorio simulado por Ágora (modo mock).\n",
  "package.json": `${JSON.stringify({ name: "agora-demo", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "src/math.js": "export function sum(a, b) {\n  return a + b;\n}\n",
  "test/math.test.js": "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { sum } from \"../src/math.js\";\n\ntest(\"suma dos números\", () => {\n  assert.equal(sum(2, 3), 5);\n});\n"
};

const MOCK_HOST = "https://github.mock.agora.local";

export class MockGitHub implements GitHubApi {
  readonly mode = "mock" as const;
  constructor(private readonly db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> } & Queryable, private readonly orgId: string) {}

  private async withRepo<T>(repo: string, fn: (state: MockRepo) => Promise<T> | T, write = false): Promise<T> {
    return this.db.tx(async (q) => {
      let state = await loadMock<MockRepo>(q, this.orgId, "github", repo, true);
      if (!state) {
        const sha = await shortSha(repo, "initial");
        state = {
          fullName: repo, defaultBranch: "main", branches: { main: sha },
          commits: { [sha]: { sha, parent: null, message: "Commit inicial", files: { ...DEMO_FILES } } },
          pulls: [], idempotency: {}
        };
        await saveMock(q, this.orgId, "github", repo, state);
      }
      const result = await fn(state);
      if (write) await saveMock(q, this.orgId, "github", repo, state);
      return result;
    });
  }

  private resolve(state: MockRepo, ref?: string): MockCommit {
    const name = ref ?? state.defaultBranch;
    const sha = state.branches[name] ?? (state.commits[name] ? name : undefined);
    if (!sha) throw notFound(`No existe la rama o commit «${name}» en ${state.fullName}.`);
    return state.commits[sha]!;
  }

  tree(repo: string, ref?: string) {
    return this.withRepo(repo, (state) => {
      const commit = this.resolve(state, ref);
      const dirs = new Set<string>();
      for (const path of Object.keys(commit.files)) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
      }
      const entries = [
        ...[...dirs].map((path) => ({ path, type: "tree" as const })),
        ...Object.entries(commit.files).map(([path, content]) => ({ path, type: "blob" as const, size: Buffer.byteLength(content) }))
      ].sort((a, b) => a.path.localeCompare(b.path));
      return { ref: ref ?? state.defaultBranch, sha: commit.sha, entries };
    });
  }

  file(repo: string, path: string, ref?: string) {
    return this.withRepo(repo, (state) => {
      const commit = this.resolve(state, ref);
      const content = commit.files[path];
      return content === undefined ? null : { path, ref: ref ?? state.defaultBranch, content, size: Buffer.byteLength(content) };
    });
  }

  createBranch(repo: string, branch: string, from?: string) {
    return this.withRepo(repo, (state) => {
      const base = from ?? state.defaultBranch;
      const commit = this.resolve(state, base);
      const existing = state.branches[branch];
      if (existing) {
        if (existing !== commit.sha && !this.descends(state, existing, commit.sha)) {
          throw conflict("branch_exists", `La rama «${branch}» ya existe con otro historial.`);
        }
        return { branch, from: base, sha: existing, created: false };
      }
      state.branches[branch] = commit.sha;
      return { branch, from: base, sha: commit.sha, created: true };
    }, true);
  }

  private descends(state: MockRepo, sha: string, ancestor: string): boolean {
    for (let current: string | null = sha; current; current = state.commits[current]?.parent ?? null) if (current === ancestor) return true;
    return false;
  }

  commitFiles(repo: string, branch: string, files: Array<{ path: string; content: string | null }>, message: string, key: string) {
    return this.withRepo(repo, async (state) => {
      const head = this.resolve(state, branch);
      if (!state.branches[branch]) throw notFound(`No existe la rama «${branch}».`);
      const prior = state.idempotency[key];
      const diffFrom = (commit: MockCommit, parent: MockCommit | undefined) =>
        files.map((file) => changed(file.path, parent?.files[file.path] ?? null, commit.files[file.path] ?? null));
      if (prior && state.commits[prior]) {
        const commit = state.commits[prior]!;
        return { sha: commit.sha, url: `${MOCK_HOST}/${repo}/commit/${commit.sha}`, files: diffFrom(commit, commit.parent ? state.commits[commit.parent] : undefined) };
      }
      const next: Record<string, string> = { ...head.files };
      for (const file of files) {
        if (file.content === null) delete next[file.path];
        else next[file.path] = file.content;
      }
      const sha = await shortSha(repo, head.sha, message, JSON.stringify(next));
      const commit: MockCommit = { sha, parent: head.sha, message, files: next };
      state.commits[sha] = commit;
      state.branches[branch] = sha;
      state.idempotency[key] = sha;
      return { sha, url: `${MOCK_HOST}/${repo}/commit/${sha}`, files: diffFrom(commit, head) };
    }, true);
  }

  openPr(repo: string, input: { head: string; base?: string; title: string; body: string; draft?: boolean }) {
    return this.withRepo(repo, (state) => {
      const base = input.base ?? state.defaultBranch;
      this.resolve(state, input.head);
      this.resolve(state, base);
      const existing = state.pulls.find((pr) => pr.head === input.head && pr.base === base && pr.state === "open");
      if (existing) return { ...strip(existing), created: false };
      const number = state.pulls.length + 1;
      const pr = {
        number, url: `${MOCK_HOST}/${repo}/pull/${number}`, title: input.title, body: input.body,
        head: input.head, base, state: "open" as const, draft: input.draft ?? false, comments: []
      };
      state.pulls.push(pr);
      return { ...strip(pr), created: true };
    }, true);
  }

  pull(repo: string, number: number) {
    return this.withRepo(repo, (state) => strip(this.findPull(state, number)));
  }

  private findPull(state: MockRepo, number: number) {
    const pr = state.pulls.find((candidate) => candidate.number === number);
    if (!pr) throw notFound(`No existe el pull request #${number}.`);
    return pr;
  }

  private checksFor(state: MockRepo, commit: MockCommit): ChecksSummary {
    const failing = Object.values(commit.files).some((content) => content.includes("@ci-fail"));
    const conclusion = failing ? "failure" : "success";
    return {
      sha: commit.sha,
      status: conclusion,
      checks: ["lint", "test", "build"].map((name) => ({
        name, status: "completed", conclusion: name === "test" ? conclusion : "success", url: `${MOCK_HOST}/${state.fullName}/actions/runs/${commit.sha.slice(0, 8)}-${name}`
      }))
    };
  }

  checks(repo: string, ref: string) {
    return this.withRepo(repo, (state) => this.checksFor(state, this.resolve(state, ref)));
  }

  comment(repo: string, number: number, body: string, key: string) {
    return this.withRepo(repo, (state) => {
      const pr = this.findPull(state, number);
      const id = `c-${key.slice(-24)}`;
      if (!pr.comments.some((c) => c.id === id)) pr.comments.push({ id, body });
      return { id, url: `${pr.url}#issuecomment-${id}` };
    }, true);
  }

  merge(repo: string, number: number, method: "merge" | "squash" | "rebase") {
    return this.withRepo(repo, async (state) => {
      const pr = this.findPull(state, number);
      if (pr.state === "merged") return { merged: true, sha: pr.mergedSha!, pr: strip(pr) };
      if (pr.state !== "open") throw conflict("pr_closed", `El pull request #${number} está cerrado.`);
      const head = this.resolve(state, pr.head);
      const checks = this.checksFor(state, head);
      if (checks.status !== "success") throw conflict("checks_failing", `El CI del pull request #${number} no está en verde.`);
      const base = this.resolve(state, pr.base);
      const sha = await shortSha(repo, "merge", base.sha, head.sha, method);
      // Aplica sobre la base lo que cambió la rama desde el ancestro común.
      let ancestor: MockCommit | undefined;
      for (let current: string | null = head.sha; current && !ancestor; current = state.commits[current]?.parent ?? null) {
        if (this.descends(state, base.sha, current)) ancestor = state.commits[current];
      }
      const files = { ...base.files };
      const from = ancestor?.files ?? {};
      for (const path of new Set([...Object.keys(from), ...Object.keys(head.files)])) {
        if (from[path] === head.files[path]) continue;
        if (head.files[path] === undefined) delete files[path];
        else files[path] = head.files[path]!;
      }
      state.commits[sha] = { sha, parent: base.sha, message: `Merge #${number}: ${pr.title}`, files };
      state.branches[pr.base] = sha;
      pr.state = "merged";
      pr.mergedSha = sha;
      return { merged: true, sha, pr: strip(pr) };
    }, true);
  }
}

const strip = ({ comments: _comments, ...pr }: PullRequest & { comments?: unknown }): PullRequest => pr;

// --- En vivo (API REST de GitHub) ---------------------------------------------------------

export class LiveGitHub implements GitHubApi {
  readonly mode = "live" as const;
  constructor(private readonly token: string, private readonly apiUrl = "https://api.github.com") {}

  private call(method: string, path: string, body?: unknown) {
    return httpJson(`${this.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "agora-ai-factory",
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }

  private async refSha(repo: string, ref: string): Promise<string> {
    const { body } = await this.call("GET", `/repos/${repo}/commits/${encodeURIComponent(ref)}`);
    return String(body.sha);
  }

  private async defaultBranch(repo: string): Promise<string> {
    const { body } = await this.call("GET", `/repos/${repo}`);
    return String(body.default_branch ?? "main");
  }

  async tree(repo: string, ref?: string) {
    const name = ref ?? (await this.defaultBranch(repo));
    const sha = await this.refSha(repo, name);
    const { body } = await this.call("GET", `/repos/${repo}/git/trees/${sha}?recursive=1`);
    const entries = (body.tree as Array<{ path: string; type: string; size?: number }>)
      .filter((entry) => entry.type === "blob" || entry.type === "tree")
      .map((entry) => ({ path: entry.path, type: entry.type as "blob" | "tree", ...(entry.size !== undefined ? { size: entry.size } : {}) }));
    return { ref: name, sha, entries };
  }

  async file(repo: string, path: string, ref?: string) {
    try {
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const { body } = await this.call("GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}${query}`);
      if (Array.isArray(body) || body.type !== "file") throw badRequest("not_a_file", `«${path}» no es un archivo.`);
      const content = Buffer.from(String(body.content ?? ""), "base64").toString("utf8");
      return { path, ref: ref ?? "", content, size: Number(body.size ?? content.length) };
    } catch (error) {
      if (error instanceof Error && /respondió 404/.test(error.message)) return null;
      throw error;
    }
  }

  async createBranch(repo: string, branch: string, from?: string) {
    const base = from ?? (await this.defaultBranch(repo));
    const sha = await this.refSha(repo, base);
    try {
      await this.call("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });
      return { branch, from: base, sha, created: true };
    } catch (error) {
      if (error instanceof Error && /respondió 422/.test(error.message)) return { branch, from: base, sha: await this.refSha(repo, branch), created: false };
      throw error;
    }
  }

  async commitFiles(repo: string, branch: string, files: Array<{ path: string; content: string | null }>, message: string) {
    const headSha = await this.refSha(repo, branch);
    const { body: headCommit } = await this.call("GET", `/repos/${repo}/git/commits/${headSha}`);
    const before = await Promise.all(files.map(async (file) => (await this.file(repo, file.path, headSha))?.content ?? null));
    const { body: tree } = await this.call("POST", `/repos/${repo}/git/trees`, {
      base_tree: headCommit.tree.sha,
      tree: files.map((file) => ({ path: file.path, mode: "100644", type: "blob", ...(file.content === null ? { sha: null } : { content: file.content }) }))
    });
    const { body: commit } = await this.call("POST", `/repos/${repo}/git/commits`, { message, tree: tree.sha, parents: [headSha] });
    await this.call("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha: commit.sha, force: false });
    return {
      sha: String(commit.sha),
      url: String(commit.html_url ?? `https://github.com/${repo}/commit/${commit.sha}`),
      files: files.map((file, index) => changed(file.path, before[index] ?? null, file.content))
    };
  }

  private toPull(body: any): PullRequest {
    return {
      number: Number(body.number), url: String(body.html_url), title: String(body.title ?? ""), body: String(body.body ?? ""),
      head: String(body.head?.ref ?? ""), base: String(body.base?.ref ?? ""),
      state: body.merged_at ? "merged" : body.state === "closed" ? "closed" : "open", draft: Boolean(body.draft),
      ...(body.merge_commit_sha && body.merged_at ? { mergedSha: String(body.merge_commit_sha) } : {})
    };
  }

  async openPr(repo: string, input: { head: string; base?: string; title: string; body: string; draft?: boolean }) {
    const base = input.base ?? (await this.defaultBranch(repo));
    const owner = repo.split("/")[0]!;
    const { body: open } = await this.call("GET", `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.head}`)}&base=${encodeURIComponent(base)}`);
    if (Array.isArray(open) && open[0]) return { ...this.toPull(open[0]), created: false };
    const { body } = await this.call("POST", `/repos/${repo}/pulls`, { title: input.title, body: input.body, head: input.head, base, draft: input.draft ?? false });
    return { ...this.toPull(body), created: true };
  }

  async pull(repo: string, number: number) {
    return this.toPull((await this.call("GET", `/repos/${repo}/pulls/${number}`)).body);
  }

  async checks(repo: string, ref: string): Promise<ChecksSummary> {
    const sha = await this.refSha(repo, ref);
    const bad = new Set(["failure", "error", "cancelled", "timed_out", "action_required"]);
    const summarize = (checks: CheckRun[]): ChecksSummary => {
      const status = checks.some((c) => c.conclusion && bad.has(c.conclusion)) ? "failure"
        : checks.some((c) => c.status !== "completed") || !checks.length ? "pending" : "success";
      return { sha, status, checks };
    };

    // Check Runs API: classic PAT / GitHub App. Los Fine-grained PAT no tienen permiso «Checks».
    try {
      const { body: runs } = await this.call("GET", `/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
      const { body: combined } = await this.call("GET", `/repos/${repo}/commits/${sha}/status`);
      return summarize([
        ...((runs.check_runs ?? []) as any[]).map((run) => ({
          name: String(run.name), status: String(run.status), conclusion: run.conclusion ?? null, url: run.html_url
        })),
        ...((combined.statuses ?? []) as any[]).map((s) => ({
          name: String(s.context),
          status: s.state === "pending" ? "in_progress" : "completed",
          conclusion: s.state === "pending" ? null : s.state,
          url: s.target_url ?? undefined
        }))
      ]);
    } catch (error) {
      if (!(error instanceof Error) || !/respondió 403/.test(error.message)) throw error;
    }

    // Fallback Fine-grained: Actions (workflow runs) + Commit statuses.
    const checks: CheckRun[] = [];
    let denied = 0;
    try {
      const { body: actions } = await this.call("GET", `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`);
      for (const run of (actions.workflow_runs ?? []) as any[]) {
        const conclusion = run.conclusion ?? null;
        let failedSteps: string[] | undefined;
        if (conclusion && bad.has(String(conclusion)) && run.id) {
          try {
            const { body: jobsBody } = await this.call("GET", `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=30`);
            const steps: string[] = [];
            for (const j of (jobsBody.jobs ?? []) as any[]) {
              const badSteps = ((j.steps ?? []) as any[]).filter((s) => s.conclusion && bad.has(String(s.conclusion)));
              for (const s of badSteps) {
                steps.push(`${j.name} > ${s.name} (${s.conclusion})`);
              }
              if (badSteps.length && j.id) {
                try {
                  const logRes = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${j.id}/logs`, {
                    headers: { authorization: `Bearer ${this.token}`, "user-agent": "agora-github" },
                    signal: AbortSignal.timeout(8000)
                  });
                  if (logRes.ok) {
                    const tail = (await logRes.text()).split("\n").slice(-35).join("\n").slice(-3000);
                    if (tail.trim()) steps.push(`LOG(${j.name}):\n${tail}`);
                  }
                } catch { /* ignorar si no puede leer el log */ }
              }
            }
            if (steps.length) failedSteps = steps;
          } catch { /* ignorar si no tiene permiso de jobs */ }
        }
        checks.push({
          name: String(run.name ?? run.display_title ?? "Actions"),
          status: String(run.status ?? "completed"),
          conclusion,
          url: run.html_url,
          ...(failedSteps ? { failedSteps } : {})
        });
      }
    } catch (error) {
      if (!(error instanceof Error) || !/respondió 403/.test(error.message)) throw error;
      denied += 1;
    }
    try {
      const { body: combined } = await this.call("GET", `/repos/${repo}/commits/${sha}/status`);
      for (const s of (combined.statuses ?? []) as any[]) {
        checks.push({
          name: String(s.context),
          status: s.state === "pending" ? "in_progress" : "completed",
          conclusion: s.state === "pending" ? null : s.state,
          url: s.target_url ?? undefined
        });
      }
    } catch (error) {
      if (!(error instanceof Error) || !/respondió 403/.test(error.message)) throw error;
      denied += 1;
    }
    // Sólo es falta de permiso si GitHub negó las dos fuentes. Un commit sin ejecuciones es CI vacío (pendiente).
    if (denied === 2) {
      throw new AppError(400, "connector_forbidden",
        "El token de GitHub no puede leer el CI. En un token de grano fino, agregá Actions y Commit statuses en lectura (Checks no existe en ese tipo de token).");
    }
    return summarize(checks);
  }

  async comment(repo: string, number: number, body: string) {
    const { body: created } = await this.call("POST", `/repos/${repo}/issues/${number}/comments`, { body });
    return { id: String(created.id), url: String(created.html_url) };
  }

  async merge(repo: string, number: number, method: "merge" | "squash" | "rebase") {
    const current = await this.pull(repo, number);
    if (current.state === "merged") return { merged: true, sha: current.mergedSha ?? "", pr: current };
    const { body } = await this.call("PUT", `/repos/${repo}/pulls/${number}/merge`, { merge_method: method });
    return { merged: Boolean(body.merged), sha: String(body.sha ?? ""), pr: await this.pull(repo, number) };
  }
}
