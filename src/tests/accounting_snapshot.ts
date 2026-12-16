import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { commitSnapshot, discardUnchangedSnapshot, findActiveSnapshot, git, prepareSnapshot } from '../utils/accountingSnapshot';
import { createCombineDistribution, generateMerkleTree } from '../utils/merkle';
import { TREASURY_ADDRESS } from '../constants';

const user = '0x1111111111111111111111111111111111111111';
const token = '0x2222222222222222222222222222222222222222';
const tree = (amount: string) => generateMerkleTree({ [user]: { [token]: amount } });

function fixture(t: { after: (fn: () => void) => void }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounting-snapshot-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    git(dir, 'init', '--initial-branch=main');
    git(dir, 'config', 'user.name', 'Snapshot test');
    git(dir, 'config', 'user.email', 'snapshot@example.invalid');
    git(dir, 'config', 'commit.gpgsign', 'false');
    fs.mkdirSync(path.join(dir, 'remote.git'));
    git(path.join(dir, 'remote.git'), 'init', '--bare', '--initial-branch=main');
    git(dir, 'remote', 'add', 'origin', path.join(dir, 'remote.git'));
    const write = (file: string, value: unknown) => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
    };
    const commit = (message: string) => {
        git(dir, 'add', '--', 'data'); git(dir, 'commit', '-m', message);
        git(dir, 'push', 'origin', 'main'); return git(dir, 'rev-parse', 'HEAD');
    };
    write('data/last_merkle.json', tree('100'));
    write('data/incentives.json', [{ distributedUntil: 10 }]);
    write('data/debts.json', { [user]: { [token]: '9' } });
    write('data/distribution.json', [{ timestamp: 10, blockNumber: 1, sentOnchain: true }]);
    write('data/breakdown/breakdown.json', {});
    const a = commit('Confirmed A');
    return { dir, write, commit, a };
}

test('normal generation publishes one candidate, then activation selects it without a pointer commit', t => {
    const { dir, write, a } = fixture(t);
    assert.throws(() => prepareSnapshot(dir, tree('100').merkleRoot, a), /No unresolved candidate/);
    const snapshot = prepareSnapshot(dir, tree('100').merkleRoot);
    assert.equal(snapshot.parent, a);
    write('data/last_merkle.json', tree('113'));
    write('data/incentives.json', [{ distributedUntil: 20 }]);
    assert.equal(discardUnchangedSnapshot(dir, snapshot), false);
    const b = commitSnapshot(dir, snapshot, snapshot.root);
    assert.match(git(dir, 'log', '-1', '--format=%B'), new RegExp(`Accounting-Parent: ${a}`));
    assert.equal(git(dir, 'rev-parse', 'origin/main'), b);
    assert.throws(() => prepareSnapshot(dir, snapshot.root), /Unresolved candidate/);
    assert.equal(prepareSnapshot(dir, tree('113').merkleRoot).parent, b);
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '2');
});

test('reviewed replacement restores cursors, debts and deletions before recalculating', t => {
    const { dir, write, commit, a } = fixture(t);
    write('data/last_merkle.json', tree('114'));
    write('data/incentives.json', [{ distributedUntil: 20 }]);
    write('data/debts.json', {});
    write('data/rejected-only.json', { timestamp: 20 });
    const b = commit('Rejected B');
    git(dir, 'commit', '--allow-empty', '-m', 'Code update without accounting changes');
    git(dir, 'push', 'origin', 'main');
    assert.equal(findActiveSnapshot(dir, b, tree('100').merkleRoot), a);
    assert.throws(() => prepareSnapshot(dir, tree('100').merkleRoot), /Unresolved candidate/);
    assert.throws(() => prepareSnapshot(dir, tree('100').merkleRoot, git(dir, 'rev-parse', 'HEAD')), /Unresolved candidate/);
    assert.throws(() => prepareSnapshot(dir, tree('100').merkleRoot, a), /Unresolved candidate/);
    const snapshot = prepareSnapshot(dir, tree('100').merkleRoot, b);
    const restored = git(dir, 'write-tree');
    assert.equal(git(dir, 'rev-parse', `${restored}:data`), git(dir, 'rev-parse', `${a}:data`));
    assert.equal(fs.existsSync(path.join(dir, 'data/rejected-only.json')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'data/incentives.json'), 'utf8')), [{ distributedUntil: 10 }]);
    const debts = JSON.parse(fs.readFileSync(path.join(dir, 'data/debts.json'), 'utf8'));
    const amounts = createCombineDistribution({ timestamp: 30, blockNumber: 3, incentives: [{
        vault: user, token: { address: token, decimals: 18, symbol: 'TOK' },
        distribution: { incentiveId: 1, amountToDistribute: 13n, incentivePerSecond: 1n },
        users: [{ user, balance: '1', share: '1', amount: '13' }],
    }] }, tree('100'), debts);
    assert.equal(amounts[user][token], '104');
    assert.equal(amounts[TREASURY_ADDRESS][token], '9');
    write('data/last_merkle.json', generateMerkleTree(amounts));
    write('data/debts.json', debts);
    const c = commitSnapshot(dir, snapshot, snapshot.root);
    assert.match(git(dir, 'log', '-1', '--format=%B'), new RegExp(`Supersedes: ${b}`));
    assert.equal(findActiveSnapshot(dir, c, snapshot.root), a);
    assert.equal(findActiveSnapshot(dir, c, generateMerkleTree(amounts).merkleRoot), c);
});

test('no new root discards new files and cursor/debt/cache edits without a commit', t => {
    const { dir, write, a } = fixture(t);
    const snapshot = prepareSnapshot(dir, tree('100').merkleRoot);
    write('data/incentives.json', [{ distributedUntil: 999 }]);
    write('data/debts.json', {});
    write('data/holders/new.json', { balance: 2 });
    assert.equal(discardUnchangedSnapshot(dir, snapshot), true);
    assert.equal(git(dir, 'status', '--porcelain', '--', 'data'), '');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), a);
    assert.equal(fs.existsSync(path.join(dir, 'data/holders/new.json')), false);
});

test('unknown, ambiguous or tampered snapshots and changed branch/root are refused', t => {
    const { dir, write, commit, a } = fixture(t);
    assert.throws(() => findActiveSnapshot(dir, a, tree('999').merkleRoot), /No active snapshot/);
    const snapshot = prepareSnapshot(dir, tree('100').merkleRoot);
    write('data/last_merkle.json', tree('113'));
    assert.throws(() => commitSnapshot(dir, snapshot, tree('114').merkleRoot), /Active root changed/);
    const b = commit('Concurrent writer');
    assert.throws(() => commitSnapshot(dir, snapshot, snapshot.root), /Branch changed/);
    write('data/debts.json', {});
    const ambiguous = commit('Same root, different accounting');
    assert.throws(() => findActiveSnapshot(dir, ambiguous, tree('113').merkleRoot), /Ambiguous/);
    write('data/last_merkle.json', { ...tree('200'), merkleRoot: tree('300').merkleRoot });
    const tampered = commit('False root label');
    assert.throws(() => findActiveSnapshot(dir, tampered, tree('300').merkleRoot), /root mismatch/);
    assert.notEqual(a, b);
});
