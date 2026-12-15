import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRecoveryBaseline } from './merkle';

const SHA = /^[a-f0-9]{40}$/;
const LOOKBACK = 100;

export const git = (directory: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();

export interface AccountingSnapshot {
    head: string;
    parent: string;
    root: string;
    supersedes?: string;
}

/** Search data revisions, including cursor/debt-only commits, rather than just Merkle revisions. */
export function findActiveSnapshot(directory: string, head: string, root: string): string {
    if (!SHA.test(head) || !/^0x[a-f0-9]{64}$/.test(root)) throw new Error('Invalid snapshot identity');
    if (git(directory, 'rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Incomplete Git history');
    const commits = git(directory, 'log', '--first-parent', `-${LOOKBACK + 1}`, '--format=%H', head, '--', 'data').split('\n');
    let match: { commit: string; tree: string } | undefined;
    for (const [i, commit] of commits.entries()) {
        if (i === LOOKBACK) break;
        const merkle = JSON.parse(git(directory, 'show', `${commit}:data/last_merkle.json`));
        if (merkle.merkleRoot !== root) continue;
        if (i === LOOKBACK - 1 && commits.length > LOOKBACK) throw new Error('Active snapshot reaches the history bound');
        resolveRecoveryBaseline(merkle, root);
        const tree = git(directory, 'rev-parse', `${commit}:data`);
        if (match && match.tree !== tree) throw new Error('Ambiguous accounting snapshots for active root');
        // Identical data may have been recommitted. Keep the original revision within the window.
        match = { commit, tree };
    }
    if (!match) throw new Error(`No active snapshot within ${LOOKBACK} data revisions`);
    for (const file of ['incentives.json', 'debts.json', 'distribution.json', 'breakdown/breakdown.json']) {
        git(directory, 'cat-file', '-e', `${match.commit}:data/${file}`);
    }
    return match.commit;
}

/** Only a disposable, clean checkout may be restored. A pending candidate needs an exact manual override. */
export function prepareSnapshot(directory: string, root: string, supersedes?: string): AccountingSnapshot {
    if (git(directory, 'status', '--porcelain', '--', 'data')) throw new Error('Data checkout is not clean');
    if (git(directory, 'diff', '--cached', '--name-only')) throw new Error('Index is not clean');
    const head = git(directory, 'rev-parse', 'HEAD');
    const parent = findActiveSnapshot(directory, head, root);
    const latest = git(directory, 'log', '-1', '--format=%H', head, '--', 'data');
    const pending = git(directory, 'rev-parse', `${latest}:data`) !== git(directory, 'rev-parse', `${parent}:data`);
    if (pending ? supersedes !== latest : !!supersedes) {
        throw new Error(`Unresolved candidate ${latest}; reconcile publication before an explicitly reviewed replacement`);
    }
    if (supersedes && !SHA.test(supersedes)) throw new Error('Invalid replacement SHA');
    git(directory, 'restore', `--source=${parent}`, '--staged', '--worktree', '--', 'data');
    return { head, parent, root, ...(supersedes ? { supersedes } : {}) };
}

/** No root change means no persisted cursors, debts, archives or holder-cache changes. */
export function discardUnchangedSnapshot(directory: string, snapshot: AccountingSnapshot): boolean {
    const merkle = JSON.parse(fs.readFileSync(path.join(directory, 'data/last_merkle.json'), 'utf8'));
    if (merkle.merkleRoot !== snapshot.root) return false;
    // Stage only data so restore also removes newly generated files. The preflight required clean data.
    git(directory, 'add', '--', 'data');
    git(directory, 'restore', `--source=${snapshot.head}`, '--staged', '--worktree', '--', 'data');
    return true;
}

/** Compare-and-push: never rebase a calculation onto a different accounting state. */
export function commitSnapshot(directory: string, snapshot: AccountingSnapshot, liveRoot: string): string {
    if (!SHA.test(snapshot.head) || !SHA.test(snapshot.parent) ||
        (snapshot.supersedes && !SHA.test(snapshot.supersedes))) throw new Error('Invalid snapshot identity');
    if (liveRoot !== snapshot.root) throw new Error('Active root changed during generation');
    if (git(directory, 'rev-parse', 'HEAD') !== snapshot.head ||
        git(directory, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0] !== snapshot.head) {
        throw new Error('Branch changed during generation');
    }
    const merkle = JSON.parse(fs.readFileSync(path.join(directory, 'data/last_merkle.json'), 'utf8'));
    if (merkle.merkleRoot === liveRoot) throw new Error('No new root to commit');
    resolveRecoveryBaseline(merkle, merkle.merkleRoot);
    git(directory, 'add', '--', 'data');
    if (git(directory, 'diff', '--cached', '--name-only').split('\n').some(file => !file.startsWith('data/'))) {
        throw new Error('Candidate includes non-data changes');
    }
    const message = `Generate Extra Rewards candidate\n\nAccounting-Parent: ${snapshot.parent}` +
        (snapshot.supersedes ? `\nSupersedes: ${snapshot.supersedes}` : '');
    git(directory, 'commit', '-m', message);
    const candidate = git(directory, 'rev-parse', 'HEAD');
    try {
        git(directory, 'push', 'origin', 'HEAD:refs/heads/main');
    } catch {
        // A lost push response is not permission to create or push another candidate.
        if (git(directory, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0] !== candidate) {
            throw new Error(`Candidate ${candidate} push unresolved; inspect the branch before retrying`);
        }
    }
    return candidate;
}
