import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { commitSnapshot } from '../src/utils/accountingSnapshot';
import { readActiveRoot } from '../src/utils/merkle';

async function main() {
    const { root } = await readActiveRoot();
    const commit = commitSnapshot(path.resolve(__dirname, '..'), {
        head: process.env.EXPECTED_HEAD!, parent: process.env.ACCOUNTING_PARENT!,
        root: process.env.EXPECTED_ROOT!, supersedes: process.env.SUPERSEDES || undefined,
    }, root);
    fs.appendFileSync(process.env.GITHUB_OUTPUT!, `commit=${commit}\n`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
