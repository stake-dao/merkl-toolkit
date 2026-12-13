import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getAddress } from "viem";
import { generateMerkleTree } from "../utils/merkle";
import { TREASURY_ADDRESS } from "../constants";

const read = (dir: string, name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
const key = (user: string, token: string) => `${getAddress(user)}-${getAddress(token)}`;
function amounts(tree: any) {
    const result = new Map<string, bigint>();
    const input: Record<string, Record<string, string>> = {};
    for (const [user, row] of Object.entries<any>(tree.claims)) {
        for (const [token, leaf] of Object.entries<any>(row.tokens)) {
            const pair = key(user, token);
            assert(!result.has(pair), "Duplicate claim");
            assert(/^\d+$/.test(leaf.amount));
            result.set(pair, BigInt(leaf.amount));
            (input[getAddress(user)] ??= {})[getAddress(token)] = leaf.amount;
        }
    }
    assert.deepEqual(generateMerkleTree(input), tree, "Tree or proof mismatch");
    return result;
}

/** Check observable files independently of the producer's allocation and debt helpers. */
export function validateExtraRound(before: string, after: string, pending?: string) {
    const oldIndex = read(before, "distribution.json"), index = read(after, "distribution.json");
    assert.equal(index.length, oldIndex.length + 1);
    assert.deepEqual(index.slice(0, -1), oldIndex, "Historical index changed");
    const last = index.at(-1);
    assert(last.sentOnchain && last.timestamp > oldIndex.at(-1).timestamp && last.blockNumber > oldIndex.at(-1).blockNumber);
    const roundDir = `distributions/${last.timestamp}`;
    const distribution = read(after, `${roundDir}/distribution.json`);
    assert.equal(distribution.timestamp, last.timestamp);
    assert.equal(distribution.blockNumber, last.blockNumber);
    const tree = read(after, "last_merkle.json");
    assert.deepEqual(tree, read(after, `${roundDir}/merkle.json`));
    const previous = amounts(read(before, "last_merkle.json")), actual = amounts(tree);
    const oldIncentives = new Map<number, any>(read(before, "incentives.json").map((r: any) => [r.id, r]));
    const incentives: any[] = read(after, "incentives.json");
    assert.equal(new Set(incentives.map(i => i.id)).size, incentives.length);
    assert([...oldIncentives.keys()].every(id => incentives.some(i => i.id === id)), "Missing campaign");
    const windows: any[] = [];
    const rewards = new Map<string, bigint>();
    for (const incentive of incentives) {
        const prior = oldIncentives.get(incentive.id);
        if (prior) {
            const { distributedUntil: a, ended: b, ...identity } = prior;
            const { distributedUntil: c, ended: d, ...current } = incentive;
            assert.deepEqual(current, identity, `Campaign ${incentive.id} changed`);
        }
        const start = Math.max(Number(incentive.start), Number(prior?.distributedUntil ?? incentive.start));
        const end = Math.min(Number(incentive.end), last.timestamp);
        const rows = distribution.incentives.filter((r: any) => r.distribution.incentiveId === incentive.id);
        if (prior?.ended || start >= end) {
            assert.equal(rows.length, 0, `Repeated campaign ${incentive.id}`);
            if (prior) assert.equal(incentive.distributedUntil, prior.distributedUntil, "Cursor changed without a window");
            continue;
        }
        assert.equal(rows.length, 1, `Missing/duplicate window ${incentive.id}`);
        const row = rows[0];
        assert.equal(row.vault, incentive.vault);
        assert.equal(row.token.address, incentive.reward);
        const gauge = read(after, `${roundDir}/gauges/${incentive.vault}.json`);
        const recorded = gauge.windows.filter((w: any) => w.incentiveId === incentive.id);
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0].startTimestamp, start, "Window gap/overlap");
        assert.equal(recorded[0].endTimestamp, end, "Window cutoff mismatch");
        const rate = BigInt(incentive.amount) / (BigInt(incentive.end) - BigInt(incentive.start));
        const pot = rate * BigInt(end - start);
        assert.equal(BigInt(row.distribution.incentivePerSecond), rate);
        assert.equal(BigInt(row.distribution.amountToDistribute), pot);
        assert.equal(BigInt(incentive.distributedUntil), BigInt(end));
        assert.equal(incentive.ended, end === Number(incentive.end));
        let sum = 0n;
        const seen = new Set<string>();
        for (const user of row.users) {
            const pair = key(user.user, incentive.reward), value = BigInt(user.amount);
            assert(!seen.has(pair) && value >= 0n);
            seen.add(pair);
            sum += value;
            rewards.set(pair, (rewards.get(pair) ?? 0n) + value);
        }
        assert.equal(sum, pot, "Campaign does not conserve rewards");
        windows.push({ id: incentive.id, start, end, pot: pot.toString() });
    }
    assert.equal(distribution.incentives.length, windows.length, "Unexpected campaign/recovery row");
    const debts = fs.existsSync(path.join(before, "debts.json")) ? read(before, "debts.json") : {};
    const expected = new Map(previous);
    for (const [pair, reward] of rewards) {
        const [user, token] = pair.split("-");
        const debt = BigInt(debts[user]?.[token] ?? "0");
        const redirect = debt < reward ? debt : reward;
        expected.set(pair, (expected.get(pair) ?? 0n) + reward - redirect);
        if (redirect) {
            const treasury = key(TREASURY_ADDRESS, token);
            expected.set(treasury, (expected.get(treasury) ?? 0n) + redirect);
            if (debt === redirect) delete debts[user][token];
            else debts[user][token] = String(debt - redirect);
            if (!Object.keys(debts[user]).length) delete debts[user];
        }
    }
    assert.deepEqual(actual, expected, "Cumulative rewards/debt redirects differ");
    assert.deepEqual(fs.existsSync(path.join(after, "debts.json")) ? read(after, "debts.json") : {}, debts);
    for (const [pair, value] of previous) assert(actual.get(pair)! >= value, "Published entitlement decreased");
    if (pending) for (const [pair, value] of amounts(read(pending, "last_merkle.json"))) {
        assert(actual.has(pair) && actual.get(pair)! >= value, `Pending entitlement decreased: ${pair}`);
    }
    const meta = read(after, "breakdown/meta.json");
    assert.equal(meta.lastProcessedTimestamp, last.timestamp);
    assert.equal(meta.lastScannedBlock, last.blockNumber);
    const oldEarned = read(before, "breakdown/earned.json"), earned = read(after, "breakdown/earned.json");
    for (const pair of new Set([...Object.keys(oldEarned), ...Object.keys(earned)])) {
        const rows = earned[pair] ?? [], old = oldEarned[pair] ?? [];
        assert.deepEqual(rows.slice(0, old.length), old, "Historical breakdown changed");
        assert(rows.slice(old.length).every((r: any) => r.timestamp === last.timestamp), "Rejected or duplicate breakdown window");
        const total = rows.slice(old.length).reduce((sum: bigint, r: any) => sum + BigInt(r.amount), 0n);
        assert.equal(total, rewards.get(pair) ?? 0n, "Breakdown earnings mismatch");
    }
    return { root: tree.merkleRoot, block: last.blockNumber, timestamp: last.timestamp, leaves: actual.size, windows,
        increasedPairs: [...actual].filter(([pair, value]) => value > (previous.get(pair) ?? 0n)).length };
}
