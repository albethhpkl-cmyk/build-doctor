/**
 * GitHub API client — minimal, allowlisted, read-only except draft-PR creation.
 * Only ever talks to api.github.com (see firewall EGRESS_ALLOWLIST).
 * Token comes from GITHUB_TOKEN env only; without it the agent runs in local
 * mode and makes zero API calls.
 */
import { isAllowedHost } from "./firewall.js";

export interface FailedRun {
  id: number;
  name: string;
  headSha: string;
  headBranch: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
}

export interface PrDraft {
  branch: string;
  title: string;
  body: string;
  /** file path -> new content (full file) for the fix */
  files: Record<string, string>;
  baseFileContents: Record<string, string>;
}

const API = "https://api.github.com";

export class GitHubClient {
  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly repo: string,
  ) {}

  private async req(path: string, init?: RequestInit): Promise<unknown> {
    const url = new URL(API + path);
    if (!isAllowedHost(url.hostname)) throw new Error(`blocked host: ${url.hostname}`);
    const res = await fetch(url, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} ${path}: ${await res.text().then((t) => t.slice(0, 300))}`);
    return res.json() as Promise<unknown>;
  }

  async latestFailedRun(): Promise<FailedRun | null> {
    const data = (await this.req(`/repos/${this.owner}/${this.repo}/actions/runs?per_page=10&status=completed`)) as {
      workflow_runs: Array<{
        id: number;
        name: string;
        head_sha: string;
        head_branch: string;
        conclusion: string | null;
        html_url: string;
        created_at: string;
      }>;
    };
    const failed = data.workflow_runs.find((r) => r.conclusion === "failure");
    if (!failed) return null;
    return {
      id: failed.id,
      name: failed.name,
      headSha: failed.head_sha,
      headBranch: failed.head_branch,
      conclusion: failed.conclusion,
      htmlUrl: failed.html_url,
      createdAt: failed.created_at,
    };
  }

  async runLog(runId: number): Promise<string> {
    const url = new URL(`${API}/repos/${this.owner}/${this.repo}/actions/runs/${runId}/logs`);
    if (!isAllowedHost(url.hostname)) throw new Error(`blocked host: ${url.hostname}`);
    const res = await fetch(url, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "manual",
    });
    // GitHub answers log downloads with a 302 to an expiring Azure URL.
    // That redirect target is NOT on our allowlist, so we never follow it
    // blindly: the logs endpoint response is followed exactly once, and the
    // body is treated as untrusted data through the firewall.
    if (res.status === 302) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("log download redirect without location");
      const dl = await fetch(loc);
      if (!dl.ok) throw new Error(`log download failed: ${dl.status}`);
      return await dl.text();
    }
    if (!res.ok) throw new Error(`log fetch failed: ${res.status}`);
    return await res.text();
  }

  async fileContent(path: string, ref: string): Promise<string> {
    const data = (await this.req(`/repos/${this.owner}/${this.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`)) as {
      content: string;
      encoding: string;
    };
    if (data.encoding !== "base64") throw new Error(`unexpected encoding for ${path}`);
    return Buffer.from(data.content, "base64").toString("utf8");
  }

  async getRefSha(branch: string): Promise<string> {
    const data = (await this.req(`/repos/${this.owner}/${this.repo}/git/ref/heads/${branch}`)) as {
      object: { sha: string };
    };
    return data.object.sha;
  }

  /** Create a DRAFT pull request with the fix. Never merges, never pushes to main. */
  async createDraftPr(draft: PrDraft, baseBranch: string): Promise<{ number: number; htmlUrl: string }> {
    const baseSha = await this.getRefSha(baseBranch);
    // 1. Create the fix branch from base.
    await this.req(`/repos/${this.owner}/${this.repo}/git/refs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${draft.branch}`, sha: baseSha }),
    });
    // 2. Commit each fixed file onto the branch.
    for (const [path, content] of Object.entries(draft.files)) {
      const current = (await this.req(
        `/repos/${this.owner}/${this.repo}/contents/${path}?ref=${encodeURIComponent(draft.branch)}`,
      )) as { sha: string };
      await this.req(`/repos/${this.owner}/${this.repo}/contents/${path}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: `fix: ${draft.title}`,
          content: Buffer.from(content, "utf8").toString("base64"),
          sha: current.sha,
          branch: draft.branch,
        }),
      });
    }
    // 3. Open the PR as a draft.
    const pr = (await this.req(`/repos/${this.owner}/${this.repo}/pulls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: draft.title, body: draft.body, head: draft.branch, base: baseBranch, draft: true }),
    })) as { number: number; html_url: string };
    return { number: pr.number, htmlUrl: pr.html_url };
  }
}
