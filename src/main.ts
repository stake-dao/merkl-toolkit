import "dotenv/config";
import { fetchIncentives } from "./1_incentives";
import { distribute } from "./2_distribution";
import { generateMerkle } from "./3_merkle";
import { check } from "./4_check";
import { buildBreakdown } from "./6_breakdown";
import { refreshCache } from "./7_refresh_cache";
import path from "path";
import fs from "fs";
import { prepareFirmRecovery } from "./recovery/firm_round";
import { applyPmusdRecovery, readPmusdSurplus } from "./recovery/pmusd";
import { readActiveBaseline, readActiveRoot } from "./utils/merkle";
import { getLastDistributionsData } from "./utils/distributionData";
import { getClient } from "./utils/rpc";
import { writeIncentives } from "./utils/incentives";
import { discardUnchangedSnapshot, prepareSnapshot } from "./utils/accountingSnapshot";

const main = async () => {
    const directory = path.resolve(__dirname, "..");
    const observation = await readActiveRoot();
    if (process.env.SUPERSEDES && process.env.GITHUB_ACTOR === 'stake-dao-maestro[bot]') {
        throw new Error('Automatic generation cannot replace an unresolved candidate');
    }
    const snapshot = prepareSnapshot(directory, observation.root, process.env.SUPERSEDES || undefined);
    console.log(`Accounting parent ${snapshot.parent}, active at Ethereum block ${observation.block}`);
    const dataDir = path.resolve(__dirname, "../data");
    const active = await readActiveBaseline(JSON.parse(fs.readFileSync(path.join(dataDir, "last_merkle.json"), "utf8")));
    if (active.merkleRoot !== snapshot.root) throw new Error('Active root changed during preflight');
    const client = await getClient(1);
    const recovery = await prepareFirmRecovery(dataDir, active, client);
    const updatedIncentives = await fetchIncentives();
    const pending = getLastDistributionsData().some(round => !round.sentOnchain);
    const distributed = !pending && await distribute(updatedIncentives);
    // A completed distribution saves its own incentive cursors.
    if (updatedIncentives && !distributed) writeIncentives(updatedIncentives);
    await applyPmusdRecovery(dataDir, () => client.getBlock({ blockTag: "latest" }),
        block => readPmusdSurplus(active, client, block));
    await generateMerkle(active.merkleRoot, recovery);

    // Check claims
    await check();

    // Build breakdown (user → vault → token detail)
    await buildBreakdown();

    const unchanged = discardUnchangedSnapshot(directory, snapshot);
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${!unchanged}\nhead=${snapshot.head}\nparent=${snapshot.parent}\nroot=${snapshot.root}\nblock=${observation.block}\n`);
    }
    if (unchanged) return;

    // Refresh caches via Cloudflare worker
    await refreshCache();
};

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
