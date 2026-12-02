export interface ObservedCheck {
    command: string;
    /** Directory relative to the project root; absent for the root itself. */
    cwd?: string;
}
/**
 * Reduce a check command a host observed (`cd pkg && CI=1 timeout 600 pnpm test`) to the single invocation the
 * sandbox runs plus its working directory. Anything that needs a real shell to mean the same thing is refused
 * rather than approximated, so the verified command is exactly what the host ran. A trailing `2>&1` and a final
 * `| tail -N` or `| head -N` only shape what the host printed: the sandbox captures both streams and replays the check
 * itself, so its exit code is the check's own rather than the trimming filter's.
 */
export declare function normalizeObservedCheck(command: string, projectRoot: string): ObservedCheck | undefined;
/**
 * The allowed checks a verifier may rerun out of a command a host observed (`cd app && python3 - <<EOF … EOF; npx vitest run src
 * 2>&1 | grep -E "Tests|FAIL"`): each top-level segment that reduces to a check on its own, output filters dropped, run
 * in the directory the segments before it changed to. Heredoc bodies and every other segment are left out: their edits
 * are in the recorded tree the checks rerun on, and nothing else of them is run. The host's exit was the whole line's,
 * so it proves nothing here; only the rerun is evidence. `normalizeObservedCheck` itself still refuses all of this.
 */
export declare function rerunChecksOf(command: string, projectRoot: string): ObservedCheck[];