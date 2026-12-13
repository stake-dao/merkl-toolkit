import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import axios from "axios";

export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const RPC = "https://mainnet.gateway.tenderly.co";
const LENDING = "https://api-lending.stakedao.org/v1/graphql";
const STRATEGIES = ["v2/balancer", "v2/curve", "pendle"].map(p =>
    `https://raw.githubusercontent.com/stake-dao/api/main/api/strategies/${p}/1.json`);
const DISTRIBUTOR = "0xd4898a378ea555595c4e7dbde722b134a3f346d1";
const hex = (n: number | bigint) => "0x" + n.toString(16);

/** Read-only capture, then fail-closed replay of the same normalized requests. */
export class ExtraInputs {
    private fetch = globalThis.fetch;
    private nextRequest = 0;
    private now = Date.now.bind(Date);
    private inflight = new Map<string, Promise<unknown>>();
    constructor(readonly directory: string, readonly record: boolean, readonly hashes?: Record<string, string>) {}

    async read(request: unknown, load: () => Promise<unknown>): Promise<any> {
        request = JSON.parse(JSON.stringify(request));
        const name = digest(JSON.stringify(request)) + ".json";
        const file = path.join(this.directory, name);
        if (fs.existsSync(file)) {
            const raw = fs.readFileSync(file);
            if (!this.record) assert.equal(digest(raw), this.hashes?.[name], `Input digest mismatch: ${name}`);
            const entry = JSON.parse(raw.toString());
            assert.deepEqual(entry.request, request);
            return entry.result;
        }
        assert(this.record, `Offline input missing: ${name}`);
        if (!this.inflight.has(name)) {
            this.inflight.set(name, load().then(result => {
                fs.writeFileSync(file, JSON.stringify({ request, result }), { flag: "wx" });
                return result;
            }).finally(() => this.inflight.delete(name)));
        }
        return this.inflight.get(name);
    }

    async rpc(method: string, params: any[], cutoff: number): Promise<any> {
        assert(["eth_getLogs", "eth_blockNumber", "eth_getBlockByNumber", "eth_getCode", "eth_chainId", "eth_call"].includes(method), `Forbidden RPC: ${method}`);
        params = structuredClone(params);
        if (method === "eth_blockNumber") return hex(cutoff);
        const position = method === "eth_getBlockByNumber" ? 0 : ["eth_call", "eth_getCode"].includes(method) ? 1 : -1;
        if (position >= 0) {
            if (params[position] === "latest") params[position] = hex(cutoff);
            assert(/^0x[0-9a-f]+$/i.test(params[position]), "Explicit block required");
            assert(BigInt(params[position]) <= BigInt(cutoff), "Read beyond cutoff");
        }
        if (method === "eth_getLogs") {
            assert(/^0x[0-9a-f]+$/i.test(params[0].fromBlock) && /^0x[0-9a-f]+$/i.test(params[0].toBlock));
            assert(BigInt(params[0].fromBlock) <= BigInt(params[0].toBlock));
            assert(BigInt(params[0].toBlock) <= BigInt(cutoff), "Logs beyond cutoff");
        }
        return this.read({ rpc: RPC, method, params }, async () => {
            for (let attempt = 0; attempt < 5; attempt++) {
                const at = Math.max(this.now(), this.nextRequest);
                this.nextRequest = at + 100;
                await new Promise(resolve => setTimeout(resolve, at - this.now()));
                const response = await this.fetch(RPC, {
                    method: "POST", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
                    signal: AbortSignal.timeout(60000),
                });
                const body: any = await response.json();
                if (response.ok && !body.error && body.result !== undefined) return body.result;
                if (attempt === 4 || ![429, 502, 503, 504].includes(response.status)) {
                    throw new Error(`RPC ${method} failed: ${response.status} ${JSON.stringify(body.error)}`);
                }
                await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
            }
        });
    }

    async api(url: string, method: string, body?: string): Promise<any> {
        assert((method === "get" && STRATEGIES.includes(url) && body === undefined) ||
            (method === "post" && url === LENDING && body === JSON.stringify({ query: "{ Market { collateralToken marketId } }" })), "Unexpected API request");
        return this.read({ url, method, body: body ?? null }, async () => {
            const response = await this.fetch(url, { method, body, headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(60000) });
            assert(response.ok, `API failed: ${response.status}`);
            return response.json();
        });
    }

    install(cutoff: number, timestamp: number, adoptedRoot?: string) {
        process.env.MAINNET_RPC_URL = RPC;
        process.env.LENDING_WORKER_URL = LENDING;
        process.env.ETHERSCAN_API_KEY = "offline-log-adapter";
        // Campaign end adjustment uses Date.now, so wall-clock time is an input too.
        Date.now = () => timestamp * 1000;
        axios.defaults.adapter = async config => ({
            data: await this.api(config.url!, config.method!, config.data),
            status: 200, statusText: "OK", headers: {}, config,
        });
        globalThis.fetch = async (input, options) => {
            const url = new URL(String(input));
            if (url.hostname === "api.etherscan.io") {
                const q = Object.fromEntries(url.searchParams);
                assert.equal(q.action, "getLogs");
                assert.equal(q.module, "logs");
                assert.equal(q.chainid, "1");
                assert(Object.keys(q).every(k => ["action", "module", "chainid", "address", "topic0", "topic1", "topic0_1_opr", "fromBlock", "toBlock", "page", "offset", "apikey"].includes(k)));
                assert(!q.topic1 || q.topic0_1_opr === "and");
                const logs: any[] = [];
                for (let start = Number(q.fromBlock); start <= Number(q.toBlock); start += 2000) {
                    const range: any = { fromBlock: hex(start), toBlock: hex(Math.min(start + 1999, Number(q.toBlock))), topics: [q.topic0, q.topic1].filter(Boolean) };
                    if (q.address) range.address = q.address;
                    const rows = await this.rpc("eth_getLogs", [range], cutoff);
                    for (const log of rows) {
                        assert(!log.removed);
                        if (!q.address) log.timeStamp = (await this.rpc("eth_getBlockByNumber", [log.blockNumber, false], cutoff)).timestamp;
                        logs.push(log);
                    }
                }
                return Response.json({ status: "1", message: "OK", result: logs.slice((Number(q.page) - 1) * Number(q.offset), Number(q.page) * Number(q.offset)) });
            }
            // getClient probes public endpoints; route every probe to the same pinned archive.
            assert(["mainnet.gateway.tenderly.co", "eth-mainnet.public.blastapi.io", "ethereum-rpc.publicnode.com", "rpc.ankr.com"].includes(url.hostname), `Unexpected fetch: ${url.hostname}`);
            const req = JSON.parse(String(options?.body));
            // Conditional continuity rehearsal ONLY: pretend the first candidate is live.
            // No balances, permissions or claimed amounts are changed.
            const rootRead = req.method === "eth_call" && req.params[0].to?.toLowerCase() === DISTRIBUTOR && req.params[0].data === "0xebf0c717" && req.params.length === 2;
            const result = adoptedRoot && rootRead ? adoptedRoot : await this.rpc(req.method, req.params, cutoff);
            return Response.json({ jsonrpc: "2.0", id: req.id, result });
        };
        if (!this.record) {
            // Also block accidental bypasses of fetch/Axios (including future producer changes).
            const deny = () => { throw new Error("Offline recovery forbids sockets"); };
            require("node:net").Socket.prototype.connect = deny;
            require("node:tls").connect = deny;
        }
    }
}
