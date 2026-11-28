import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface IsolatedWorktree {
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  relativeSubdir: string;
  workingDir: string;
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await git(["rev-parse", "--is-inside-work-tree"], dir);
    return true;
  } catch {
    return false;
  }
}

export async function createIsolatedWorktree(
  targetDir: string,
  label: string
): Promise<IsolatedWorktree> {
  const absTarget = path.resolve(targetDir);
  if (!fs.existsSync(absTarget)) {
    throw new Error(`Directory does not exist: ${absTarget}`);
  }

  let repoRoot: string;
  try {
    repoRoot = await git(["rev-parse", "--show-toplevel"], absTarget);
  } catch {
    throw new Error(
      `Cannot create isolated worktree: "${absTarget}" is not inside a git repository.`
    );
  }

  const relativeSubdir = path.relative(repoRoot, absTarget);
  const safeLabel = label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "task";
  const suffix = crypto.randomBytes(3).toString("hex");
  const slug = `${safeLabel}-${suffix}`;
  const branchName = `agy-worker/${slug}`;
  const baseDir = path.join(os.tmpdir(), "agy-workers-wt");
  fs.mkdirSync(baseDir, { recursive: true });
  const worktreePath = path.join(baseDir, slug);

  await git(["worktree", "add", "-b", branchName, worktreePath, "HEAD"], repoRoot);

  const workingDir = relativeSubdir
    ? path.join(worktreePath, relativeSubdir)
    : worktreePath;

  return {
    repoRoot,
    worktreePath,
    branchName,
    relativeSubdir,
    workingDir,
  };
}

export async function removeIsolatedWorktree(
  wt: IsolatedWorktree
): Promise<void> {
  try {
    await git(["worktree", "remove", "--force", wt.worktreePath], wt.repoRoot);
  } catch {
    // Fallback if already removed manually
    if (fs.existsSync(wt.worktreePath)) {
      fs.rmSync(wt.worktreePath, { recursive: true, force: true });
    }
    try {
      await git(["worktree", "prune"], wt.repoRoot);
    } catch {
      // ignore
    }
  }
  try {
    await git(["branch", "-D", wt.branchName], wt.repoRoot);
  } catch {
    // ignore if branch was merged or deleted
  }
}

export async function getGitDiff(dir: string, maxChars = 40000): Promise<string> {
  const absDir = path.resolve(dir);
  if (!(await isGitRepo(absDir))) {
    return "";
  }
  try {
    const status = await git(["status", "--short"], absDir);
    const diff = await git(["diff", "HEAD"], absDir);
    const combined = [
      status ? `GIT STATUS:\n${status}` : "",
      diff ? `GIT DIFF (HEAD):\n${diff}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    if (combined.length > maxChars) {
      return `${combined.slice(0, maxChars)}\n\n... [truncated at ${maxChars} chars]`;
    }
    return combined;
  } catch {
    return "";
  }
}
