import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ExtraInputs, digest } from "../recovery/extra_transport";
import { validateExtraRound } from "../recovery/extra_validate";
import { generateMerkleTree } from "../utils/merkle";
import { TREASURY_ADDRESS } from "../constants";

test("capture replays without a loader; missing, changed, future and write requests fail closed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "extra-inputs-"));
    try {
        const request = { rpc: "https://mainnet.gateway.tenderly.co", method: "eth_getCode", params: ["0x1234", "0x64"] };
        const capture = new ExtraInputs(dir, true);
        await capture.read(request, async () => "0xabcd");
        const name = fs.readdirSync(dir)[0], file = path.join(dir, name);
        const replay = new ExtraInputs(dir, false, { [name]: digest(fs.readFileSync(file)) });
        await capture.read({ method: "eth_chainId", params: undefined }, async () => "0x1");
        assert.equal(await capture.read({ method: "eth_chainId", params: undefined }, async () => { throw new Error("Unexpected reread"); }), "0x1");
        assert.equal(await replay.rpc("eth_getCode", ["0x1234", "latest"], 100), "0xabcd");
        await assert.rejects(replay.rpc("eth_getCode", ["0x5678", "latest"], 100), /Offline input missing/);
        await assert.rejects(replay.rpc("eth_getCode", ["0x1234", "0x65"], 100), /beyond cutoff/);
        await assert.rejects(replay.rpc("eth_sendRawTransaction", ["0x1234"], 100), /Forbidden RPC/);
        await assert.rejects(replay.api("https://api-lending.stakedao.org/v1/graphql", "post", '{"query":"mutation { refresh }"}'), /Unexpected API/);
        fs.appendFileSync(file, " ");
        await assert.rejects(replay.rpc("eth_getCode", ["0x1234", "latest"], 100), /digest mismatch/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("replacement and ordinary successor conserve debts and windows; corrupt accounting is rejected", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "extra-round-"));
    const user = "0x1111111111111111111111111111111111111111";
    const other = "0x2222222222222222222222222222222222222222";
    const token = "0x3333333333333333333333333333333333333333";
    const pair = `${user}-${token}`, otherPair = `${other}-${token}`;
    const put = (folder: string, file: string, value: unknown) => {
        fs.mkdirSync(path.dirname(path.join(dir, folder, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, folder, file), JSON.stringify(value));
    };
    const index = [{ blockNumber: 10, timestamp: 110, sentOnchain: true }];
    const incentive = { id: 1, start: "100", end: "150", amount: "100", distributedUntil: "110", ended: false, vault: user, reward: token };
    const baseline = generateMerkleTree({ [user]: { [token]: "100" }, [other]: { [token]: "5" }, [TREASURY_ADDRESS]: { [token]: "3" } });
    try {
        put("parent", "distribution.json", index);
        put("parent", "incentives.json", [incentive]);
        put("parent", "last_merkle.json", baseline);
        put("parent", "debts.json", { [user]: { [token]: "7" } });
        put("parent", "breakdown/earned.json", {});
        let earned: any = {};
        for (const [folder, timestamp, block, start, payouts, totals] of [
            ["candidate", 130, 30, 110, [30, 10], [123, 15]],
            ["next", 150, 50, 130, [10, 30], [133, 45]],
        ] as const) {
            index.push({ blockNumber: block, timestamp, sentOnchain: true });
            put(folder, "distribution.json", index);
            put(folder, "incentives.json", [{ ...incentive, distributedUntil: String(timestamp), ended: timestamp === 150 }]);
            const tree = generateMerkleTree({ [user]: { [token]: String(totals[0]) }, [other]: { [token]: String(totals[1]) }, [TREASURY_ADDRESS]: { [token]: "10" } });
            put(folder, "last_merkle.json", tree);
            put(folder, `distributions/${timestamp}/merkle.json`, tree);
            put(folder, `distributions/${timestamp}/distribution.json`, { timestamp, blockNumber: block, incentives: [{ vault: user, token: { address: token }, distribution: { incentiveId: 1, incentivePerSecond: "2", amountToDistribute: "40" }, users: [{ user, amount: String(payouts[0]) }, { user: other, amount: String(payouts[1]) }] }] });
            put(folder, `distributions/${timestamp}/gauges/${user}.json`, { windows: [{ incentiveId: 1, startTimestamp: start, endTimestamp: timestamp }] });
            earned = { [pair]: [...(earned[pair] ?? []), { timestamp, amount: String(payouts[0]) }], [otherPair]: [...(earned[otherPair] ?? []), { timestamp, amount: String(payouts[1]) }] };
            put(folder, "breakdown/earned.json", earned);
            put(folder, "breakdown/meta.json", { lastProcessedTimestamp: timestamp, lastScannedBlock: block });
        }
        assert.equal(validateExtraRound(path.join(dir, "parent"), path.join(dir, "candidate")).increasedPairs, 3);
        assert.equal(validateExtraRound(path.join(dir, "candidate"), path.join(dir, "next")).windows[0].start, 130);
        put("candidate", "debts.json", { [user]: { [token]: "7" } });
        assert.throws(() => validateExtraRound(path.join(dir, "parent"), path.join(dir, "candidate")));
        fs.unlinkSync(path.join(dir, "candidate/debts.json"));
        put("next", `distributions/150/gauges/${user}.json`, { windows: [{ incentiveId: 1, startTimestamp: 110, endTimestamp: 150 }] });
        assert.throws(() => validateExtraRound(path.join(dir, "candidate"), path.join(dir, "next")), /gap\/overlap/);
        put("pending", "last_merkle.json", generateMerkleTree({ [user]: { [token]: "124" } }));
        assert.throws(() => validateExtraRound(path.join(dir, "parent"), path.join(dir, "candidate"), path.join(dir, "pending")), /Pending entitlement decreased/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("CLI refuses tracked data and existing evidence destinations", () => {
    const invoke = (output: string) => execFileSync(process.execPath, ["--import", "tsx", "src/recovery/extra.ts", "record", output, "26622560", "0x" + "a".repeat(64), "26623240", "0x" + "b".repeat(64)], { stdio: "pipe" });
    assert.throws(() => invoke("data"), /Output must/);
    assert.throws(() => invoke("src"), /Output must/);
});
