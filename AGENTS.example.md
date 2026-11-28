# Working with `agy-workers` (OpenCode SDK MCP)

You have access to a team of external AI coding workers via the `worker_*` and `council_debate` MCP tools. They run through OpenCode and can read/edit the repository directly.

## When to Delegate
- **Large or separable coding tasks**: Use `worker_delegate` (`mode: "code"`) to delegate well-scoped features, refactors, boilerplate, or test suites. Use `isolated_worktree: true` whenever you are also editing the same repository concurrently.
- **Long-running tasks**: Pass `background: true` (or let a long call promote to background), then monitor with `worker_status(session_id, wait_seconds=60)`.
- **Iterating on a worker's output**: Use `worker_followup(session_id, message)` instead of starting a brand-new session so the worker keeps full context.
- **Independent second-pair-of-eyes code review**: Before finishing a substantial change, run `worker_review` (strictly read-only) with a different model than the one that wrote the code.
- **Parallelizable subtasks**: Use `worker_parallel` to explore multiple modules or implement independent pieces concurrently.
- **High-stakes architecture decisions or being stuck**: Use `council_debate` (pass `directory` so members can inspect real code read-only).

## Verification Discipline (Mandatory)
- Worker edits and reviews are **unverified until you check them**.
- After any `code`-mode worker finishes, always call `worker_diff(session_id)` to inspect its changes and run relevant tests/build checks yourself before accepting, merging a worktree branch, or reporting completion to the user.
- If a worker goes off-track or stalls, stop it with `worker_control(session_id, action="abort")` and undo unwanted edits with `action="revert"`.
- Clean up finished isolated worktrees with `worker_control(session_id, action="delete")` once you have merged or discarded their changes.
