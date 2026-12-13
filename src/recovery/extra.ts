import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ExtraInputs, digest } from "./extra_transport";
import { validateExtraRound } from "./extra_validate";

const PUBLISHED = "afbefc7285b102ce2459ba807d164e84e01034a0";
const REJECTED = "972469bb0438177360ca2b949ebc883ed9454b8f";
const ROOT = "0x9d65044e2097759c29ab524e54200fef5c8ea50cb31d6b48291701fca0763ad1";
const HINT = "data/holders/0xc26B3B2d60985606da7381826AC7da9F5382c176/index.json";
const SOURCE = path.resolve(__dirname, "../..");
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
const environment = { PATH: process.env.PATH!, HOME: process.env.HOME!, LANG: "C.UTF-8" };
const git = (cwd: string, args: string[], env = environment) => execFileSync("git", args, { cwd, env, maxBuffer: 128 * 1024 * 1024 });
function files(dir: string, prefix = ""): string[] {
    return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
        const name = path.join(prefix, entry.name);
        assert(!entry.isSymbolicLink(), `Unexpected symlink: ${name}`);
        return entry.isDirectory() ? files(dir, name) : [name];
    }).sort();
}
const hashes = (dir: string) => Object.fromEntries(files(dir).map(f => [f, digest(fs.readFileSync(path.join(dir, f)))]));

function archive(repo: string, commit: string, destination: string, names: string[]) {
    fs.mkdirSync(destination, { recursive: true });
    execFileSync("tar", ["-xf", "-", "-C", destination], { input: git(repo, ["archive", commit, ...names]) });
}

async function worker(output: string, stage: "candidate" | "next") {
    // This file must execute from the copied source, never the caller's checkout.
    assert.equal(SOURCE, path.join(output, stage));
    assert.equal(process.cwd(), SOURCE);
    const manifest = read(path.join(output, "manifest.json"));
    const block = manifest[stage];
    const tape = new ExtraInputs(manifest.inputs, manifest.mode === "record", manifest.inputHashes);
    const header = await tape.rpc("eth_getBlockByNumber", ["0x" + block.number.toString(16), false], block.number);
    assert.equal(header.hash, block.hash, "Cutoff block hash changed");
    assert.equal(Number(BigInt(header.number)), block.number);
    const adoptedRoot = stage === "next" ? read(path.join(output, "candidate/data/last_merkle.json")).merkleRoot : undefined;
    tape.install(block.number, Number(BigInt(header.timestamp)), adoptedRoot);
    const { readActiveBaseline } = require("../utils/merkle");
    const { getClient } = require("../utils/rpc");
    const data = path.join(SOURCE, "data");
    const active = await readActiveBaseline(read(path.join(data, "last_merkle.json")));
    assert.equal(active.merkleRoot, adoptedRoot ?? ROOT);
    const client = await getClient(1);
    assert.equal(await require("./firm_round").prepareFirmRecovery(data, active, client), undefined, "Unexpected FiRM recovery");
    assert(read(path.join(data, "distribution.json")).every((r: any) => r.sentOnchain), "Unfinished generation");
    const incentives = await require("../1_incentives").fetchIncentives();
    assert.equal(await require("../2_distribution").distribute(incentives), true, "No new distribution");
    await require("./pmusd").applyPmusdRecovery(data,
        () => Promise.reject(new Error("Unexpected pmUSD recovery")),
        () => Promise.reject(new Error("Unexpected pmUSD surplus read")));
    await require("../3_merkle").generateMerkle(active.merkleRoot);
    await require("../4_check").check();
    await require("../6_breakdown").buildBreakdown();
    // Intentionally no refreshCache, src/main.ts, git push, signing, or dispatch.
    write(path.join(output, `${stage}-header.json`), header);
}

async function main() {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === "worker") {
        assert(args[1] === "candidate" || args[1] === "next");
        return worker(path.resolve(args[0]), args[1]);
    }
    assert(mode === "record" || mode === "replay", "Usage: extra.ts record OUTPUT BLOCK HASH NEXT_BLOCK NEXT_HASH | replay CAPTURE OUTPUT");
    assert.equal(args.length, mode === "record" ? 5 : 2, "Wrong argument count");
    const output = path.resolve(args[mode === "record" ? 0 : 1]);
    assert(!fs.existsSync(output), "Output must be a new directory; prior evidence is never overwritten");
    assert(output.startsWith(path.join(SOURCE, ".amp/in/")), "Output must be under this isolated checkout's .amp/in/");
    const sourceFiles = ["src", "config", "package.json", "pnpm-lock.yaml", "tsconfig.json"];
    const sourceHashes = Object.fromEntries(sourceFiles.flatMap(f => fs.statSync(path.join(SOURCE, f)).isDirectory()
        ? files(path.join(SOURCE, f)).map(n => path.join(f, n)) : [f]).map(f => [f, digest(fs.readFileSync(path.join(SOURCE, f)))]));
    let manifest: any;
    if (mode === "record") {
        const [number, hash, nextNumber, nextHash] = [Number(args[1]), args[2], Number(args[3]), args[4]];
        assert(Number.isSafeInteger(number) && number > 26601461 && Number.isSafeInteger(nextNumber) && nextNumber > number);
        assert(/^0x[0-9a-f]{64}$/.test(hash) && /^0x[0-9a-f]{64}$/.test(nextHash));
        assert.equal(git(SOURCE, ["status", "--porcelain", "--untracked-files=all", "--", ...sourceFiles]).toString(), "", "Commit the reviewed sources before capture");
        manifest = { schema: 1, mode, published: PUBLISHED, rejected: REJECTED, base: git(SOURCE, ["rev-parse", "HEAD"]).toString().trim(), candidate: { number, hash }, next: { number: nextNumber, hash: nextHash },
            sourceHashes, node: process.version, inputs: path.join(output, "inputs"), hint: { commit: REJECTED, path: HINT },
            scope: "Offline rehearsal, no publication approval. Next round assumes candidate root adoption only." };
    } else {
        const capture = path.resolve(args[0]);
        manifest = read(path.join(capture, "manifest.json"));
        assert.equal(manifest.schema, 1);
        assert.equal(manifest.published, PUBLISHED);
        assert.equal(manifest.rejected, REJECTED);
        assert.deepEqual(sourceHashes, manifest.sourceHashes, "Producer/tooling sources changed; capture again");
        assert.equal(process.version, manifest.node, "Node version changed");
        assert(manifest.inputHashes && manifest.result, "Incomplete capture");
        manifest = { ...manifest, mode, inputs: path.join(capture, "inputs") };
        assert.deepEqual(hashes(manifest.inputs), manifest.inputHashes, "Input evidence changed");
    }
    assert.equal(git(SOURCE, ["rev-parse", `${REJECTED}^`]).toString().trim(), PUBLISHED);
    assert(/^[a-f0-9]{40}$/.test(manifest.base), "Full Git base required");
    git(SOURCE, ["merge-base", "--is-ancestor", REJECTED, manifest.base]);
    assert.equal(git(SOURCE, ["log", "--format=%H", `${REJECTED}..${manifest.base}`, "--", "data"]).toString(), "", "Accounting changed after the rejected round; reconcile again");
    fs.mkdirSync(output, { recursive: true });
    if (mode === "record") fs.mkdirSync(manifest.inputs);
    write(path.join(output, "manifest.json"), manifest);
    // Only the active parent Merkle is needed; keep all historical distribution rows
    // for recovery-marker scans and preserve the rest of history as Git objects.
    const parentIndex = JSON.parse(git(SOURCE, ["show", `${PUBLISHED}:data/distribution.json`]).toString());
    const parentFiles = git(SOURCE, ["ls-tree", "-r", "--name-only", PUBLISHED, "data"]).toString().trim().split("\n").filter(f =>
        /^data\/(holders|recoveries|breakdown)\//.test(f) ||
        /^data\/(incentives|debts|distribution|last_merkle)\.json$/.test(f) ||
        /^data\/distributions\/\d+\/distribution\.json$/.test(f) ||
        f === `data/distributions/${parentIndex.at(-1).timestamp}/merkle.json`);
    archive(SOURCE, PUBLISHED, path.join(output, "published"), parentFiles);
    archive(SOURCE, REJECTED, path.join(output, "rejected"), ["data/last_merkle.json", HINT]);
    const results: any = {};
    for (const stage of ["candidate", "next"] as const) {
        const destination = path.join(output, stage);
        fs.mkdirSync(destination);
        for (const file of sourceFiles) fs.cpSync(path.join(SOURCE, file), path.join(destination, file), { recursive: true });
        fs.symlinkSync(path.join(SOURCE, "node_modules"), path.join(destination, "node_modules"));
        const before = path.join(output, stage === "candidate" ? "published" : "candidate", "data");
        fs.cpSync(before, path.join(destination, "data"), { recursive: true });
        if (stage === "candidate") {
            assert(!fs.existsSync(path.join(destination, HINT)), "Hint would overwrite published state");
            fs.mkdirSync(path.dirname(path.join(destination, HINT)), { recursive: true });
            fs.copyFileSync(path.join(output, "rejected", HINT), path.join(destination, HINT));
        }
        const log = fs.openSync(path.join(output, `${stage}.log`), "wx");
        try {
            execFileSync(process.execPath, ["--import", "tsx", "src/recovery/extra.ts", "worker", output, stage], { cwd: destination, env: environment, stdio: ["ignore", log, log] });
        } finally { fs.closeSync(log); }
        results[stage] = validateExtraRound(before, path.join(destination, "data"), stage === "candidate" ? path.join(output, "rejected/data") : undefined);
        results[stage].files = hashes(path.join(destination, "data"));
    }
    // Preserve reviewed code-only descendants and the rejected artifacts in Git.
    // The accounting baseline is still the published snapshot, not the Git parent.
    const bare = path.join(output, "forward.git");
    git(output, ["init", "--bare", "--quiet", bare]);
    const objects = git(SOURCE, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).toString().trim();
    fs.writeFileSync(path.join(bare, "objects/info/alternates"), objects + "\n");
    let parent = manifest.base;
    for (const stage of ["candidate", "next"] as const) {
        const worktree = path.join(output, stage);
        const env = { ...environment, GIT_DIR: bare, GIT_WORK_TREE: worktree,
            GIT_AUTHOR_NAME: "Extra recovery rehearsal", GIT_AUTHOR_EMAIL: "offline@example.invalid",
            GIT_COMMITTER_NAME: "Extra recovery rehearsal", GIT_COMMITTER_EMAIL: "offline@example.invalid",
            GIT_AUTHOR_DATE: `${results[stage].timestamp} +0000`, GIT_COMMITTER_DATE: `${results[stage].timestamp} +0000` };
        git(worktree, ["read-tree", parent], env);
        const updates = ["data/distribution.json", "data/incentives.json", "data/last_merkle.json", "data/debts.json", "data/holders", "data/breakdown", `data/distributions/${results[stage].timestamp}`];
        git(worktree, ["add", "-A", "-f", "--", ...updates], env);
        const tree = git(worktree, ["write-tree"], env).toString().trim();
        const message = stage === "candidate" ? `Offline Extra replacement (ENG-2352)\n\nSupersedes: ${REJECTED}\nAccounting-Parent: ${PUBLISHED}` : "Conditional next-round rehearsal (not a production candidate)";
        const commit = git(worktree, ["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", parent, "-m", message], env).toString().trim();
        git(worktree, ["update-ref", `refs/heads/${stage}`, commit], env);
        results[stage].commit = commit;
        results[stage].tree = tree;
        parent = commit;
    }
    git(bare, ["bundle", "create", path.join(output, "forward.bundle"), "refs/heads/candidate", "refs/heads/next", `^${manifest.base}`]);
    git(bare, ["bundle", "verify", path.join(output, "forward.bundle")]);
    assert.equal(git(bare, ["remote"]).toString(), "");
    if (mode === "replay") assert.deepEqual(results, manifest.result, "Offline replay differs from capture");
    manifest = { ...manifest, result: results, inputHashes: hashes(manifest.inputs), bundleSha256: digest(fs.readFileSync(path.join(output, "forward.bundle"))) };
    write(path.join(output, "manifest.json"), manifest);
    console.log(JSON.stringify({ status: "OFFLINE_REHEARSAL_MATCH", candidate: results.candidate.commit, next: results.next.commit, root: results.candidate.root, bundleSha256: manifest.bundleSha256 }));
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
